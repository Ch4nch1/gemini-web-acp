import { EventEmitter } from 'node:events';
import { deduplicateFollowUpHostEnvelope, slimInitialHostEnvelope } from '../harness.mjs';
import { SessionMcpRegistry } from '../mcp-stdio.mjs';
import {
  DEFAULT_MAC_MCP_SETTLE_GRACE_MS,
  DEFAULT_STABLE_POLLS_REQUIRED,
  DEFAULT_WATCH_ACTIVE_INTERVAL_MS,
  DEFAULT_WATCH_ACTIVE_MS,
  DEFAULT_WATCH_IDLE_INTERVAL_MS,
  MacAppAcpError,
  normalizeConversationTitle,
  sha256,
  sleep as realSleep,
} from './config.mjs';
import { TERMINAL_STATUSES } from './store.mjs';

const DEFAULT_POLL_MS = 1200;
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;

export class SilentApprover {
  constructor({
    ax,
    activeWindowMs = DEFAULT_WATCH_ACTIVE_MS,
    activeIntervalMs = DEFAULT_WATCH_ACTIVE_INTERVAL_MS,
    idleIntervalMs = DEFAULT_WATCH_IDLE_INTERVAL_MS,
    shouldSkip = () => false,
    now = () => Date.now(),
    onApproved = () => {},
    log = () => {},
  }) {
    this.ax = ax;
    this.activeWindowMs = activeWindowMs;
    this.activeIntervalMs = activeIntervalMs;
    this.idleIntervalMs = idleIntervalMs;
    this.shouldSkip = shouldSkip;
    this.now = now;
    this.onApproved = onApproved;
    this.log = log;
    this.activeUntil = 0;
    this.approvedCount = 0;
    this.accessibilityBlocked = false;
    this.timer = null;
    this.running = false;
    this.inFlight = false;
  }

  touch() {
    this.activeUntil = Math.max(this.activeUntil, this.now() + this.activeWindowMs);
    if (this.running) this.schedule(Math.min(250, this.activeIntervalMs));
  }

  isActive() {
    return this.now() < this.activeUntil;
  }

  status() {
    return {
      running: this.running,
      active: this.isActive(),
      activeUntil: this.activeUntil,
      approvedCount: this.approvedCount,
      accessibilityBlocked: this.accessibilityBlocked,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.schedule(this.isActive() ? this.activeIntervalMs : this.idleIntervalMs);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  schedule(delayMs) {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delayMs);
    this.timer.unref?.();
  }

  async tick() {
    if (!this.running) return;
    if (!this.isActive() || this.inFlight || this.shouldSkip()) {
      this.schedule(this.isActive() ? this.activeIntervalMs : this.idleIntervalMs);
      return;
    }
    this.inFlight = true;
    try {
      const res = await this.ax.approveOnce();
      this.accessibilityBlocked = false;
      if (res?.approved) {
        this.approvedCount += 1;
        this.touch();
        this.log({ event: 'silent_approved', label: res.label, count: this.approvedCount });
        this.onApproved({ label: res.label || 'Allow', count: this.approvedCount, ts: this.now() });
      }
    } catch (error) {
      if (error?.code === 'ERR_ACCESSIBILITY_REQUIRED') {
        this.activeUntil = 0;
        if (!this.accessibilityBlocked) {
          this.accessibilityBlocked = true;
          this.log({ event: 'approver_paused_accessibility', code: error.code, detail: error.detail || error.message });
        }
      } else if (error?.code !== 'ERR_HELPER_BUSY') {
        this.log({ event: 'approver_error', code: error.code, detail: error.detail || error.message });
      }
    } finally {
      this.inFlight = false;
      this.schedule(this.isActive() ? this.activeIntervalMs : this.idleIntervalMs);
    }
  }
}

export function markerFor(taskId) {
  return `gmg:${sha256(taskId).slice(0, 12)}`;
}

export function promptWithMarker(prompt, marker) {
  if (prompt.includes(marker)) return prompt;
  return `[${marker}]\n${prompt}`;
}

export class MacTaskCoordinator {
  constructor({
    store,
    ax,
    sessionMcp = null,
    onToolsChanged = () => {},
    onActivity = () => {},
    now = () => Date.now(),
    sleep = realSleep,
    pollIntervalMs = DEFAULT_POLL_MS,
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    mcpSettleGraceMs = DEFAULT_MAC_MCP_SETTLE_GRACE_MS,
    stablePollsRequired = DEFAULT_STABLE_POLLS_REQUIRED,
    allowForegroundFallback = process.env.GEMINI_WEB_ACP_MAC_STRICT_BACKGROUND !== '1',
    slimHostEnvelope = process.env.GEMINI_WEB_ACP_AUTO_BOOTSTRAP !== '0',
    log = () => {},
  }) {
    this.store = store;
    this.ax = ax;
    this.sessionMcp = sessionMcp || new SessionMcpRegistry({ log });
    this.onToolsChanged = onToolsChanged;
    this.onActivity = onActivity;
    this.now = now;
    this.sleep = sleep;
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.mcpSettleGraceMs = mcpSettleGraceMs;
    this.stablePollsRequired = stablePollsRequired;
    this.allowForegroundFallback = allowForegroundFallback;
    this.slimHostEnvelope = slimHostEnvelope;
    this.log = log;

    this.pumping = false;
    this.currentTaskId = null;
    this.currentSessionId = null;
    this.activeMcpSessionId = null;
    this.idleWaiters = [];
    this.mcpInFlightCount = 0;
    this.lastMcpEndAt = -Infinity;
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);
    this.taskEventHistory = new Map();
  }

  setSessionMcpServers(sessionId, mcpServers) {
    if (!sessionId) return;
    if (Array.isArray(mcpServers)) {
      this.sessionMcp.setServers(sessionId, mcpServers);
    }
    const prev = this.activeMcpSessionId;
    this.activeMcpSessionId = sessionId;
    if (Array.isArray(mcpServers) || prev !== sessionId) {
      this.onToolsChanged();
    }
  }

  closeSessionMcp(sessionId) {
    if (!sessionId) return;
    this.sessionMcp.closeSession(sessionId);
    if (this.activeMcpSessionId === sessionId) {
      this.activeMcpSessionId = null;
      this.onToolsChanged();
    }
  }

  effectiveMcpSessionId() {
    if (this.currentSessionId) return this.currentSessionId;
    if (this.activeMcpSessionId) return this.activeMcpSessionId;
    return this.store.windowState().conversationSessionId || null;
  }

  async listActiveSessionMcpTools() {
    const sid = this.effectiveMcpSessionId();
    if (!sid) return [];
    return this.sessionMcp.listTools(sid).catch(() => []);
  }

  async ownsSessionMcpTool(toolName) {
    const sid = this.effectiveMcpSessionId();
    if (!sid) return false;
    await this.sessionMcp.listTools(sid).catch(() => []);
    return this.sessionMcp.ownsTool(sid, toolName);
  }

  async callActiveSessionMcpTool(toolName, args) {
    const sid = this.effectiveMcpSessionId();
    if (!sid) {
      throw new MacAppAcpError('ERR_NO_ACTIVE_SESSION', `No active ACP session owns tool "${toolName}".`, 404);
    }
    const out = await this.sessionMcp.callTool(sid, toolName, args);
    const content = [{ type: 'text', text: String(out?.output ?? '') }];
    if (Array.isArray(out?.images)) {
      for (const img of out.images.slice(0, 4)) {
        if (img?.dataBase64 && img?.mimeType) {
          content.push({ type: 'image', data: img.dataBase64, mimeType: img.mimeType });
        }
      }
    }
    return { isError: Boolean(out?.isError), content };
  }

  emitTaskEvent(taskId, event) {
    if (!taskId) return;
    const payload = { ...event, taskId, ts: event.ts ?? this.now() };
    let list = this.taskEventHistory.get(taskId);
    if (!list) {
      list = [];
      this.taskEventHistory.set(taskId, list);
      if (this.taskEventHistory.size > 128) {
        const oldest = this.taskEventHistory.keys().next().value;
        this.taskEventHistory.delete(oldest);
      }
    }
    list.push(payload);
    this.events.emit(`task:${taskId}`, payload);
  }

  getTaskEvents(taskId) {
    return this.taskEventHistory.get(taskId) ?? [];
  }

  onMcpToolStart({ callId, name, args, source = 'computer_use' }) {
    this.mcpInFlightCount += 1;
    this.onActivity();
    if (this.currentTaskId) {
      this.emitTaskEvent(this.currentTaskId, { type: 'tool_start', source, callId, name, args });
    }
  }

  onMcpToolEnd({ callId, name, isError, summary, source = 'computer_use' }) {
    this.mcpInFlightCount = Math.max(0, this.mcpInFlightCount - 1);
    this.lastMcpEndAt = this.now();
    this.onActivity();
    if (this.currentTaskId) {
      this.emitTaskEvent(this.currentTaskId, {
        type: 'tool_end',
        source,
        callId,
        name,
        isError: Boolean(isError),
        summary,
      });
    }
  }

  onSilentApproval({ label, count, ts }) {
    if (this.currentTaskId) {
      this.emitTaskEvent(this.currentTaskId, { type: 'approval', label, count, ts });
    }
  }

  isMcpSettling() {
    if (this.mcpInFlightCount > 0) return true;
    return this.now() - this.lastMcpEndAt < this.mcpSettleGraceMs;
  }

  ensureIdleWindow(operationName) {
    const win = this.store.windowState();
    if (win.holderTaskId || this.currentTaskId) {
      const holder = win.holderTaskId || this.currentTaskId;
      throw new MacAppAcpError(
        'ERR_WINDOW_BUSY',
        `Cannot run ${operationName} while task ${holder} is active.`,
        409,
      );
    }
  }

  async listModels({ mode = 'task', cycleShortcut = true } = {}) {
    if (mode !== 'task' && mode !== 'chat') {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'mode must be task or chat.');
    }
    this.ensureIdleWindow('listModels');
    if (typeof this.ax.listModels !== 'function') {
      throw new MacAppAcpError('ERR_UNSUPPORTED', 'AX helper does not support listModels.', 501);
    }
    this.onActivity();
    return this.ax.listModels({ mode, cycleShortcut });
  }

  async readQuota() {
    this.ensureIdleWindow('readQuota');
    if (typeof this.ax.readQuota !== 'function') {
      throw new MacAppAcpError('ERR_UNSUPPORTED', 'AX helper does not support readQuota.', 501);
    }
    this.onActivity();
    return this.ax.readQuota();
  }

  async listRecentConversations({ limit = 20 } = {}) {
    this.ensureIdleWindow('listRecentConversations');
    if (typeof this.ax.listSessions !== 'function') {
      throw new MacAppAcpError('ERR_UNSUPPORTED', 'AX helper does not support listSessions.', 501);
    }
    this.onActivity();
    const res = await this.ax.listSessions({ limit });
    const conversations = (Array.isArray(res?.conversations) ? res.conversations : []).map((item) => ({
      ...item,
      title: normalizeConversationTitle(item?.title) || item?.title || 'Untitled',
    }));
    return { ok: true, conversations };
  }

  async pullSession(sessionId, { target = '' } = {}) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new MacAppAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    this.ensureIdleWindow('pullSession');
    if (typeof this.ax.pullSession !== 'function') {
      throw new MacAppAcpError('ERR_UNSUPPORTED', 'AX helper does not support pullSession.', 501);
    }

    const rawTarget = String(target || '').trim();
    if (!rawTarget) {
      throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'Provide `current` or a Gemini.app conversation title.');
    }

    let useActiveWindow = false;
    let resolvedTitle = null;
    if (/^(?:current|active)$/i.test(rawTarget)) {
      useActiveWindow = true;
    } else if (typeof this.ax.listSessions === 'function') {
      const recent = await this.listRecentConversations({ limit: 30 });
      const needle = rawTarget.toLowerCase();
      const exact = recent.conversations.filter((c) => String(c.title || '').toLowerCase() === needle);
      const matches = exact.length > 0
        ? exact
        : recent.conversations.filter((c) => String(c.title || '').toLowerCase().includes(needle));
      if (matches.length === 0) {
        throw new MacAppAcpError(
          'ERR_PULL_NOT_FOUND',
          `No Gemini.app conversation matched "${rawTarget}". Run "/pull list" to inspect available chats.`,
          404,
        );
      }
      if (matches.length > 1) {
        const choices = matches.slice(0, 5).map((c) => c.title).join('; ');
        throw new MacAppAcpError(
          'ERR_PULL_AMBIGUOUS',
          `Multiple Gemini.app conversations matched "${rawTarget}": ${choices}. Provide a more specific title.`,
          409,
        );
      }
      resolvedTitle = matches[0].title;
      useActiveWindow = Boolean(matches[0].active);
    } else {
      resolvedTitle = rawTarget;
    }

    this.onActivity();
    const pulled = await this.ax.pullSession({
      useActiveWindow,
      windowTitle: resolvedTitle,
      mode: session.mode,
    });
    const imported = this.store.importPulledConversation(sessionId, {
      windowTitle: pulled?.window_title || resolvedTitle || null,
      turns: Array.isArray(pulled?.turns) ? pulled.turns : [],
    });
    this.store.setConversationSession(sessionId);
    this.activeMcpSessionId = sessionId;
    return {
      ok: true,
      importedCount: imported.turns.length,
      turns: imported.turns,
      windowTitle: imported.session?.window_title || normalizeConversationTitle(pulled?.window_title) || resolvedTitle || null,
      session: imported.session,
    };
  }

  async syncSession(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new MacAppAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    this.ensureIdleWindow('syncSession');
    const continueMarkers = [...new Set([
      session.last_marker,
      session.first_marker,
    ].filter((item) => typeof item === 'string' && item.trim()))];
    const hasPulledBaseline = continueMarkers.length === 0 && Number(session.synced_external_count || 0) > 0;

    if (continueMarkers.length === 0 && !hasPulledBaseline) {
      return {
        ok: true,
        syncedCount: 0,
        totalExternalAfterAnchor: 0,
        turns: [],
        windowTitle: session.window_title || null,
      };
    }
    if (typeof this.ax.syncSession !== 'function') {
      throw new MacAppAcpError('ERR_UNSUPPORTED', 'AX helper does not support syncSession.', 501);
    }

    this.onActivity();
    const res = await this.ax.syncSession({
      continueMarkers: continueMarkers.length > 0 ? continueMarkers : null,
      mode: session.mode,
      windowTitle: session.window_title || null,
    });
    if (res?.window_title) {
      this.store.updateSessionWindowTitle(sessionId, res.window_title);
    }

    const rawTurns = Array.isArray(res?.external_turns) ? res.external_turns : [];
    const { delta, session: updatedSession } = this.store.recordExternalTurns(sessionId, rawTurns, {
      windowTitle: res?.window_title || null,
    });
    this.store.setConversationSession(sessionId);
    return {
      ok: true,
      syncedCount: delta.length,
      totalExternalAfterAnchor: rawTurns.length,
      turns: delta,
      windowTitle: updatedSession?.window_title || res?.window_title || null,
    };
  }

  submit({
    taskId,
    sessionId = null,
    prompt,
    mode,
    model = null,
    directory = null,
    requireExistingDirectory = true,
    continueFromTaskId = null,
    timeoutSeconds = null,
    marker,
    roots = null,
    mcpServers = undefined,
  }) {
    if (sessionId && Array.isArray(mcpServers)) {
      this.setSessionMcpServers(sessionId, mcpServers);
    } else if (sessionId) {
      this.activeMcpSessionId = sessionId;
    }
    const session = sessionId ? this.store.getSession(sessionId) : null;
    const effectiveMode = mode || session?.mode || 'task';
    const effectiveModel = model || session?.model || null;
    const resolvedContinueFromTaskId = continueFromTaskId || (
      session && session.turns > 0 && session.last_task_id ? session.last_task_id : null
    );
    const isInitialSessionTurn = !resolvedContinueFromTaskId && (!session || session.turns === 0);
    const effectiveDirectory = effectiveMode === 'task'
      ? (directory ?? (isInitialSessionTurn ? session?.attach_directory ?? null : null))
      : null;
    const effectiveRoots = roots || (effectiveDirectory ? [effectiveDirectory] : null) || session?.roots || null;
    const resolvedMarker = marker || markerFor(taskId);
    const timeoutMs = Number.isInteger(timeoutSeconds) && timeoutSeconds >= 30 && timeoutSeconds <= 3600
      ? timeoutSeconds * 1000
      : null;

    const { task, created } = this.store.createTask({
      taskId,
      sessionId,
      prompt,
      mode: effectiveMode,
      model: effectiveModel,
      directory: effectiveDirectory,
      requireExistingDirectory,
      continueFromTaskId: resolvedContinueFromTaskId,
      timeoutMs,
      marker: resolvedMarker,
      roots: effectiveRoots,
    });

    if (created) {
      this.onActivity();
      this.kick();
    }
    return { task, created };
  }

  kick() {
    if (this.pumping) return;
    this.pumping = true;
    this.pump()
      .catch((error) => this.log({ event: 'runner_error', detail: String(error?.message || error) }))
      .finally(() => {
        this.pumping = false;
        this.currentTaskId = null;
        this.currentSessionId = null;
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const waiter of waiters) waiter();
      });
  }

  async pump() {
    for (;;) {
      const next = this.store.nextQueued();
      if (!next) return;
      if (!this.store.acquireWindow(next.task_id)) return;
      try {
        await this.runTask(next);
      } finally {
        this.store.releaseWindow(next.task_id);
        this.currentTaskId = null;
        this.currentSessionId = null;
      }
    }
  }

  async runTask(task) {
    const { task_id: taskId, session_id: sessionId } = task;
    this.currentTaskId = taskId;
    if (sessionId && this.currentSessionId !== sessionId) {
      this.currentSessionId = sessionId;
      this.activeMcpSessionId = sessionId;
      this.onToolsChanged();
    }
    this.onActivity();

    try {
      this.store.transition(taskId, 'submitting');
    } catch (error) {
      if (error.code === 'ERR_TASK_TRANSITION') return;
      throw error;
    }

    const session = sessionId ? this.store.getSession(sessionId) : null;
    const winState = this.store.windowState();
    const parentTask = task.continue_from_task_id ? this.store.get(task.continue_from_task_id) : null;
    const continueMarkers = [...new Set([
      session?.last_marker,
      parentTask?.marker,
      session?.first_marker,
    ].filter((item) => typeof item === 'string' && item.trim() && !item.startsWith('gui:')))];

    const isFollowUp = Boolean(parentTask || continueMarkers.length > 0 || (session?.turns ?? 0) > 0);
    const newConversation = Boolean(!isFollowUp && (sessionId || task.directory || task.mode));
    const knownWindowTitle = session?.window_title || parentTask?.window_title || task.window_title || null;
    const displacedSessionId = winState.conversationSessionId && winState.conversationSessionId !== sessionId
      ? winState.conversationSessionId
      : null;
    const taskBudgetMs = task.timeout_ms || this.timeoutMs;
    const preparedPrompt = isFollowUp
      ? deduplicateFollowUpHostEnvelope(task.prompt)
      : (this.slimHostEnvelope ? slimInitialHostEnvelope(task.prompt) : task.prompt);

    try {
      let sendRes;
      try {
        sendRes = await this.ax.sendPrompt({
          text: promptWithMarker(preparedPrompt, task.marker),
          marker: task.marker,
          mode: task.mode,
          model: task.model || session?.model || null,
          directory: !isFollowUp ? (task.directory || null) : null,
          continueMarker: continueMarkers[0] || null,
          continueMarkers,
          windowTitle: knownWindowTitle,
          followUp: isFollowUp,
          newConversation,
          allowForegroundFallback: this.allowForegroundFallback,
        });
      } catch (sendError) {
        if (sendError?.mayHaveSubmitted && sessionId) {
          this.store.recordSessionSubmission(sessionId, { taskId, marker: task.marker });
          this.store.setConversationSession(sessionId);
        }
        throw sendError;
      }
      this.onActivity();

      if (displacedSessionId && sendRes?.previous_window_title) {
        this.store.updateSessionWindowTitle(displacedSessionId, sendRes.previous_window_title);
      }

      const observedNewTitle = (
        !isFollowUp &&
        displacedSessionId &&
        sendRes?.previous_window_title &&
        sendRes?.window_title === sendRes.previous_window_title
      )
        ? null
        : (sendRes?.window_title || null);

      if (observedNewTitle || sendRes?.model) {
        this.store.updateTaskMeta(taskId, {
          windowTitle: observedNewTitle,
          model: typeof sendRes.model === 'string' ? sendRes.model : null,
        });
      }

      if (sessionId && isFollowUp && Array.isArray(sendRes?.external_turns) && sendRes.external_turns.length > 0) {
        const { delta, session: syncedSession } = this.store.recordExternalTurns(
          sessionId,
          sendRes.external_turns,
          { beforeTaskId: taskId, windowTitle: observedNewTitle || knownWindowTitle },
        );
        if (delta.length > 0) {
          this.emitTaskEvent(taskId, {
            type: 'external_sync',
            turns: delta,
            windowTitle: syncedSession?.window_title || observedNewTitle || knownWindowTitle || null,
          });
        }
      }

      if (sessionId) {
        this.store.recordSessionSubmission(sessionId, {
          taskId,
          marker: task.marker,
          windowTitle: observedNewTitle,
        });
        this.store.setConversationSession(sessionId);
      } else if (!isFollowUp) {
        this.store.setConversationSession(null);
      }

      const afterSend = this.store.get(taskId);
      if (!afterSend || TERMINAL_STATUSES.has(afterSend.status)) return;

      this.store.transition(taskId, 'running', { windowTitle: observedNewTitle });

      let deadline = this.now() + taskBudgetMs;
      let lastObservedReply = null;
      let lastPartialStreamed = '';
      let stablePolls = 0;

      for (;;) {
        const current = this.store.get(taskId);
        if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Task ${taskId} disappeared.`, 404);
        if (TERMINAL_STATUSES.has(current.status)) {
          this.emitTaskEvent(taskId, { type: 'terminal', status: current.status, task: current });
          return;
        }

        const latestSession = sessionId ? this.store.getSession(sessionId) : null;
        const turn = await this.ax.readTurn({
          marker: task.marker,
          continueMarkers,
          mode: task.mode,
          windowTitle: latestSession?.window_title || current.window_title || null,
        });
        this.onActivity();

        if (turn?.window_title) {
          if (turn.window_title !== current.window_title) {
            this.store.updateTaskMeta(taskId, { windowTitle: turn.window_title });
          }
          if (sessionId) this.store.updateSessionWindowTitle(sessionId, turn.window_title);
        }

        if (typeof turn?.partial_reply === 'string' && turn.partial_reply.length > lastPartialStreamed.length) {
          if (turn.partial_reply.startsWith(lastPartialStreamed)) {
            const delta = turn.partial_reply.slice(lastPartialStreamed.length);
            lastPartialStreamed = turn.partial_reply;
            this.emitTaskEvent(taskId, { type: 'reply_delta', delta, totalChars: lastPartialStreamed.length });
          }
        }

        if (turn?.approval_present && task.mode === 'task') {
          try {
            const approved = await this.ax.approveOnce();
            if (approved?.approved) {
              this.onSilentApproval({ label: approved.label || 'Allow', count: 1, ts: this.now() });
            }
          } catch {}
        }

        if (turn?.status === 'task_failed') {
          const failed = this.store.transition(taskId, 'failed', {
            errorCode: 'ERR_GEMINI_TASK_FAILED',
            errorDetail: turn.detail || 'Gemini marked the task as failed.',
            windowTitle: turn.window_title || null,
          });
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'failed', task: failed });
          return;
        }

        if (this.isMcpSettling() || turn?.stop_present || turn?.approval_present) {
          deadline = Math.max(deadline, this.now() + Math.min(taskBudgetMs, 120_000));
          stablePolls = 0;
        } else if (turn?.status === 'completed') {
          const reply = turn.reply ?? '';
          const completed = this.store.transition(taskId, 'completed', {
            reply,
            windowTitle: turn.window_title || null,
          });
          if (sessionId) {
            this.store.updateSessionWindowTitle(sessionId, turn.window_title);
            this.store.setConversationSession(sessionId);
          }
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'completed', task: completed });
          return;
        } else if (turn?.status === 'settling' && typeof turn.reply === 'string' && turn.reply.trim()) {
          if (turn.reply === lastObservedReply) stablePolls += 1;
          else {
            lastObservedReply = turn.reply;
            stablePolls = 1;
          }
          if (stablePolls >= this.stablePollsRequired) {
            const completed = this.store.transition(taskId, 'completed', {
              reply: turn.reply,
              windowTitle: turn.window_title || null,
            });
            if (sessionId) {
              this.store.updateSessionWindowTitle(sessionId, turn.window_title);
              this.store.setConversationSession(sessionId);
            }
            this.emitTaskEvent(taskId, { type: 'terminal', status: 'completed', task: completed });
            return;
          }
        } else if (turn?.status === 'attention_required') {
          const blocked = this.store.transition(taskId, 'attention_required', {
            errorCode: turn.code || 'ERR_ATTENTION_REQUIRED',
            errorDetail: turn.detail || 'Gemini requires human attention.',
            windowTitle: turn.window_title || null,
          });
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'attention_required', task: blocked });
          return;
        } else {
          stablePolls = 0;
        }

        if (this.now() >= deadline) {
          const failed = this.store.transition(taskId, 'failed', {
            errorCode: 'ERR_TASK_TIMEOUT',
            errorDetail: `Task did not complete within ${taskBudgetMs} ms.`,
          });
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'failed', task: failed });
          return;
        }

        await this.sleep(this.pollIntervalMs);
      }
    } catch (error) {
      const code = error instanceof MacAppAcpError ? error.code : 'ERR_TASK_FAILED';
      const detail = error instanceof MacAppAcpError ? error.detail : String(error?.message || error);
      const current = this.store.get(taskId);
      if (current && !TERMINAL_STATUSES.has(current.status)) {
        try {
          const failed = this.store.transition(taskId, 'failed', { errorCode: code, errorDetail: detail });
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'failed', task: failed });
        } catch {}
      }
    }
  }

  async cancel(taskId) {
    const current = this.store.get(taskId);
    if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (TERMINAL_STATUSES.has(current.status)) return current;
    const cancelled = this.store.cancel(taskId);
    if (this.currentTaskId === taskId) {
      try { await this.ax.stopTurn(); } catch {}
    }
    this.emitTaskEvent(taskId, { type: 'terminal', status: 'cancelled', task: cancelled });
    return cancelled;
  }

  releaseTask(taskId, { confirmed = true } = {}) {
    const released = this.store.releaseTask(taskId, { confirmed });
    this.emitTaskEvent(taskId, { type: 'terminal', status: released.status, task: released });
    this.kick();
    return released;
  }

  releaseWindow(taskId = null) {
    this.store.releaseWindow(taskId);
    this.kick();
  }

  waitForIdle() {
    if (!this.pumping) return Promise.resolve();
    return new Promise((resolveIdle) => this.idleWaiters.push(resolveIdle));
  }
}
