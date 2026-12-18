import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VALID_MODES, isAgenticMode } from './harness.mjs';
import {
  WebAcpError,
  isGenericWindowTitle,
  normalizeConversationUrl,
  normalizeRoots,
  parseConversationId,
  sha256,
} from './constants.mjs';

export const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed']);

function isSameLocalCalendarDay(tsA, tsB) {
  const a = new Date(tsA);
  const b = new Date(tsB);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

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
  mode TEXT NOT NULL CHECK (mode IN ('task', 'plan', 'chat')),
  model TEXT NOT NULL DEFAULT 'default',
  tool_transport TEXT NOT NULL DEFAULT 'auto' CHECK (tool_transport IN ('auto', 'loopback', 'native', 'none')),
  attach_directory TEXT,
  conversation_url TEXT,
  conversation_id TEXT,
  tab_id INTEGER,
  last_task_id TEXT,
  first_marker TEXT,
  last_marker TEXT,
  window_title TEXT,
  synced_external_count INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  compaction_summary TEXT,
  compacted_through_task_id TEXT,
  compacted_at INTEGER,
  forked_from_session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  session_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('task', 'plan', 'chat')),
  model TEXT,
  directory TEXT,
  continue_from_task_id TEXT,
  conversation_url TEXT,
  window_title TEXT,
  timeout_ms INTEGER,
  react_steps INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  marker TEXT NOT NULL,
  prompt TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  roots_json TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'submitting', 'running', 'completed', 'cancelled', 'failed', 'attention_required')
  ),
  reply TEXT,
  thought TEXT,
  error_code TEXT,
  error_detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_status_created ON tasks (status, created_at);
CREATE INDEX IF NOT EXISTS tasks_session_created ON tasks (session_id, created_at);
`;

export class TaskStore {
  constructor({ dbPath = ':memory:', now = () => Date.now() } = {}) {
    this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.#migrateModeConstraintIfNeeded();
    this.#migrateSessionColumnsIfNeeded();
  }

  #migrateModeConstraintIfNeeded() {
    const sessMeta = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    const taskMeta = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get();
    const needsSessions = Boolean(
      sessMeta?.sql && (!sessMeta.sql.includes("'plan'") || !sessMeta.sql.includes("'auto'")),
    );
    const needsTasks = Boolean(taskMeta?.sql && !taskMeta.sql.includes("'plan'"));
    if (!needsSessions && !needsTasks) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (needsSessions) {
        const legacyCols = this.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
        const colList = legacyCols.join(', ');
        this.db.exec(`
          ALTER TABLE sessions RENAME TO sessions_legacy_mode;
          ${SCHEMA.split('CREATE TABLE IF NOT EXISTS tasks')[0]}
          INSERT INTO sessions (${colList}) SELECT ${colList} FROM sessions_legacy_mode;
          DROP TABLE sessions_legacy_mode;
        `);
      }
      if (needsTasks) {
        this.db.exec(`
          DROP INDEX IF EXISTS tasks_status_created;
          DROP INDEX IF EXISTS tasks_session_created;
          ALTER TABLE tasks RENAME TO tasks_legacy_mode;
          CREATE TABLE tasks ${SCHEMA.split('CREATE TABLE IF NOT EXISTS tasks')[1]}
          INSERT INTO tasks SELECT * FROM tasks_legacy_mode;
          DROP TABLE tasks_legacy_mode;
        `);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  #migrateSessionColumnsIfNeeded() {
    const existingCols = new Set(
      this.db.prepare('PRAGMA table_info(sessions)').all().map((col) => col.name),
    );
    const additions = [
      ['compaction_summary', 'TEXT'],
      ['compacted_through_task_id', 'TEXT'],
      ['compacted_at', 'INTEGER'],
      ['forked_from_session_id', 'TEXT'],
    ].filter(([name]) => !existingCols.has(name));
    if (additions.length === 0) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, sqlType] of additions) {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${sqlType}`);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this.db.close();
  }

  validateDirectory(rawPath, { mustExist = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'directory must be a valid non-empty path.');
    }
    if (!isAbsolute(rawPath)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'directory must be an absolute path.');
    }
    const resolved = resolve(rawPath);
    if (resolved === '/') {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'directory must identify a local folder other than root "/".');
    }
    if (mustExist && (!existsSync(resolved) || !statSync(resolved).isDirectory())) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', `directory does not exist or is not a folder: ${resolved}`);
    }
    return resolved;
  }

  upsertSession({
    sessionId,
    cwd,
    additionalDirectories = [],
    mode = 'task',
    model = 'default',
    toolTransport = 'auto',
    attachDirectory,
  }) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'sessionId is required.');
    }
    const roots = normalizeRoots([cwd, ...(Array.isArray(additionalDirectories) ? additionalDirectories : [])]);
    if (!VALID_MODES.has(mode)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'mode must be task, plan, or chat.');
    }
    if (!['auto', 'loopback', 'native', 'none'].includes(toolTransport)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'toolTransport must be auto, loopback, native, or none.');
    }
    const resolvedAttach = attachDirectory === null
      ? null
      : (attachDirectory ? this.validateDirectory(attachDirectory) : (roots[0] !== '/' ? roots[0] : null));
    const at = this.now();
    const existing = this.getSession(sessionId);
    if (existing) {
      if (existing.turns > 0 && isAgenticMode(mode) !== isAgenticMode(existing.mode)) {
        throw new WebAcpError('ERR_MODE_LOCKED', 'Start a new session to switch between Task/Plan and Chat mode.', 409);
      }
      this.db.prepare(`
        UPDATE sessions
        SET cwd = ?, roots_json = ?, mode = ?, model = ?, tool_transport = ?, attach_directory = ?, updated_at = ?
        WHERE session_id = ?
      `).run(
        roots[0],
        JSON.stringify(roots),
        mode,
        model,
        toolTransport,
        attachDirectory === undefined ? existing.attach_directory : resolvedAttach,
        at,
        sessionId,
      );
      return this.getSession(sessionId);
    }

    this.db.prepare(`
      INSERT INTO sessions (
        session_id, cwd, roots_json, mode, model, tool_transport, attach_directory, turns, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(sessionId, roots[0], JSON.stringify(roots), mode, model, toolTransport, resolvedAttach, at, at);
    return this.getSession(sessionId);
  }

  getSession(sessionId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row) return null;
    return {
      ...row,
      roots: JSON.parse(row.roots_json),
    };
  }

  listSessions({ cwd = null, limit = 100 } = {}) {
    const capped = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
    const rows = cwd
      ? this.db.prepare('SELECT * FROM sessions WHERE cwd = ? ORDER BY updated_at DESC LIMIT ?').all(resolve(cwd), capped)
      : this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(capped);
    return rows.map((row) => ({
      ...row,
      roots: JSON.parse(row.roots_json),
    }));
  }

  listSessionTasks(sessionId) {
    if (!sessionId) return [];
    const rows = this.db.prepare(`
      SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(sessionId);
    return rows.map((row) => ({
      ...row,
      released: Boolean(row.released),
      roots: row.roots_json ? JSON.parse(row.roots_json) : null,
    }));
  }

  updateSessionOptions(sessionId, { mode, model, toolTransport, attachDirectory } = {}) {
    const session = this.getSession(sessionId);
    if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    const nextMode = mode ?? session.mode;
    const nextModel = model ?? session.model;
    const nextTransport = toolTransport ?? session.tool_transport;
    const nextAttach = attachDirectory === undefined
      ? session.attach_directory
      : (attachDirectory === null ? null : this.validateDirectory(attachDirectory));
    if (!VALID_MODES.has(nextMode)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'mode must be task, plan, or chat.');
    }
    if (!['auto', 'loopback', 'native', 'none'].includes(nextTransport)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'toolTransport must be auto, loopback, native, or none.');
    }
    if (session.turns > 0 && isAgenticMode(nextMode) !== isAgenticMode(session.mode)) {
      throw new WebAcpError('ERR_MODE_LOCKED', 'Start a new session to switch between Task/Plan and Chat mode.', 409);
    }
    this.db.prepare(`
      UPDATE sessions
      SET mode = ?, model = ?, tool_transport = ?, attach_directory = ?, updated_at = ?
      WHERE session_id = ?
    `).run(nextMode, nextModel, nextTransport, nextAttach, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  bindSessionConversation(sessionId, { conversationUrl = null, tabId = null, windowTitle = null } = {}) {
    if (!sessionId) return null;
    const normalizedUrl = conversationUrl ? normalizeConversationUrl(conversationUrl) : null;
    const conversationId = normalizedUrl ? parseConversationId(normalizedUrl) : null;
    const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
    const numericTabId = Number.isInteger(tabId) && tabId > 0 ? tabId : null;
    this.db.prepare(`
      UPDATE sessions
      SET
        conversation_url = COALESCE(?, conversation_url),
        conversation_id = COALESCE(?, conversation_id),
        tab_id = COALESCE(?, tab_id),
        window_title = COALESCE(?, window_title),
        updated_at = ?
      WHERE session_id = ?
    `).run(normalizedUrl, conversationId, numericTabId, meaningfulTitle, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  recordSessionSubmission(sessionId, { taskId, marker, conversationUrl = null, windowTitle = null } = {}) {
    if (!sessionId || !taskId || !marker) return null;
    const normalizedUrl = conversationUrl ? normalizeConversationUrl(conversationUrl) : null;
    const conversationId = normalizedUrl ? parseConversationId(normalizedUrl) : null;
    const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
    this.db.prepare(`
      UPDATE sessions
      SET
        turns = CASE WHEN last_task_id IS ? THEN turns ELSE turns + 1 END,
        synced_external_count = CASE WHEN last_task_id IS ? THEN synced_external_count ELSE 0 END,
        last_task_id = ?,
        first_marker = COALESCE(first_marker, ?),
        last_marker = ?,
        conversation_url = COALESCE(?, conversation_url),
        conversation_id = COALESCE(?, conversation_id),
        window_title = COALESCE(?, window_title),
        updated_at = ?
      WHERE session_id = ?
    `).run(taskId, taskId, taskId, marker, marker, normalizedUrl, conversationId, meaningfulTitle, this.now(), sessionId);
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
      const nextExternalCount = Math.max(alreadySynced, normalized.length);
      const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
      const effectiveTitle = meaningfulTitle || session.window_title || null;
      const delta = [];

      const beforeTask = beforeTaskId ? this.get(beforeTaskId) : null;
      const maxRow = !beforeTask
        ? this.db.prepare('SELECT MAX(created_at) AS max_ts FROM tasks WHERE session_id = ?').get(sessionId)
        : null;
      const baseTs = beforeTask
        ? beforeTask.created_at
        : Math.max(this.now(), Number(maxRow?.max_ts || 0));
      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO tasks (
          task_id, session_id, mode, model, directory, continue_from_task_id, conversation_url, window_title,
          timeout_ms, react_steps, released, marker, prompt, prompt_hash, roots_json, status,
          reply, thought, error_code, error_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, 0, 'web:manual', ?, ?, ?, 'completed', ?, NULL, NULL, NULL, ?, ?)
      `);
      const updateReplyStmt = this.db.prepare(`
        UPDATE tasks
        SET reply = ?, window_title = COALESCE(?, window_title), updated_at = ?
        WHERE task_id = ?
      `);

      let insertedCount = 0;
      let updatedCount = 0;
      for (let i = 0; i < normalized.length; i += 1) {
        const item = normalized[i];
        const hashKey = `${session.last_marker || sessionId}:${i}:${item.prompt}`;
        const manualTaskId = `web-${sessionId.slice(0, 8)}-${sha256(hashKey).slice(0, 12)}`;
        const pulledTaskId = session.conversation_id
          ? `pull-${sessionId.slice(0, 8)}-${i + 1}-${sha256(`${session.conversation_id}:${i}:${item.prompt}`).slice(0, 10)}`
          : null;
        const existing = this.get(manualTaskId) || (pulledTaskId ? this.get(pulledTaskId) : null);

        if (i < alreadySynced) {
          if (existing) {
            if (
              (existing.marker === 'web:manual' || existing.marker === 'web:pulled')
              && !String(existing.reply || '').trim()
              && item.reply
            ) {
              updateReplyStmt.run(item.reply, meaningfulTitle, this.now(), existing.task_id);
              updatedCount += 1;
              delta.push(item);
            }
            continue;
          }
          // Missing ordinal below synced_external_count (e.g. after deduplicating previously inflated scrapes):
          // fall through and insert cleanly instead of dropping the turn.
        }

        const promptHash = sha256(JSON.stringify(['web:manual', session.mode, i, item.prompt]));
        const ts = baseTs + delta.length;
        const res = insertStmt.run(
          manualTaskId,
          sessionId,
          session.mode,
          session.model && session.model !== 'default' ? session.model : null,
          session.attach_directory || null,
          session.conversation_url || null,
          effectiveTitle,
          item.prompt,
          promptHash,
          session.roots_json,
          item.reply,
          ts,
          ts,
        );
        insertedCount += Number(res.changes || 0);
        delta.push(item);
      }

      if (delta.length > 0) {
        if (beforeTask && insertedCount > 0) {
          const bumpedTs = Math.max(beforeTask.created_at, baseTs + delta.length);
          this.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?')
            .run(bumpedTs, Math.max(beforeTask.updated_at, bumpedTs), beforeTask.task_id);
        }

        this.db.prepare(`
          UPDATE sessions
          SET turns = turns + ?, synced_external_count = ?, window_title = COALESCE(?, window_title), updated_at = ?
          WHERE session_id = ?
        `).run(insertedCount, nextExternalCount, meaningfulTitle, this.now(), sessionId);
      } else if (updatedCount === 0 && meaningfulTitle && meaningfulTitle !== session.window_title) {
        this.db.prepare('UPDATE sessions SET window_title = ?, updated_at = ? WHERE session_id = ?')
          .run(meaningfulTitle, this.now(), sessionId);
      }

      this.db.exec('COMMIT');
      return { delta, session: this.getSession(sessionId) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  importPulledConversation(sessionId, {
    conversationUrl,
    tabId = null,
    windowTitle = null,
    turns = [],
  } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'sessionId is required.');
    }
    const normalizedUrl = normalizeConversationUrl(conversationUrl);
    const conversationId = normalizedUrl ? parseConversationId(normalizedUrl) : null;
    if (!normalizedUrl || !conversationId) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'A valid Gemini Web conversation URL is required.');
    }
    const normalizedTurns = (Array.isArray(turns) ? turns : [])
      .filter((item) => item && typeof item === 'object' && typeof item.prompt === 'string' && item.prompt.trim())
      .map((item) => ({
        prompt: item.prompt.trim(),
        reply: typeof item.reply === 'string' ? item.reply.trim() : '',
      }));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const session = this.getSession(sessionId);
      if (!session) {
        this.db.exec('ROLLBACK');
        throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      }

      // Replace prior session tasks when re-pulling a conversation onto this session
      this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(sessionId);

      const nowTs = this.now();
      const baseTs = nowTs - Math.max(0, normalizedTurns.length - 1);
      const meaningfulTitle = !isGenericWindowTitle(windowTitle) ? windowTitle.trim() : null;
      const numericTabId = Number.isInteger(tabId) && tabId > 0 ? tabId : null;
      const insertStmt = this.db.prepare(`
        INSERT INTO tasks (
          task_id, session_id, mode, model, directory, continue_from_task_id, conversation_url, window_title,
          timeout_ms, react_steps, released, marker, prompt, prompt_hash, roots_json, status,
          reply, thought, error_code, error_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, 0, 'web:pulled', ?, ?, ?, 'completed', ?, NULL, NULL, NULL, ?, ?)
      `);

      let lastTaskId = null;
      for (let i = 0; i < normalizedTurns.length; i += 1) {
        const item = normalizedTurns[i];
        const hashKey = `${conversationId}:${i}:${item.prompt}`;
        const pulledTaskId = `pull-${sessionId.slice(0, 8)}-${i + 1}-${sha256(hashKey).slice(0, 10)}`;
        const promptHash = sha256(JSON.stringify(['web:pulled', conversationId, i, item.prompt]));
        const ts = baseTs + i;
        insertStmt.run(
          pulledTaskId,
          sessionId,
          session.mode,
          session.model && session.model !== 'default' ? session.model : null,
          session.attach_directory || null,
          normalizedUrl,
          meaningfulTitle,
          item.prompt,
          promptHash,
          session.roots_json,
          item.reply,
          ts,
          ts,
        );
        lastTaskId = pulledTaskId;
      }

      this.db.prepare(`
        UPDATE sessions
        SET
          conversation_url = ?,
          conversation_id = ?,
          tab_id = COALESCE(?, tab_id),
          last_task_id = ?,
          first_marker = NULL,
          last_marker = NULL,
          window_title = COALESCE(?, window_title),
          synced_external_count = ?,
          turns = ?,
          compaction_summary = NULL,
          compacted_through_task_id = NULL,
          compacted_at = NULL,
          updated_at = ?
        WHERE session_id = ?
      `).run(
        normalizedUrl,
        conversationId,
        numericTabId,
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

  deleteSession(sessionId) {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  }

  listSessionCompletedTasks(sessionId, { afterTaskId = null } = {}) {
    if (!sessionId) return [];
    const allCompleted = this.listSessionTasks(sessionId).filter((t) => t.status === 'completed');
    if (!afterTaskId) return allCompleted;
    const pivotIdx = allCompleted.findIndex((t) => t.task_id === afterTaskId);
    return pivotIdx >= 0 ? allCompleted.slice(pivotIdx + 1) : allCompleted;
  }

  // Local usage ledger (zero-quota, derived purely from persisted tasks): Gemini Web exposes
  // no token API, so turns/prompt+reply characters and ReAct steps stand in for usage volume.
  // Windows are computed against task creation time so results stay stable under `now` overrides.
  getUsageLedger({ nowMs = null } = {}) {
    const at = Number.isFinite(nowMs) ? nowMs : this.now();
    const rows = this.db.prepare(`
      SELECT
        task_id,
        session_id,
        mode,
        model,
        status,
        react_steps,
        prompt,
        reply,
        created_at,
        updated_at
      FROM tasks
      WHERE status IN ('completed', 'failed')
      ORDER BY created_at ASC
    `).all();
    const windows = [
      ['last_5h', 5 * 3600_000],
      ['today', 24 * 3600_000],
      ['last_7d', 7 * 24 * 3600_000],
      ['last_30d', 30 * 24 * 3600_000],
      ['all', null],
    ];
    const emptyWindow = () => ({
      tasks: 0,
      completed: 0,
      failed: 0,
      reactSteps: 0,
      promptChars: 0,
      replyChars: 0,
      byModel: {},
    });
    const result = { generatedAt: at, windows: {} };
    for (const [name] of windows) result.windows[name] = emptyWindow();
    for (const row of rows) {
      const promptChars = typeof row.prompt === 'string' ? row.prompt.length : 0;
      const replyChars = typeof row.reply === 'string' ? row.reply.length : 0;
      const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : 'default';
      for (const [name, spanMs] of windows) {
        if (spanMs !== null && row.created_at < at - spanMs) continue;
        if (name === 'today' && !isSameLocalCalendarDay(row.created_at, at)) continue;
        const bucket = result.windows[name];
        bucket.tasks += 1;
        if (row.status === 'completed') bucket.completed += 1;
        else bucket.failed += 1;
        bucket.reactSteps += Number(row.react_steps) || 0;
        bucket.promptChars += promptChars;
        bucket.replyChars += replyChars;
        const modelBucket = bucket.byModel[model] ??= { tasks: 0, promptChars: 0, replyChars: 0 };
        modelBucket.tasks += 1;
        modelBucket.promptChars += promptChars;
        modelBucket.replyChars += replyChars;
      }
    }
    return result;
  }

  recordSessionCompaction(sessionId, {
    summary,
    compactedThroughTaskId = null,
    unbindConversation = true,
  } = {}) {
    const session = this.getSession(sessionId);
    if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    if (typeof summary !== 'string' || !summary.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'compaction summary must be a non-empty string.');
    }
    const at = this.now();
    const pivotTaskId = compactedThroughTaskId ?? session.compacted_through_task_id ?? session.last_task_id ?? null;
    if (unbindConversation) {
      this.db.prepare(`
        UPDATE sessions
        SET
          compaction_summary = ?,
          compacted_through_task_id = ?,
          compacted_at = ?,
          conversation_url = NULL,
          conversation_id = NULL,
          tab_id = NULL,
          synced_external_count = 0,
          updated_at = ?
        WHERE session_id = ?
      `).run(summary.trim(), pivotTaskId, at, at, sessionId);
    } else {
      this.db.prepare(`
        UPDATE sessions
        SET
          compaction_summary = ?,
          compacted_through_task_id = ?,
          compacted_at = ?,
          updated_at = ?
        WHERE session_id = ?
      `).run(summary.trim(), pivotTaskId, at, at, sessionId);
    }
    return this.getSession(sessionId);
  }

  forkSession({
    sourceSessionId,
    targetSessionId,
    cwd,
    additionalDirectories = [],
    mode,
    model,
    toolTransport,
    attachDirectory,
    summaryOverride = undefined,
  } = {}) {
    if (typeof sourceSessionId !== 'string' || !sourceSessionId.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'sourceSessionId is required.');
    }
    if (typeof targetSessionId !== 'string' || !targetSessionId.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'targetSessionId is required.');
    }
    if (sourceSessionId === targetSessionId) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'targetSessionId must differ from sourceSessionId.');
    }
    if (this.getSession(targetSessionId)) {
      throw new WebAcpError('ERR_SESSION_CONFLICT', `Session already exists: ${targetSessionId}`, 409);
    }

    const source = this.getSession(sourceSessionId);
    const effectiveCwd = cwd || source?.cwd;
    if (typeof effectiveCwd !== 'string' || !isAbsolute(effectiveCwd)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'forkSession requires an absolute cwd.');
    }
    const roots = normalizeRoots([
      effectiveCwd,
      ...(Array.isArray(additionalDirectories) && additionalDirectories.length > 0
        ? additionalDirectories
        : (source?.roots || []).filter((r) => r !== source?.cwd)),
    ]);
    const effectiveMode = mode || source?.mode || 'task';
    if (!VALID_MODES.has(effectiveMode)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'mode must be task, plan, or chat.');
    }
    const effectiveModel = model || source?.model || 'default';
    const effectiveTransport = toolTransport || source?.tool_transport || 'auto';
    if (!['auto', 'loopback', 'native', 'none'].includes(effectiveTransport)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'toolTransport must be auto, loopback, native, or none.');
    }
    const resolvedAttach = attachDirectory === null
      ? null
      : (attachDirectory ? this.validateDirectory(attachDirectory) : (roots[0] !== '/' ? roots[0] : null));

    const sourceCompleted = source ? this.listSessionCompletedTasks(sourceSessionId) : [];
    const at = this.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let lastClonedTaskId = null;
      let firstClonedMarker = null;
      let lastClonedMarker = null;
      let remappedCompactedThrough = null;
      const insertTaskStmt = this.db.prepare(`
        INSERT INTO tasks (
          task_id, session_id, mode, model, directory, continue_from_task_id, conversation_url, window_title,
          timeout_ms, react_steps, released, marker, prompt, prompt_hash, roots_json, status,
          reply, thought, error_code, error_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, ?, ?, 'completed', ?, ?, NULL, NULL, ?, ?)
      `);

      for (let idx = 0; idx < sourceCompleted.length; idx += 1) {
        const srcTask = sourceCompleted[idx];
        const clonedTaskId = `fork-${targetSessionId.slice(0, 8)}-${idx + 1}-${sha256(`${targetSessionId}:${srcTask.task_id}`).slice(0, 8)}`;
        const clonedMarker = `gwa:${sha256(clonedTaskId).slice(0, 12)}`;
        const clonedHash = sha256(JSON.stringify([
          srcTask.mode,
          srcTask.prompt,
          srcTask.directory || null,
          srcTask.model || null,
          lastClonedTaskId,
        ]));
        const ts = at + idx;
        insertTaskStmt.run(
          clonedTaskId,
          targetSessionId,
          srcTask.mode,
          srcTask.model,
          srcTask.directory,
          lastClonedTaskId,
          srcTask.window_title,
          srcTask.timeout_ms,
          srcTask.react_steps,
          clonedMarker,
          srcTask.prompt,
          clonedHash,
          JSON.stringify(roots),
          srcTask.reply,
          srcTask.thought,
          ts,
          ts,
        );
        if (source?.compacted_through_task_id === srcTask.task_id) {
          remappedCompactedThrough = clonedTaskId;
        }
        if (!firstClonedMarker) firstClonedMarker = clonedMarker;
        lastClonedMarker = clonedMarker;
        lastClonedTaskId = clonedTaskId;
      }

      const effectiveSummary = summaryOverride !== undefined
        ? (summaryOverride ? String(summaryOverride).trim() : null)
        : (source?.compaction_summary || null);
      const effectiveCompactedThrough = summaryOverride !== undefined
        ? lastClonedTaskId
        : remappedCompactedThrough;
      const effectiveCompactedAt = effectiveSummary ? (source?.compacted_at || at) : null;

      // Never copy conversation_url / conversation_id / tab_id: forked session starts its next
      // turn in a brand-new isolated browser tab seeded with the session's compacted handoff!
      this.db.prepare(`
        INSERT INTO sessions (
          session_id, cwd, roots_json, mode, model, tool_transport, attach_directory,
          conversation_url, conversation_id, tab_id, last_task_id, first_marker, last_marker,
          window_title, synced_external_count, turns,
          compaction_summary, compacted_through_task_id, compacted_at, forked_from_session_id,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          NULL, NULL, NULL, ?, ?, ?,
          ?, 0, ?,
          ?, ?, ?, ?,
          ?, ?
        )
      `).run(
        targetSessionId,
        roots[0],
        JSON.stringify(roots),
        effectiveMode,
        effectiveModel,
        effectiveTransport,
        resolvedAttach,
        lastClonedTaskId,
        firstClonedMarker,
        lastClonedMarker,
        source?.window_title ? `${source.window_title} (Fork)` : null,
        sourceCompleted.length,
        effectiveSummary,
        effectiveCompactedThrough,
        effectiveCompactedAt,
        sourceSessionId,
        at,
        at + sourceCompleted.length,
      );

      this.db.exec('COMMIT');
      return {
        session: this.getSession(targetSessionId),
        clonedTurns: sourceCompleted.length,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'taskId is required.');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'prompt is required.');
    }
    if (!VALID_MODES.has(mode)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'mode must be task, plan, or chat.');
    }
    if (typeof marker !== 'string' || !marker.trim()) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'marker is required.');
    }

    const normalizedDir = directory ? this.validateDirectory(directory, { mustExist: false }) : null;
    const normalizedModel = typeof model === 'string' && model.trim() && model !== 'default'
      ? model.trim()
      : null;
    const promptHash = sha256(JSON.stringify([
      mode,
      prompt,
      normalizedDir,
      normalizedModel,
      continueFromTaskId || null,
    ]));

    const existing = this.get(taskId);
    if (existing) {
      if (existing.prompt_hash !== promptHash) {
        throw new WebAcpError('ERR_TASK_ID_CONFLICT', 'taskId already exists with a different request.', 409);
      }
      return { task: existing, created: false };
    }

    let effectiveDir = normalizedDir
      ? this.validateDirectory(normalizedDir, { mustExist: requireExistingDirectory })
      : null;
    const session = sessionId ? this.getSession(sessionId) : null;
    let inheritedUrl = session?.conversation_url || null;
    let inheritedTitle = session?.window_title || null;
    let effectiveRoots = roots;

    if (continueFromTaskId) {
      const parent = this.get(continueFromTaskId);
      if (!parent) {
        throw new WebAcpError('ERR_PARENT_TASK_NOT_FOUND', `continue_from_task_id not found: ${continueFromTaskId}`, 404);
      }
      if (isAgenticMode(parent.mode) !== isAgenticMode(mode)) {
        throw new WebAcpError(
          'ERR_PARENT_MODE_MISMATCH',
          `continue_from_task_id belongs to a ${parent.mode} conversation, not ${mode}.`,
          409,
        );
      }
      if (!effectiveDir) effectiveDir = parent.directory || null;
      if (!session) {
        inheritedUrl = inheritedUrl || parent.conversation_url || null;
      }
      inheritedTitle = inheritedTitle || parent.window_title || null;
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
        task_id, session_id, mode, model, directory, continue_from_task_id, conversation_url, window_title,
        timeout_ms, react_steps, released, marker, prompt, prompt_hash, roots_json, status,
        reply, thought, error_code, error_detail, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, ?, ?)
    `).run(
      taskId,
      sessionId,
      mode,
      normalizedModel,
      effectiveDir,
      continueFromTaskId || null,
      inheritedUrl,
      inheritedTitle,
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

  updateTaskMeta(taskId, { conversationUrl, windowTitle, model, reactSteps, thought } = {}) {
    const current = this.get(taskId);
    if (!current) return null;
    const nextUrl = conversationUrl ? (normalizeConversationUrl(conversationUrl) || current.conversation_url) : current.conversation_url;
    const nextTitle = typeof windowTitle === 'string' && windowTitle.trim() ? windowTitle.trim() : current.window_title;
    const nextModel = typeof model === 'string' && model.trim() ? model.trim() : current.model;
    const nextSteps = Number.isInteger(reactSteps) ? reactSteps : current.react_steps;
    const nextThought = typeof thought === 'string' ? thought : current.thought;
    this.db.prepare(`
      UPDATE tasks
      SET conversation_url = ?, window_title = ?, model = ?, react_steps = ?, thought = ?, updated_at = ?
      WHERE task_id = ?
    `).run(nextUrl ?? null, nextTitle ?? null, nextModel ?? null, nextSteps, nextThought ?? null, this.now(), taskId);
    return this.get(taskId);
  }

  transition(taskId, nextStatus, {
    reply = null,
    thought = null,
    errorCode = null,
    errorDetail = null,
    conversationUrl = null,
    windowTitle = null,
  } = {}) {
    const current = this.get(taskId);
    if (!current) throw new WebAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    const allowed = TRANSITIONS[current.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new WebAcpError(
        'ERR_TASK_TRANSITION',
        `Illegal transition ${current.status} -> ${nextStatus} for ${taskId}.`,
        409,
      );
    }

    const nextUrl = conversationUrl
      ? (normalizeConversationUrl(conversationUrl) || current.conversation_url)
      : current.conversation_url;
    const nextTitle = typeof windowTitle === 'string' && windowTitle.trim()
      ? windowTitle.trim()
      : current.window_title;

    this.db.prepare(`
      UPDATE tasks SET
        status = ?,
        reply = COALESCE(?, reply),
        thought = COALESCE(?, thought),
        error_code = ?,
        error_detail = ?,
        conversation_url = ?,
        window_title = ?,
        updated_at = ?
      WHERE task_id = ? AND status = ?
    `).run(
      nextStatus,
      reply,
      thought,
      errorCode,
      errorDetail,
      nextUrl ?? null,
      nextTitle ?? null,
      this.now(),
      taskId,
      current.status,
    );

    const updated = this.get(taskId);
    if (updated.status !== nextStatus) {
      throw new WebAcpError('ERR_TASK_TRANSITION', `Task ${taskId} changed concurrently.`, 409);
    }
    return updated;
  }

  cancel(taskId) {
    const current = this.get(taskId);
    if (!current) throw new WebAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (TERMINAL_STATUSES.has(current.status)) return current;
    return this.transition(taskId, 'cancelled');
  }

  releaseTask(taskId, { confirmed = true } = {}) {
    if (!confirmed) {
      throw new WebAcpError('ERR_RELEASE_UNCONFIRMED', 'Release requires confirmed=true.', 400);
    }
    const current = this.get(taskId);
    if (!current) throw new WebAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (!TERMINAL_STATUSES.has(current.status)) {
      this.transition(taskId, 'cancelled', {
        errorCode: 'ERR_RELEASED',
        errorDetail: 'Tracking released at caller request.',
      });
    }
    this.db.prepare('UPDATE tasks SET released = 1, updated_at = ? WHERE task_id = ?').run(this.now(), taskId);
    return this.get(taskId);
  }

  // Multi-session concurrency: dequeue the oldest queued task whose session has NO in-flight task!
  nextRunnableQueued() {
    const row = this.db.prepare(`
      SELECT t.*
      FROM tasks t
      WHERE t.status = 'queued'
        AND (
          t.session_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM tasks active
            WHERE active.session_id = t.session_id
              AND active.task_id != t.task_id
              AND active.status IN ('submitting', 'running')
          )
        )
      ORDER BY t.created_at ASC, t.rowid ASC
      LIMIT 1
    `).get();
    if (!row) return null;
    return {
      ...row,
      released: Boolean(row.released),
      roots: row.roots_json ? JSON.parse(row.roots_json) : null,
    };
  }

  activeTaskForSession(sessionId) {
    if (!sessionId) return null;
    return this.db.prepare(`
      SELECT * FROM tasks
      WHERE session_id = ? AND status IN ('queued', 'submitting', 'running')
      ORDER BY created_at DESC LIMIT 1
    `).get(sessionId) ?? null;
  }

  activeTasks() {
    return this.db.prepare(`
      SELECT * FROM tasks
      WHERE status IN ('submitting', 'running')
      ORDER BY updated_at DESC
    `).all();
  }

  counts() {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS count FROM tasks GROUP BY status').all();
    return Object.fromEntries(rows.map((row) => [row.status, row.count]));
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
    return Number(changed.changes || 0);
  }
}
