import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MacAppAcpError, isGenericWindowTitle, normalizeRoots, sha256 } from './config.mjs';

export const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed']);

const TRANSITIONS = {
  queued: new Set(['submitting', 'cancelled', 'failed']),
  submitting: new Set(['running', 'cancelled', 'failed', 'attention_required']),
  running: new Set(['completed', 'cancelled', 'failed', 'attention_required']),
  attention_required: new Set(['running', 'cancelled', 'failed', 'completed']),
  completed: new Set(),
  cancelled: new Set(),
  failed: new Set(),
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  roots_json TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('task', 'chat')),
  model TEXT NOT NULL DEFAULT 'default',
  attach_directory TEXT,
  last_task_id TEXT,
  first_marker TEXT,
  last_marker TEXT,
  window_title TEXT,
  synced_external_count INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  session_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('task', 'chat')),
  model TEXT,
  directory TEXT,
  continue_from_task_id TEXT,
  window_title TEXT,
  timeout_ms INTEGER,
  released INTEGER NOT NULL DEFAULT 0,
  marker TEXT NOT NULL,
  prompt TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  roots_json TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'submitting', 'running', 'completed', 'cancelled', 'failed', 'attention_required')
  ),
  reply TEXT,
  error_code TEXT,
  error_detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_status_created ON tasks (status, created_at);
CREATE INDEX IF NOT EXISTS tasks_session_created ON tasks (session_id, created_at);

CREATE TABLE IF NOT EXISTS window_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder_task_id TEXT,
  conversation_session_id TEXT,
  acquired_at INTEGER
);
INSERT OR IGNORE INTO window_state (id, holder_task_id, conversation_session_id, acquired_at)
VALUES (1, NULL, NULL, NULL);
`;

export class MacTaskStore {
  constructor({ dbPath = ':memory:', now = () => Date.now() } = {}) {
    this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  validateDirectory(rawPath, { mustExist = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'directory must be a valid non-empty path.');
    }
    if (!isAbsolute(rawPath)) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'directory must be an absolute path.');
    }
    const resolved = resolve(rawPath);
    if (resolved === '/') {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'directory must identify a local folder other than root "/".');
    }
    if (mustExist && (!existsSync(resolved) || !statSync(resolved).isDirectory())) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', `directory does not exist or is not a folder: ${resolved}`);
    }
    return resolved;
  }

  upsertSession({
    sessionId,
    cwd,
    additionalDirectories = [],
    mode = 'task',
    model = 'default',
    attachDirectory,
  }) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'sessionId is required.');
    }
    const roots = normalizeRoots([cwd, ...(Array.isArray(additionalDirectories) ? additionalDirectories : [])]);
    if (mode !== 'task' && mode !== 'chat') {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'mode must be task or chat.');
    }
    const resolvedAttach = attachDirectory === null
      ? null
      : (attachDirectory ? this.validateDirectory(attachDirectory) : (roots[0] !== '/' ? roots[0] : null));
    const at = this.now();
    const existing = this.getSession(sessionId);
    if (existing) {
      if (existing.turns > 0 && mode !== existing.mode) {
        throw new MacAppAcpError('ERR_MODE_LOCKED', 'Start a new session to switch between Task and Chat mode.', 409);
      }
      this.db.prepare(`
        UPDATE sessions
        SET cwd = ?, roots_json = ?, mode = ?, model = ?, attach_directory = ?, updated_at = ?
        WHERE session_id = ?
      `).run(
        roots[0],
        JSON.stringify(roots),
        mode,
        model,
        attachDirectory === undefined ? existing.attach_directory : resolvedAttach,
        at,
        sessionId,
      );
      return this.getSession(sessionId);
    }
    this.db.prepare(`
      INSERT INTO sessions (session_id, cwd, roots_json, mode, model, attach_directory, turns, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(sessionId, roots[0], JSON.stringify(roots), mode, model, resolvedAttach, at, at);
    return this.getSession(sessionId);
  }

  getSession(sessionId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row) return null;
    return { ...row, roots: JSON.parse(row.roots_json) };
  }

  listSessions({ cwd = null, limit = 100 } = {}) {
    const capped = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
    const rows = cwd
      ? this.db.prepare('SELECT * FROM sessions WHERE cwd = ? ORDER BY updated_at DESC LIMIT ?').all(resolve(cwd), capped)
      : this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(capped);
    return rows.map((row) => ({ ...row, roots: JSON.parse(row.roots_json) }));
  }

  listSessionTasks(sessionId) {
    if (!sessionId) return [];
    const rows = this.db.prepare(
      'SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(sessionId);
    return rows.map((row) => ({
      ...row,
      released: Boolean(row.released),
      roots: row.roots_json ? JSON.parse(row.roots_json) : null,
    }));
  }

  updateSessionOptions(sessionId, { mode, model, attachDirectory } = {}) {
    const session = this.getSession(sessionId);
    if (!session) throw new MacAppAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    const nextMode = mode ?? session.mode;
    const nextModel = model ?? session.model;
    const nextAttach = attachDirectory === undefined
      ? session.attach_directory
      : (attachDirectory === null ? null : this.validateDirectory(attachDirectory));
    if (nextMode !== 'task' && nextMode !== 'chat') {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'mode must be task or chat.');
    }
    if (session.turns > 0 && nextMode !== session.mode) {
      throw new MacAppAcpError('ERR_MODE_LOCKED', 'Start a new session to switch between Task and Chat mode.', 409);
    }
    this.db.prepare(
      'UPDATE sessions SET mode = ?, model = ?, attach_directory = ?, updated_at = ? WHERE session_id = ?',
    ).run(nextMode, nextModel, nextAttach, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  recordSessionSubmission(sessionId, { taskId, marker, windowTitle = null } = {}) {
    if (!sessionId || !taskId || !marker) return null;
    const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
    this.db.prepare(`
      UPDATE sessions
      SET
        turns = CASE WHEN last_task_id IS ? THEN turns ELSE turns + 1 END,
        synced_external_count = CASE WHEN last_task_id IS ? THEN synced_external_count ELSE 0 END,
        last_task_id = ?,
        first_marker = COALESCE(first_marker, ?),
        last_marker = ?,
        window_title = COALESCE(?, window_title),
        updated_at = ?
      WHERE session_id = ?
    `).run(taskId, taskId, taskId, marker, marker, meaningfulTitle, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  recordExternalTurns(sessionId, rawTurns, { beforeTaskId = null, windowTitle = null } = {}) {
    if (!sessionId || !Array.isArray(rawTurns)) {
      return { delta: [], session: sessionId ? this.getSession(sessionId) : null };
    }
    const normalized = rawTurns
      .filter((item) => item && typeof item === 'object' && typeof item.prompt === 'string' && item.prompt.trim())
      .map((item) => ({
        prompt: item.prompt.trim(),
        reply: typeof item.reply === 'string' ? item.reply.trim() : '',
        collapsed: Boolean(item.collapsed),
        roundLabel: typeof item.round_label === 'string' && item.round_label.trim()
          ? item.round_label.trim()
          : (typeof item.roundLabel === 'string' && item.roundLabel.trim() ? item.roundLabel.trim() : null),
      }));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const session = this.getSession(sessionId);
      if (!session) {
        this.db.exec('COMMIT');
        return { delta: [], session: null };
      }

      const alreadySynced = Number.isInteger(session.synced_external_count) && session.synced_external_count > 0
        ? session.synced_external_count
        : 0;
      const delta = normalized.slice(alreadySynced);
      const nextExternalCount = Math.max(alreadySynced, normalized.length);
      const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
      const effectiveTitle = meaningfulTitle || session.window_title || null;

      if (delta.length > 0) {
        const beforeTask = beforeTaskId ? this.get(beforeTaskId) : null;
        const maxRow = !beforeTask
          ? this.db.prepare('SELECT MAX(created_at) AS max_ts FROM tasks WHERE session_id = ?').get(sessionId)
          : null;
        const baseTs = beforeTask
          ? beforeTask.created_at
          : Math.max(this.now(), Number(maxRow?.max_ts || 0));
        const insertStmt = this.db.prepare(`
          INSERT OR IGNORE INTO tasks (
            task_id, session_id, mode, model, directory, continue_from_task_id, window_title, timeout_ms,
            released, marker, prompt, prompt_hash, roots_json, status,
            reply, error_code, error_detail, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 0, 'gui:manual', ?, ?, ?, 'completed', ?, NULL, NULL, ?, ?)
        `);

        let insertedCount = 0;
        for (let i = 0; i < delta.length; i += 1) {
          const item = delta[i];
          const ordinal = alreadySynced + i;
          const hashKey = `${session.last_marker || sessionId}:${ordinal}:${item.prompt}`;
          const manualTaskId = `gui-${sessionId.slice(0, 8)}-${sha256(hashKey).slice(0, 12)}`;
          const promptHash = sha256(JSON.stringify(['gui:manual', session.mode, ordinal, item.prompt]));
          const replyText = item.reply || (
            item.collapsed
              ? `*(已在 Gemini.app Task Mode 中折叠${item.roundLabel ? `：${item.roundLabel}` : ''})*`
              : ''
          );
          const ts = baseTs + i;
          const res = insertStmt.run(
            manualTaskId,
            sessionId,
            session.mode,
            session.model && session.model !== 'default' ? session.model : null,
            session.attach_directory || null,
            effectiveTitle,
            item.prompt,
            promptHash,
            session.roots_json,
            replyText,
            ts,
            ts,
          );
          insertedCount += Number(res.changes || 0);
        }

        if (beforeTask) {
          const bumpedTs = Math.max(beforeTask.created_at, baseTs + delta.length);
          this.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?')
            .run(bumpedTs, Math.max(beforeTask.updated_at, bumpedTs), beforeTask.task_id);
        }

        this.db.prepare(`
          UPDATE sessions
          SET turns = turns + ?, synced_external_count = ?, window_title = COALESCE(?, window_title), updated_at = ?
          WHERE session_id = ?
        `).run(insertedCount, nextExternalCount, meaningfulTitle, this.now(), sessionId);
      } else if (meaningfulTitle && meaningfulTitle !== session.window_title) {
        this.db.prepare('UPDATE sessions SET window_title = ?, updated_at = ? WHERE session_id = ?')
          .run(meaningfulTitle, this.now(), sessionId);
      }

      if (meaningfulTitle) {
        this.db.prepare(`
          UPDATE tasks SET window_title = ?
          WHERE session_id = ? AND task_id = (SELECT last_task_id FROM sessions WHERE session_id = ?)
        `).run(meaningfulTitle, sessionId, sessionId);
      }

      this.db.exec('COMMIT');
      return { delta, session: this.getSession(sessionId) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  importPulledConversation(sessionId, { windowTitle = null, turns = [] } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'sessionId is required.');
    }
    const normalizedTurns = (Array.isArray(turns) ? turns : [])
      .filter((item) => item && typeof item === 'object' && typeof item.prompt === 'string' && item.prompt.trim())
      .map((item) => ({
        prompt: item.prompt.trim(),
        reply: typeof item.reply === 'string' ? item.reply.trim() : '',
        collapsed: Boolean(item.collapsed),
        roundLabel: typeof item.round_label === 'string' && item.round_label.trim()
          ? item.round_label.trim()
          : (typeof item.roundLabel === 'string' && item.roundLabel.trim() ? item.roundLabel.trim() : null),
      }));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const session = this.getSession(sessionId);
      if (!session) {
        this.db.exec('ROLLBACK');
        throw new MacAppAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      }

      this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(sessionId);
      const nowTs = this.now();
      const baseTs = nowTs - Math.max(0, normalizedTurns.length - 1);
      const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
      const insertStmt = this.db.prepare(`
        INSERT INTO tasks (
          task_id, session_id, mode, model, directory, continue_from_task_id, window_title, timeout_ms,
          released, marker, prompt, prompt_hash, roots_json, status,
          reply, error_code, error_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 0, 'gui:pulled', ?, ?, ?, 'completed', ?, NULL, NULL, ?, ?)
      `);

      let lastTaskId = null;
      for (let i = 0; i < normalizedTurns.length; i += 1) {
        const item = normalizedTurns[i];
        const hashKey = `${meaningfulTitle || sessionId}:${i}:${item.prompt}`;
        const pulledTaskId = `macpull-${sessionId.slice(0, 8)}-${i + 1}-${sha256(hashKey).slice(0, 10)}`;
        const promptHash = sha256(JSON.stringify(['gui:pulled', meaningfulTitle || '', i, item.prompt]));
        const replyText = item.reply || (
          item.collapsed
            ? `*(已在 Gemini.app Task Mode 中折叠${item.roundLabel ? `：${item.roundLabel}` : ''})*`
            : ''
        );
        const ts = baseTs + i;
        insertStmt.run(
          pulledTaskId,
          sessionId,
          session.mode,
          session.model && session.model !== 'default' ? session.model : null,
          session.attach_directory || null,
          meaningfulTitle,
          item.prompt,
          promptHash,
          session.roots_json,
          replyText,
          ts,
          ts,
        );
        lastTaskId = pulledTaskId;
      }

      this.db.prepare(`
        UPDATE sessions
        SET
          last_task_id = ?,
          first_marker = NULL,
          last_marker = NULL,
          window_title = COALESCE(?, window_title),
          synced_external_count = ?,
          turns = ?,
          updated_at = ?
        WHERE session_id = ?
      `).run(
        lastTaskId,
        meaningfulTitle,
        normalizedTurns.length,
        normalizedTurns.length,
        nowTs,
        sessionId,
      );

      this.db.exec('COMMIT');
      return {
        turns: normalizedTurns,
        session: this.getSession(sessionId),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateSessionWindowTitle(sessionId, windowTitle) {
    if (!sessionId || isGenericWindowTitle(windowTitle)) return null;
    const trimmed = windowTitle.trim();
    const at = this.now();
    this.db.prepare('UPDATE sessions SET window_title = ?, updated_at = ? WHERE session_id = ?').run(trimmed, at, sessionId);
    this.db.prepare(`
      UPDATE tasks SET window_title = ?
      WHERE session_id = ? AND task_id = (SELECT last_task_id FROM sessions WHERE session_id = ?)
    `).run(trimmed, sessionId, sessionId);
    return this.getSession(sessionId);
  }

  deleteSession(sessionId) {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    this.db.prepare('UPDATE window_state SET conversation_session_id = NULL WHERE id = 1 AND conversation_session_id = ?')
      .run(sessionId);
  }

  get(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!row) return null;
    return {
      ...row,
      released: Boolean(row.released),
      roots: row.roots_json ? JSON.parse(row.roots_json) : null,
    };
  }

  createTask({
    taskId,
    sessionId = null,
    prompt,
    mode = 'task',
    model = null,
    directory = null,
    requireExistingDirectory = true,
    continueFromTaskId = null,
    timeoutMs = null,
    marker,
    roots = null,
  }) {
    if (typeof taskId !== 'string' || !taskId.trim()) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'taskId is required.');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'prompt is required.');
    }
    if (mode !== 'task' && mode !== 'chat') {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'mode must be task or chat.');
    }
    if (typeof marker !== 'string' || !marker.trim()) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'marker is required.');
    }

    const normalizedDir = directory ? this.validateDirectory(directory, { mustExist: false }) : null;
    const normalizedModel = typeof model === 'string' && model.trim() && model !== 'default' ? model.trim() : null;
    const promptHash = sha256(JSON.stringify([mode, prompt, normalizedDir, normalizedModel, continueFromTaskId || null]));

    const existing = this.get(taskId);
    if (existing) {
      if (existing.prompt_hash !== promptHash) {
        throw new MacAppAcpError('ERR_TASK_ID_CONFLICT', 'taskId already exists with a different request.', 409);
      }
      return { task: existing, created: false };
    }

    let effectiveDir = normalizedDir
      ? this.validateDirectory(normalizedDir, { mustExist: requireExistingDirectory })
      : null;
    const session = sessionId ? this.getSession(sessionId) : null;
    let inheritedWindowTitle = session?.window_title || null;
    let effectiveRoots = roots;

    if (continueFromTaskId) {
      const parent = this.get(continueFromTaskId);
      if (!parent) {
        throw new MacAppAcpError('ERR_PARENT_TASK_NOT_FOUND', `continue_from_task_id not found: ${continueFromTaskId}`, 404);
      }
      if (parent.mode !== mode) {
        throw new MacAppAcpError(
          'ERR_PARENT_MODE_MISMATCH',
          `continue_from_task_id belongs to a ${parent.mode} conversation, not ${mode}.`,
          409,
        );
      }
      if (mode === 'task') {
        if (!effectiveDir) effectiveDir = parent.directory || null;
        else if (parent.directory && effectiveDir !== parent.directory) {
          throw new MacAppAcpError('ERR_DIRECTORY_LOCKED', 'Cannot change native directory on an active conversation.', 409);
        }
      }
      inheritedWindowTitle = inheritedWindowTitle || parent.window_title || null;
      if (!effectiveRoots && parent.roots) effectiveRoots = parent.roots;
    }

    const normalizedRoots = effectiveRoots
      ? normalizeRoots(effectiveRoots)
      : (effectiveDir ? normalizeRoots([effectiveDir]) : null);
    const resolvedTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;
    const sessionMaxRow = sessionId
      ? this.db.prepare('SELECT MAX(created_at) AS max_ts FROM tasks WHERE session_id = ?').get(sessionId)
      : null;
    const at = Math.max(this.now(), Number(sessionMaxRow?.max_ts || 0));

    this.db.prepare(`
      INSERT INTO tasks (
        task_id, session_id, mode, model, directory, continue_from_task_id, window_title, timeout_ms,
        released, marker, prompt, prompt_hash, roots_json, status,
        reply, error_code, error_detail, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?)
    `).run(
      taskId,
      sessionId,
      mode,
      normalizedModel,
      effectiveDir,
      continueFromTaskId || null,
      inheritedWindowTitle,
      resolvedTimeoutMs,
      marker,
      prompt,
      promptHash,
      normalizedRoots ? JSON.stringify(normalizedRoots) : null,
      at,
      at,
    );

    return { task: this.get(taskId), created: true };
  }

  updateTaskMeta(taskId, { windowTitle, model } = {}) {
    const current = this.get(taskId);
    if (!current) return null;
    const nextTitle = typeof windowTitle === 'string' && windowTitle.trim() ? windowTitle.trim() : current.window_title;
    const nextModel = typeof model === 'string' && model.trim() ? model.trim() : current.model;
    this.db.prepare('UPDATE tasks SET window_title = ?, model = ?, updated_at = ? WHERE task_id = ?')
      .run(nextTitle ?? null, nextModel ?? null, this.now(), taskId);
    return this.get(taskId);
  }

  transition(taskId, nextStatus, { reply = null, errorCode = null, errorDetail = null, windowTitle = null } = {}) {
    const current = this.get(taskId);
    if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    const allowed = TRANSITIONS[current.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new MacAppAcpError('ERR_TASK_TRANSITION', `Illegal transition ${current.status} -> ${nextStatus}.`, 409);
    }
    const nextWinTitle = typeof windowTitle === 'string' && windowTitle.trim() ? windowTitle.trim() : current.window_title;
    this.db.prepare(`
      UPDATE tasks SET
        status = ?,
        reply = COALESCE(?, reply),
        error_code = ?,
        error_detail = ?,
        window_title = ?,
        updated_at = ?
      WHERE task_id = ? AND status = ?
    `).run(nextStatus, reply, errorCode, errorDetail, nextWinTitle ?? null, this.now(), taskId, current.status);
    const updated = this.get(taskId);
    if (updated.status !== nextStatus) {
      throw new MacAppAcpError('ERR_TASK_TRANSITION', `Task ${taskId} changed concurrently.`, 409);
    }
    return updated;
  }

  cancel(taskId) {
    const current = this.get(taskId);
    if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (TERMINAL_STATUSES.has(current.status)) return current;
    return this.transition(taskId, 'cancelled');
  }

  releaseTask(taskId, { confirmed = true } = {}) {
    if (!confirmed) {
      throw new MacAppAcpError('ERR_RELEASE_UNCONFIRMED', 'Release requires confirmed=true.', 400);
    }
    const current = this.get(taskId);
    if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (!TERMINAL_STATUSES.has(current.status)) {
      this.transition(taskId, 'cancelled', {
        errorCode: 'ERR_RELEASED',
        errorDetail: 'Tracking released at caller request.',
      });
    }
    this.db.prepare('UPDATE tasks SET released = 1, updated_at = ? WHERE task_id = ?').run(this.now(), taskId);
    this.releaseWindow(taskId);
    return this.get(taskId);
  }

  nextQueued() {
    const row = this.db.prepare(
      "SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
    ).get();
    if (!row) return null;
    return {
      ...row,
      released: Boolean(row.released),
      roots: row.roots_json ? JSON.parse(row.roots_json) : null,
    };
  }

  activeTaskForSession(sessionId) {
    if (!sessionId) return null;
    return this.db.prepare(
      "SELECT * FROM tasks WHERE session_id = ? AND status IN ('queued', 'submitting', 'running') ORDER BY created_at DESC LIMIT 1",
    ).get(sessionId) ?? null;
  }

  counts() {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS count FROM tasks GROUP BY status').all();
    return Object.fromEntries(rows.map((row) => [row.status, row.count]));
  }

  acquireWindow(taskId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.db.prepare('SELECT * FROM window_state WHERE id = 1').get();
      if (state?.holder_task_id && state.holder_task_id !== taskId) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db.prepare('UPDATE window_state SET holder_task_id = ?, acquired_at = ? WHERE id = 1').run(taskId, this.now());
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseWindow(taskId = null) {
    if (taskId) {
      this.db.prepare('UPDATE window_state SET holder_task_id = NULL, acquired_at = NULL WHERE id = 1 AND holder_task_id = ?')
        .run(taskId);
    } else {
      this.db.prepare('UPDATE window_state SET holder_task_id = NULL, acquired_at = NULL WHERE id = 1').run();
    }
  }

  setConversationSession(sessionId) {
    this.db.prepare('UPDATE window_state SET conversation_session_id = ? WHERE id = 1').run(sessionId ?? null);
  }

  windowState() {
    const state = this.db.prepare('SELECT * FROM window_state WHERE id = 1').get();
    return {
      holderTaskId: state?.holder_task_id ?? null,
      conversationSessionId: state?.conversation_session_id ?? null,
      acquiredAt: state?.acquired_at ?? null,
    };
  }

  interruptRecovered(detail = 'The daemon restarted while the task was active.') {
    const changed = this.db.prepare(`
      UPDATE tasks SET
        status = 'attention_required',
        error_code = 'ERR_DAEMON_RESTARTED',
        error_detail = ?,
        updated_at = ?
      WHERE status IN ('submitting', 'running')
    `).run(detail, this.now());
    this.releaseWindow();
    return Number(changed.changes || 0);
  }
}
