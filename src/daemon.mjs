import { EventEmitter } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_MAX_REACT_STEPS,
  DEFAULT_MCP_SETTLE_GRACE_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  DEFAULT_WS_RECONNECT_GRACE_MS,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  WebAcpError,
  autoClickNativeCard as resolveAutoClickNativeCard,
  baseUrl,
  computeMonotonicStreamDelta,
  connectWaitMs as resolveConnectWaitMs,
  dbPath,
  defaultToolTransport,
  ensureNativeMcpSecret,
  ensureStateDir,
  ensureToken,
  isAllowedLoopbackOrigin,
  isPlainObject,
  maxReactSteps as resolveMaxReactSteps,
  nativeMcpChipName,
  nativeMcpEnabled,
  nativeMcpOAuthStatePath,
  nativeMcpPort as resolveNativeMcpPort,
  nativeMcpSecretPath,
  normalizeConversationTitle,
  normalizeConversationUrl,
  openWorldHitlRequired,
  parseConversationId,
  port as resolvePort,
  quotaCooldownMs as resolveQuotaCooldownMs,
  readDaemonPreferences,
  readUpstreamsLock,
  resolveDaemonHostingMode,
  sha256,
  shortSid,
  sleep,
  stateDir,
  strictPermissionGrants as resolveStrictPermissionGrants,
  turnPhaseIdleMs as resolveTurnPhaseIdleMs,
  syncExtensionBootstrapFile,
  tokenPath,
  writeDaemonPreferences,
  wsExtensionUrl,
} from './constants.mjs';
import { DEFAULT_STANDBY_GRANT_TTL_MS, standbyGrantsPath } from './standby-grants.mjs';
import { createNativeMcpGateway } from './native-mcp-gateway.mjs';
import { getTunnelStatus, getTunnelStatusAsync } from './tailscale-funnel.mjs';
import {
  AutoBootstrapTracker,
  isAutoBootstrapEnabled,
  prependAutoBootstrapIfClaimed,
} from './auto-bootstrap.mjs';
import { ManagedBrowserController } from './browser.mjs';
import {
  ASK_USER_TOOL_SCHEMA,
  BUILTIN_WORKSPACE_TOOL_NAMES,
  BUILTIN_WORKSPACE_TOOL_SCHEMAS,
  UPDATE_PLAN_TOOL_SCHEMA,
  buildAcpFormElicitationPayload,
  executeBuiltinWorkspaceTool,
  normalizeAcpPlanEntries,
  parseAcpElicitationResponse,
} from './builtin-tools.mjs';
import {
  DEFAULT_MAX_CONTEXT_ROLLOVERS,
  DEFAULT_PROACTIVE_ROLLOVER_CHARS,
  DEFAULT_PROACTIVE_ROLLOVER_STEPS,
  VALID_APPROVAL_MODES,
  VALID_MODES,
  areLocationsWithinRoots,
  buildContextRolloverPrompt,
  buildDeterministicCompactionSummary,
  buildSeededTabContextBlock,
  buildSessionCompactionPrompt,
  createLoopGuardState,
  deduplicateFollowUpHostEnvelope,
  describeToolCall,
  evaluateLoopGuard,
  executeLoopbackToolBatch,
  extractTouchedFilesFromBatch,
  hasNonEditMutationOp,
  isAgenticMode,
  isCannedRefusalReply,
  isCompleteLongAnswerForRescue,
  isReadOnlyWebCodexTool,
  isTransientErrorReply,
  maxContextRollovers as resolveMaxContextRollovers,
  proactiveRolloverChars as resolveProactiveRolloverChars,
  proactiveRolloverSteps as resolveProactiveRolloverSteps,
  shouldProactiveRollover,
  slimInitialHostEnvelope,
  splitTasksForCompaction,
} from './harness.mjs';
import { resolveModelWithFallback } from './model-catalog.mjs';
import { SessionMcpRegistry } from './mcp-stdio.mjs';
import { TERMINAL_STATUSES, TaskStore } from './store.mjs';
import {
  LoopbackWebCodexClient,
  buildLoopbackStepNonceReminder,
  buildLoopbackToolReminder,
  buildLoopbackToolSystemHeader,
  inspectInvalidToolEnvelopeDetail,
  parseLoopbackToolCalls,
  parseLoopbackToolCallsWithMeta,
  resolveJsonRecoveryPolicy,
  selectWebCodexTarget,
  stripLoopbackToolBlocks,
} from './webcodex.mjs';
import { ExtensionWsHub } from './ws-hub.mjs';

const BODY_LIMIT_BYTES = 32 * 1024 * 1024;
const SUPPORTED_TURN_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_TURN_IMAGES = 4;
const MAX_TURN_IMAGE_BYTES = 10 * 1024 * 1024;
const LARGE_MALFORMED_ENVELOPE_CHARS = 4_000;

export function normalizeTurnImages(rawImages) {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    throw new WebAcpError('ERR_INVALID_ARGUMENT', 'images must be an array.', 400);
  }
  if (rawImages.length > MAX_TURN_IMAGES) {
    throw new WebAcpError('ERR_INVALID_ARGUMENT', `At most ${MAX_TURN_IMAGES} images are supported per turn.`, 400);
  }
  return rawImages.map((img, idx) => {
    if (!isPlainObject(img)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', `images[${idx}] must be an object.`, 400);
    }
    const mimeType = String(img.mimeType || '').trim().toLowerCase();
    if (!SUPPORTED_TURN_IMAGE_MIMES.has(mimeType)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', `Unsupported image MIME type: ${String(img.mimeType || 'missing')}`, 400);
    }
    const rawB64 = typeof img.dataBase64 === 'string'
      ? img.dataBase64
      : (typeof img.data === 'string' ? img.data : '');
    const stripped = rawB64
      .replace(/^data:[^;,]+;base64,/i, '')
      .replace(/\s+/g, '')
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    if (!stripped || stripped.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', `images[${idx}] contains invalid base64 data.`, 400);
    }
    const padded = stripped.padEnd(stripped.length + ((4 - (stripped.length % 4)) % 4), '=');
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length === 0 || decoded.length > MAX_TURN_IMAGE_BYTES) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', `images[${idx}] must decode to 1..${MAX_TURN_IMAGE_BYTES} bytes.`, 400);
    }
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1];
    const filename = typeof img.filename === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(img.filename.trim())
      ? img.filename.trim()
      : `image-${idx + 1}.${ext}`;
    return {
      mimeType,
      dataBase64: decoded.toString('base64'),
      filename,
    };
  });
}

function markerFor(taskId) {
  return `gwa:${sha256(taskId).slice(0, 12)}`;
}

function generateToolNonce() {
  return randomUUID().replaceAll('-', '').slice(0, 8);
}

export function promptWithMarker(prompt, marker) {
  if (prompt.includes(marker)) return prompt;
  return `[${marker}]\n${prompt}`;
}

export class WebTaskCoordinator {
  constructor({
    store,
    wsHub,
    webcodex = new LoopbackWebCodexClient(),
    browser = null,
    env = process.env,
    sessionMcp,
    nativeMcpGateway = null,
    tunnelStatusProvider = null,
    defaultTransport = defaultToolTransport(env),
    nativeChipAppName = nativeMcpChipName(env),
    timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    mcpSettleGraceMs = DEFAULT_MCP_SETTLE_GRACE_MS,
    reconnectGraceMs = DEFAULT_WS_RECONNECT_GRACE_MS,
    connectWaitMs,
    openWorldHitl = undefined,
    quotaCooldownMs = undefined,
    strictPermissionGrants = undefined,
    autoClickNativeCard = undefined,
    autoLaunchBrowser = undefined,
    maxReactSteps = undefined,
    proactiveRolloverSteps = undefined,
    proactiveRolloverChars = undefined,
    maxRollovers = undefined,
    turnPhaseIdleMs = undefined,
    retryDelayMs = 250,
    toolBatchConcurrency = 4,
    toolBatchBudgetChars = 24_000,
    now = () => Date.now(),
    log = () => {},
  }) {
    this.store = store;
    this.wsHub = wsHub;
    this.webcodex = webcodex;
    this.browser = browser;
    this.env = env;
    this.sessionMcp = sessionMcp || new SessionMcpRegistry({ log });
    this.nativeMcpGateway = nativeMcpGateway;
    this.tunnelStatusProvider = tunnelStatusProvider;
    this.cachedTunnelStatus = null;
    this.cachedTunnelStatusAt = 0;
    this.tunnelStatusInFlight = null;
    this.autoBootstrap = new AutoBootstrapTracker();
    this.autoBootstrapEnabled = isAutoBootstrapEnabled(env);
    this.defaultTransport = defaultTransport;
    this.nativeChipAppName = nativeChipAppName;
    this.timeoutMs = timeoutMs;
    this.mcpSettleGraceMs = mcpSettleGraceMs;
    this.reconnectGraceMs = Math.max(0, Number(reconnectGraceMs ?? DEFAULT_WS_RECONNECT_GRACE_MS));
    this.connectWaitMs = Math.max(0, Number(connectWaitMs ?? resolveConnectWaitMs(env)));
    this.openWorldHitl = typeof openWorldHitl === 'boolean' ? openWorldHitl : openWorldHitlRequired(env);
    this.quotaCooldownMs = Math.max(0, Number(quotaCooldownMs ?? resolveQuotaCooldownMs(env)));
    this.strictPermissionGrants = typeof strictPermissionGrants === 'boolean'
      ? strictPermissionGrants
      : resolveStrictPermissionGrants(env);
    this.autoClickNativeCard = typeof autoClickNativeCard === 'boolean'
      ? autoClickNativeCard
      : resolveAutoClickNativeCard(env);
    this.quotaCircuit = null;
    this.lastQuotaNotice = null;
    this.autoLaunchBrowserOverride = typeof autoLaunchBrowser === 'boolean' ? autoLaunchBrowser : undefined;
    this.browserAutoLaunchPromise = null;
    this.maxReactSteps = Number.isFinite(maxReactSteps) ? maxReactSteps : resolveMaxReactSteps(env);
    this.proactiveRolloverSteps = Number.isFinite(proactiveRolloverSteps)
      ? proactiveRolloverSteps
      : resolveProactiveRolloverSteps(env);
    this.proactiveRolloverChars = Number.isFinite(proactiveRolloverChars)
      ? proactiveRolloverChars
      : resolveProactiveRolloverChars(env);
    this.maxRollovers = Number.isFinite(maxRollovers) ? maxRollovers : resolveMaxContextRollovers(env);
    this.turnPhaseIdleMs = Math.max(0, Number(turnPhaseIdleMs ?? resolveTurnPhaseIdleMs(env)));
    this.retryDelayMs = retryDelayMs;
    this.toolBatchConcurrency = toolBatchConcurrency;
    this.toolBatchBudgetChars = toolBatchBudgetChars;
    this.now = now;
    this.log = log;

    // Multi-session concurrent task execution:
    // Distinct sessions execute concurrently in separate managed browser tabs!
    this.inFlightTasks = new Map(); // taskId -> { sessionId, currentTurnId, abortController }
    this.pendingCancels = new Map(); // taskId -> Promise<task>
    this.sessionCancels = new Map(); // sessionId -> Promise<task>
    this.turnWaiters = new Map(); // turnId -> { taskId, sessionId, onDelta, onThought, resolve, reject }
    this.pendingPermissions = new Map(); // `${taskId}:${callId}` -> { taskId, callId, resolve }
    this.pendingElicitations = new Map(); // `${taskId}:${callId}` -> { taskId, callId, resolve }
    this.taskRuntimeOptions = new Map(); // taskId -> { approvalMode, images, clientCapabilities }
    this.disconnectGraceTimer = null;
    this.events = new EventEmitter();
    this.events.setMaxListeners(200);
    this.taskEventHistory = new Map();
    this.pumping = false;
    this.idleWaiters = [];
    // Live model menu probe cache for Helium/Hydrogen fallback resolution.
    this.modelProbeCache = { at: 0, models: null, inFlight: null };
    this.modelFallbackNotices = new Map(); // `${sessionId}:${from}->${to}` -> true

    this.wsHub.getPreferences = () => this.getPreferences();
    this.wsHub.on('hello_preferences', (incoming) => {
      if (!isPlainObject(incoming) || typeof incoming.autoLaunchBrowser !== 'boolean') return;
      const current = readDaemonPreferences(this.env);
      if (Number(incoming.updatedAt || 0) > current.updatedAt) {
        this.setPreferences({ autoLaunchBrowser: incoming.autoLaunchBrowser, updatedAt: incoming.updatedAt });
      }
    });
    this.wsHub.on('preferences', (incoming) => {
      if (!isPlainObject(incoming) || typeof incoming.autoLaunchBrowser !== 'boolean') return;
      this.setPreferences({ autoLaunchBrowser: incoming.autoLaunchBrowser, updatedAt: incoming.updatedAt });
    });
    this.wsHub.on('event', (evt) => this.#onExtensionEvent(evt));
    this.wsHub.on('disconnected', () => this.#onExtensionDisconnected());
    this.wsHub.on('ready', () => { void this.#onExtensionReady(); });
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

  // Mutating tools and native Gemini confirmation cards run under the ACP host's policy.
  // Missing, denied, timed-out, or cancelled answers never execute.
  requestToolPermission(taskId, {
    callId,
    name,
    args,
    kind = 'other',
    title = '',
    locations,
    _meta,
    source = 'webcodex_loopback',
    signal,
    timeoutMs = 120_000,
  }) {
    const key = `${taskId}:${callId}`;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (allowed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (this.pendingPermissions.get(key)?.resolve === settle) {
          this.pendingPermissions.delete(key);
        }
        resolve(Boolean(allowed));
      };
      const onAbort = () => settle(false);
      const timer = setTimeout(() => settle(false), timeoutMs);
      timer.unref?.();
      if (signal?.aborted) {
        settle(false);
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pendingPermissions.set(key, { taskId, callId, resolve: settle });
      this.emitTaskEvent(taskId, {
        type: 'permission_request',
        source,
        callId,
        name,
        args,
        kind,
        title,
        ...(Array.isArray(locations) && locations.length > 0 ? { locations } : {}),
        ...(isPlainObject(_meta) ? { _meta } : {}),
      });
    });
  }

  answerToolPermission(taskId, { callId, allowed }) {
    const key = `${taskId}:${callId}`;
    const entry = this.pendingPermissions.get(key);
    if (!entry) return false;
    entry.resolve(allowed === true);
    return true;
  }

  #clearPendingPermissionsForTask(taskId) {
    for (const [key, entry] of [...this.pendingPermissions.entries()]) {
      if (entry.taskId === taskId) {
        this.pendingPermissions.delete(key);
        entry.resolve(false);
      }
    }
  }

  requestUserElicitation(taskId, {
    callId,
    sessionId,
    args,
    signal,
    timeoutMs = 300_000,
  }) {
    const key = `${taskId}:${callId}`;
    const payload = buildAcpFormElicitationPayload({ sessionId, toolCallId: callId, args });
    return new Promise((resolve) => {
      let settled = false;
      const settle = (rawResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (this.pendingElicitations.get(key)?.resolve === settle) {
          this.pendingElicitations.delete(key);
        }
        resolve(parseAcpElicitationResponse(rawResponse));
      };
      const onAbort = () => settle({ action: 'cancel' });
      const timer = setTimeout(() => settle({ action: 'cancel' }), timeoutMs);
      timer.unref?.();
      if (signal?.aborted) {
        settle({ action: 'cancel' });
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pendingElicitations.set(key, { taskId, callId, resolve: settle });
      this.emitTaskEvent(taskId, {
        type: 'elicitation_request',
        callId,
        sessionId: payload.sessionId,
        mode: payload.mode,
        message: payload.message,
        requestedSchema: payload.requestedSchema,
      });
    });
  }

  answerUserElicitation(taskId, { callId, action, content = null }) {
    const key = `${taskId}:${callId}`;
    const entry = this.pendingElicitations.get(key);
    if (!entry) return false;
    entry.resolve({ action, content });
    return true;
  }

  #clearPendingElicitationsForTask(taskId) {
    for (const [key, entry] of [...this.pendingElicitations.entries()]) {
      if (entry.taskId === taskId) {
        this.pendingElicitations.delete(key);
        entry.resolve({ action: 'cancel', content: null });
      }
    }
  }

  recordQuotaLimit({ detail = '', resetAt = '' } = {}) {
    if (this.quotaCooldownMs <= 0) return;
    const currentNow = this.now();
    const cleanDetail = String(detail || 'Gemini Web usage limit reached.').trim();
    const cleanReset = String(resetAt || this.lastQuotaNotice?.resetAt || '').trim();
    let blockedUntil = currentNow + this.quotaCooldownMs;
    if (cleanReset) {
      const parsedEpoch = Date.parse(cleanReset);
      if (Number.isFinite(parsedEpoch) && parsedEpoch > currentNow + 5_000 && parsedEpoch <= currentNow + 6 * 3600_000) {
        blockedUntil = parsedEpoch;
      }
    }
    this.quotaCircuit = {
      blockedUntil,
      detail: cleanDetail,
      resetAt: cleanReset,
      triggeredAt: currentNow,
    };
    this.log({
      event: 'quota_circuit_tripped',
      blockedUntil,
      resetAt: cleanReset || null,
      detail: cleanDetail.slice(0, 200),
    });
  }

  clearQuotaCircuit() {
    this.quotaCircuit = null;
    this.lastQuotaNotice = null;
  }

  getQuotaCircuit() {
    if (this.quotaCooldownMs <= 0 || !this.quotaCircuit) {
      return {
        active: false,
        cooldownMs: this.quotaCooldownMs,
        blockedUntil: null,
        remainingMs: 0,
        detail: '',
        resetAt: '',
      };
    }
    const currentNow = this.now();
    if (currentNow >= this.quotaCircuit.blockedUntil) {
      this.quotaCircuit = null;
      return {
        active: false,
        cooldownMs: this.quotaCooldownMs,
        blockedUntil: null,
        remainingMs: 0,
        detail: '',
        resetAt: '',
      };
    }
    return {
      active: true,
      cooldownMs: this.quotaCooldownMs,
      blockedUntil: this.quotaCircuit.blockedUntil,
      remainingMs: this.quotaCircuit.blockedUntil - currentNow,
      detail: this.quotaCircuit.detail,
      resetAt: this.quotaCircuit.resetAt,
    };
  }

  #onExtensionEvent(evt) {
    if (!isPlainObject(evt)) return;

    if (evt.type === 'TURN_WARNING' && evt.turnId) {
      const waiter = this.turnWaiters.get(evt.turnId);
      if (waiter) {
        this.emitTaskEvent(waiter.taskId, {
          type: 'thought_delta',
          delta: `\n[${String(evt.detail || 'Model switch warning').slice(0, 300)}]\n`,
        });
        this.log({
          event: 'extension_turn_warning',
          taskId: waiter.taskId,
          sessionId: waiter.sessionId,
          code: evt.code || null,
          detail: String(evt.detail || '').slice(0, 300),
        });
      }
      return;
    }

    if (evt.type === 'TAB_URL_MIGRATED' && evt.sessionId && evt.conversationUrl) {
      const waiter = evt.turnId ? this.turnWaiters.get(evt.turnId) : null;
      if (!waiter || waiter.sessionId !== evt.sessionId || waiter.allowUrlMigration !== true) {
        return;
      }
      waiter.allowUrlMigration = false;
      this.store.bindSessionConversation(evt.sessionId, {
        conversationUrl: evt.conversationUrl,
        tabId: evt.tabId ?? null,
        windowTitle: evt.title ?? null,
      });
      this.store.updateTaskMeta(waiter.taskId, {
        conversationUrl: evt.conversationUrl,
        windowTitle: evt.title ?? null,
      });
      this.log({ event: 'tab_url_migrated', taskId: waiter.taskId, sessionId: evt.sessionId, turnId: evt.turnId, tabId: evt.tabId ?? null });
      return;
    }

    // The managed tab left the conversation this session is bound to. Fail the turn instead of
    // letting it answer inside another conversation.
    if (evt.type === 'TAB_CONVERSATION_DRIFT' && evt.turnId) {
      const waiter = this.turnWaiters.get(evt.turnId);
      if (!waiter) return;
      this.turnWaiters.delete(evt.turnId);
      waiter.reject(new WebAcpError(
        'ERR_TAB_CONVERSATION_DRIFT',
        `The managed tab left conversation ${evt.boundConversationId || 'unknown'} for ${evt.actualConversationId || 'another page'}; the turn was stopped instead of crossing sessions.`,
        409,
      ));
      return;
    }

    if (evt.type === 'APPROVAL_REQUEST') {
      const waiter = evt.turnId ? this.turnWaiters.get(evt.turnId) : null;
      if (!waiter) return;
      const { taskId, sessionId: waiterSessionId } = waiter;
      const callId = `card-${evt.fingerprint || 'native'}`;

      if (!this.autoClickNativeCard) {
        const slot = this.inFlightTasks.get(taskId);
        const sessionId = slot?.sessionId || waiterSessionId || null;
        const cleanLabel = String(evt.label || 'Allow');
        this.emitTaskEvent(taskId, {
          type: 'native_card_manual_required',
          callId,
          turnId: evt.turnId,
          fingerprint: evt.fingerprint || '',
          label: cleanLabel,
          text: String(evt.text || '').slice(0, 400),
        });
        this.emitTaskEvent(taskId, {
          type: 'thought_delta',
          delta: `\n[Gemini Web native confirmation card waiting for manual click in browser (${cleanLabel})...]\n`,
        });
        if (sessionId && this.wsHub.isOnline() && typeof this.wsHub.request === 'function') {
          void this.wsHub.request('FOCUS_TAB', { sessionId, turnId: evt.turnId }, { timeoutMs: 3_000 }).catch(() => {});
        }
        try {
          this.browser?.focusManagedWindow?.();
        } catch {}
        return;
      }

      void this.requestToolPermission(taskId, {
        callId,
        name: 'gemini_native_confirmation',
        source: 'native_card',
        kind: 'other',
        title: `Gemini Web native confirmation: ${String(evt.label || 'Allow')}`,
        _meta: { kind: 'native_confirmation' },
        args: { labels: evt.label || '', text: String(evt.text || '').slice(0, 400) },
        signal: this.inFlightTasks.get(taskId)?.abortController?.signal,
      }).then(async (allowed) => {
        const slot = this.inFlightTasks.get(taskId);
        const sessionId = slot?.sessionId;
        if (!sessionId || slot.currentTurnId !== evt.turnId || this.turnWaiters.get(evt.turnId) !== waiter) return;
        const res = await this.wsHub.request(
          allowed ? 'APPROVE_CARD' : 'REJECT_CARD',
          { sessionId, turnId: evt.turnId, fingerprint: evt.fingerprint || '' },
          { timeoutMs: 4_000 },
        ).catch(() => ({ clicked: false }));
        if (allowed && res?.clicked) {
          this.emitTaskEvent(taskId, {
            type: 'approval',
            callId,
            allowed: true,
            label: res.label || evt.label || 'Allow',
            ts: this.now(),
          });
          return;
        }
        if (allowed) {
          if (this.turnWaiters.get(evt.turnId) === waiter) {
            this.turnWaiters.delete(evt.turnId);
            waiter.reject(new WebAcpError('ERR_PERMISSION_DENIED', 'The confirmation card changed or has no allow-once button.', 403));
          }
          if (sessionId && this.wsHub.isOnline()) {
            void this.wsHub.request('CANCEL_TURN', { sessionId, turnId: evt.turnId }, { timeoutMs: 3_000 }).catch(() => {});
          }
          return;
        }

        this.emitTaskEvent(taskId, {
          type: 'approval_declined',
          callId,
          clickedDeny: Boolean(res?.clicked),
          ts: this.now(),
        });
        // A card left on screen keeps the page busy until the timeout. Rejecting it clears the
        // page; when the card offers no reject button, fail the turn instead of waiting ~9 minutes.
        if (!res?.clicked && this.turnWaiters.get(evt.turnId) === waiter) {
          this.turnWaiters.delete(evt.turnId);
          waiter.reject(new WebAcpError(
            'ERR_PERMISSION_DENIED',
            'The host denied the Gemini Web confirmation card and the card could not be dismissed.',
            403,
          ));
          if (sessionId && this.wsHub.isOnline()) {
            void this.wsHub.request('CANCEL_TURN', { sessionId, turnId: evt.turnId }, { timeoutMs: 3_000 }).catch(() => {});
          }
        }
      });
      return;
    }

    if (evt.type === 'APPROVAL_CARD_CLEARED') {
      if (!this.autoClickNativeCard) {
        const waiter = evt.turnId ? this.turnWaiters.get(evt.turnId) : null;
        if (waiter) {
          this.emitTaskEvent(waiter.taskId, {
            type: 'native_card_cleared',
            callId: `card-${evt.fingerprint || 'native'}`,
            turnId: evt.turnId,
            fingerprint: evt.fingerprint || '',
          });
          this.emitTaskEvent(waiter.taskId, {
            type: 'thought_delta',
            delta: '\n[Gemini Web native confirmation card resolved in browser.]\n',
          });
        }
      }
      return;
    }

    if (evt.type === 'QUOTA_NOTICE') {
      this.lastQuotaNotice = {
        message: String(evt.message || '').trim(),
        resetAt: String(evt.resetAt || '').trim(),
        ts: this.now(),
      };
      return;
    }

    const waiter = evt.turnId ? this.turnWaiters.get(evt.turnId) : null;
    if (!waiter) return;

    if (evt.type === 'STREAM_DELTA') {
      waiter.onDelta(evt);
    } else if (evt.type === 'THOUGHT_DELTA') {
      waiter.onThought(evt);
    } else if (evt.type === 'TURN_DONE') {
      this.clearQuotaCircuit();
      this.log({ event: 'turn_done', taskId: waiter.taskId, sessionId: waiter.sessionId, turnId: evt.turnId, replyChars: String(evt.finalText || '').length });
      this.turnWaiters.delete(evt.turnId);
      waiter.resolve(evt);
    } else if (evt.type === 'TURN_ERROR') {
      const errCode = evt.code || 'ERR_BROWSER_TURN';
      const errDetail = evt.detail || 'Browser turn failed.';
      this.log({ event: 'turn_error', taskId: waiter.taskId, sessionId: waiter.sessionId, turnId: evt.turnId, code: errCode });
      if (errCode === 'ERR_QUOTA_LIMIT') {
        this.recordQuotaLimit({ detail: errDetail, resetAt: this.lastQuotaNotice?.resetAt || '' });
      }
      this.turnWaiters.delete(evt.turnId);
      waiter.reject(new WebAcpError(
        errCode,
        errDetail,
        errCode === 'ERR_QUOTA_LIMIT' ? 429 : 502,
      ));
    }
  }

  #clearDisconnectGraceTimer() {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  #rejectAllTurnWaiters(code, detail) {
    this.#clearDisconnectGraceTimer();
    for (const [turnId, waiter] of this.turnWaiters) {
      this.turnWaiters.delete(turnId);
      waiter.reject(new WebAcpError(code, detail, 503));
    }
  }

  #onExtensionDisconnected() {
    if (this.turnWaiters.size === 0) return;
    if (this.reconnectGraceMs <= 0) {
      this.#rejectAllTurnWaiters('ERR_EXTENSION_DISCONNECTED', 'Browser extension disconnected while turn was active.');
      return;
    }
    if (this.disconnectGraceTimer) return;
    this.log({ event: 'extension_ws_grace_wait_started', graceMs: this.reconnectGraceMs, activeTurns: this.turnWaiters.size });
    this.disconnectGraceTimer = setTimeout(() => {
      this.disconnectGraceTimer = null;
      if (!this.wsHub.isOnline()) {
        this.#rejectAllTurnWaiters(
          'ERR_EXTENSION_DISCONNECTED',
          `Browser extension disconnected and did not reconnect within ${this.reconnectGraceMs} ms.`,
        );
      }
    }, this.reconnectGraceMs);
    this.disconnectGraceTimer.unref?.();
  }

  async #onExtensionReady() {
    this.#clearDisconnectGraceTimer();
    if (this.turnWaiters.size === 0) return;
    const activeEntries = [...this.turnWaiters.entries()].filter(([, waiter]) => waiter.dispatched !== false);
    if (activeEntries.length === 0) return;
    await Promise.all(activeEntries.map(async ([turnId, waiter]) => {
      try {
        const state = await this.wsHub.request('QUERY_TURN_STATE', {
          sessionId: waiter.sessionId,
          turnId,
        }, { timeoutMs: 4_500 });
        if (this.turnWaiters.get(turnId) !== waiter) return;
        if (state?.status === 'completed') {
          if (typeof state.finalText === 'string' && state.finalText) {
            waiter.onDelta({ fullText: state.finalText });
          }
          this.turnWaiters.delete(turnId);
          waiter.resolve({
            type: 'TURN_DONE',
            turnId,
            finalText: state.finalText || '',
            conversationUrl: state.conversationUrl || null,
            title: state.title || null,
          });
        } else if (state?.status === 'error') {
          this.turnWaiters.delete(turnId);
          waiter.reject(new WebAcpError(
            state.code || 'ERR_BROWSER_TURN',
            state.detail || 'Browser turn failed during extension reconnect.',
            502,
          ));
        } else if (state?.status === 'running') {
          if (typeof state.currentText === 'string' && state.currentText) {
            waiter.onDelta({ fullText: state.currentText });
          }
        } else {
          this.turnWaiters.delete(turnId);
          waiter.reject(new WebAcpError(
            'ERR_EXTENSION_DISCONNECTED',
            `Active browser turn ${turnId} was lost across extension reconnect (${state?.reason || 'unknown'}).`,
            503,
          ));
        }
      } catch {
        // If WS dropped again during probe, #onExtensionDisconnected handles the next grace window
      }
    }));
  }

  getPreferences() {
    const prefs = readDaemonPreferences(this.env);
    if (typeof this.autoLaunchBrowserOverride === 'boolean') {
      return {
        ...prefs,
        autoLaunchBrowser: this.autoLaunchBrowserOverride,
        lockedByCode: true,
      };
    }
    return prefs;
  }

  setPreferences(patch = {}) {
    writeDaemonPreferences(patch, this.env);
    return this.getPreferences();
  }

  async #waitForWsOnline(waitMs, signal) {
    if (this.wsHub.isOnline()) return true;
    if (waitMs <= 0 || signal?.aborted) return Boolean(this.wsHub.isOnline());
    if (typeof this.wsHub.waitForOnline === 'function') {
      return this.wsHub.waitForOnline({ timeoutMs: waitMs, signal });
    }
    return new Promise((resolveWait) => {
      const finish = () => {
        clearTimeout(timer);
        this.wsHub.off?.('ready', onReady);
        signal?.removeEventListener?.('abort', onAbort);
        resolveWait(Boolean(this.wsHub.isOnline()));
      };
      const onReady = () => finish();
      const onAbort = () => finish();
      const timer = setTimeout(finish, waitMs);
      timer.unref?.();
      this.wsHub.on?.('ready', onReady);
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  async #ensureExtensionOnline({ signal, budgetMs } = {}) {
    if (this.wsHub.isOnline() || signal?.aborted) return;
    const prefs = this.getPreferences();
    if (
      prefs.autoLaunchBrowser &&
      this.browser &&
      typeof this.browser.status === 'function' &&
      typeof this.browser.launch === 'function'
    ) {
      try {
        const st = this.browser.status();
        const profileReady = Boolean(st?.executable && (st.supportsUnpackedExtension || st.extensionInstalledInProfile));
        if (!st?.running && profileReady) {
          if (!this.browserAutoLaunchPromise) {
            this.log({
              event: 'browser_autolaunch_started',
              appName: st.appName || null,
              profileId: st.profileId || 'default',
            });
            this.browserAutoLaunchPromise = Promise.resolve()
              .then(() => this.browser.launch({ hidden: true }))
              .catch((err) => {
                this.log({ event: 'browser_autolaunch_failed', detail: String(err?.message || err) });
                return null;
              })
              .finally(() => {
                this.browserAutoLaunchPromise = null;
              });
          }
          await this.browserAutoLaunchPromise;
        }
      } catch (err) {
        this.log({ event: 'browser_autolaunch_probe_failed', detail: String(err?.message || err) });
      }
    }
    if (this.wsHub.isOnline() || signal?.aborted) return;
    const effectiveWaitMs = budgetMs === undefined
      ? this.connectWaitMs
      : Math.min(this.connectWaitMs, Math.max(0, Number(budgetMs)));
    if (effectiveWaitMs > 0) {
      await this.#waitForWsOnline(effectiveWaitMs, signal);
    }
  }

  async listModels({ sessionId = null, mode = 'task' } = {}) {
    if (!VALID_MODES.has(mode)) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'mode must be task, plan, or chat.');
    }
    await this.#ensureExtensionOnline();
    const session = sessionId ? this.store.getSession(sessionId) : null;
    return this.wsHub.request('LIST_MODELS', {
      sessionId: sessionId || '__probe__',
      conversationUrl: session?.conversation_url || null,
      mode: mode === 'chat' ? 'chat' : 'task',
    });
  }

  static MODEL_PROBE_TTL_MS = 5 * 60_000;
  static MODEL_PROBE_TIMEOUT_MS = 6_000;

  /**
   * Best-effort cached probe of the live unlocked model menu. Never throws
   * and never stalls the turn: bounded by a short timeout, and on failure
   * returns null so callers keep the static model table behavior.
   */
  async #probeLiveModelsCached() {
    const now = this.now();
    if (this.modelProbeCache.models && now - this.modelProbeCache.at < WebTaskCoordinator.MODEL_PROBE_TTL_MS) {
      return this.modelProbeCache.models;
    }
    if (!this.modelProbeCache.inFlight) {
      this.modelProbeCache.inFlight = this.listModels({ sessionId: null, mode: 'task' })
        .then((res) => {
          const models = Array.isArray(res?.models) ? res.models : [];
          this.modelProbeCache.models = models;
          this.modelProbeCache.at = this.now();
          return models;
        })
        .catch(() => null)
        .finally(() => {
          this.modelProbeCache.inFlight = null;
        });
    }
    return Promise.race([
      this.modelProbeCache.inFlight,
      sleep(WebTaskCoordinator.MODEL_PROBE_TIMEOUT_MS).then(() => null),
    ]);
  }

  /**
   * Resolve a requested model against the live menu with Helium<->Hydrogen
   * fallback. Returns `{ model, notice }` where notice is a user-facing
   * fallback message (emitted at most once per session per pair) or null.
   */
  async #resolveModelForTurn({ sessionId, requestedModel }) {
    const requested = String(requestedModel || 'default').trim() || 'default';
    if (requested === 'default') return { model: requested, notice: null };
    const liveModels = await this.#probeLiveModelsCached();
    if (!Array.isArray(liveModels) || liveModels.length === 0) {
      return { model: requested, notice: null };
    }
    const resolved = resolveModelWithFallback(requested, liveModels);
    if (!resolved.note || !resolved.fallbackFrom) {
      return { model: resolved.model, notice: null };
    }
    const noticeKey = `${sessionId || '__none__'}:${resolved.fallbackFrom}->${resolved.model}`;
    let notice = null;
    if (!this.modelFallbackNotices.has(noticeKey)) {
      this.modelFallbackNotices.set(noticeKey, true);
      notice = resolved.note;
    }
    return { model: resolved.model, notice };
  }

  async readQuota() {
    await this.#ensureExtensionOnline();
    return this.wsHub.request('READ_QUOTA', {});
  }

  async syncSession(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    const hasPulledBaseline = !session.last_marker && Number(session.synced_external_count || 0) > 0;
    if (!session.conversation_url || (!session.last_marker && !hasPulledBaseline)) {
      return {
        ok: true,
        syncedCount: 0,
        turns: [],
        inProgress: false,
        pendingPrompt: null,
        windowTitle: session.window_title || null,
      };
    }
    await this.#ensureExtensionOnline();
    const res = await this.wsHub.request('SYNC_CONVERSATION', {
      sessionId,
      conversationUrl: session.conversation_url,
      afterMarker: session.last_marker || null,
      cleanPulledHistory: hasPulledBaseline,
    });
    const rawTurns = Array.isArray(res?.turns) ? res.turns : [];
    const { delta, session: updated } = this.store.recordExternalTurns(sessionId, rawTurns, {
      windowTitle: res?.windowTitle || null,
    });
    return {
      ok: true,
      syncedCount: delta.length,
      turns: delta,
      inProgress: Boolean(res?.inProgress),
      pendingPrompt: typeof res?.pendingPrompt === 'string' && res.pendingPrompt.trim() ? res.pendingPrompt.trim() : null,
      windowTitle: updated?.window_title || res?.windowTitle || null,
    };
  }

  async listRecentConversations({ limit = 20 } = {}) {
    await this.#ensureExtensionOnline();
    const res = await this.wsHub.request('LIST_RECENT_CONVERSATIONS', { limit });
    const conversations = (Array.isArray(res?.conversations) ? res.conversations : []).map((item) => ({
      ...item,
      title: normalizeConversationTitle(item?.title) || item?.title || item?.conversationId || 'Untitled',
    }));
    return { ok: true, conversations };
  }

  async pullSession(sessionId, { target = '' } = {}) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    if (this.store.activeTaskForSession(sessionId)) {
      throw new WebAcpError('ERR_SESSION_BUSY', 'Cannot pull a conversation while a turn is active.', 409);
    }
    const rawTarget = String(target || '').trim();
    if (!rawTarget) {
      throw new WebAcpError('ERR_INVALID_ARGUMENT', 'Provide `current`, a Gemini Web conversation URL/ID, or a conversation title.');
    }

    await this.#ensureExtensionOnline();
    let useActiveTab = false;
    let conversationUrl = null;

    if (/^(?:current|active)$/i.test(rawTarget)) {
      useActiveTab = true;
    } else {
      conversationUrl = normalizeConversationUrl(rawTarget);
      if (!conversationUrl && /^[a-zA-Z0-9_-]{8,64}$/.test(rawTarget) && !/^(?:list|help)$/i.test(rawTarget)) {
        conversationUrl = normalizeConversationUrl(`/app/${rawTarget}`);
      }
      if (!conversationUrl) {
        const recent = await this.listRecentConversations({ limit: 30 });
        const needle = rawTarget.toLowerCase();
        const exact = recent.conversations.filter((c) => String(c.title || '').toLowerCase() === needle);
        const matches = exact.length > 0
          ? exact
          : recent.conversations.filter((c) => String(c.title || '').toLowerCase().includes(needle));
        if (matches.length === 0) {
          throw new WebAcpError(
            'ERR_PULL_NOT_FOUND',
            `No open tab or sidebar conversation matched "${rawTarget}". Run "/pull list" to see available conversations.`,
            404,
          );
        }
        if (matches.length > 1) {
          const choices = matches.slice(0, 5).map((c) => `${c.title} (${c.conversationId})`).join('; ');
          throw new WebAcpError(
            'ERR_PULL_AMBIGUOUS',
            `Multiple conversations matched "${rawTarget}": ${choices}. Pass an exact ID or URL.`,
            409,
          );
        }
        conversationUrl = matches[0].conversationUrl;
      }
    }

    const pulled = await this.wsHub.request('PULL_CONVERSATION', {
      sessionId,
      ...(useActiveTab ? { useActiveTab: true } : { conversationUrl }),
    });
    const resolvedUrl = normalizeConversationUrl(pulled?.conversationUrl || conversationUrl);
    const imported = this.store.importPulledConversation(sessionId, {
      conversationUrl: resolvedUrl,
      tabId: pulled?.tabId ?? null,
      windowTitle: pulled?.windowTitle || null,
      turns: Array.isArray(pulled?.turns) ? pulled.turns : [],
    });
    this.autoBootstrap.releaseSession(sessionId);
    return {
      ok: true,
      importedCount: imported.turns.length,
      turns: imported.turns,
      conversationUrl: resolvedUrl,
      conversationId: parseConversationId(resolvedUrl),
      windowTitle: imported.session?.window_title || normalizeConversationTitle(pulled?.windowTitle) || null,
      session: imported.session,
    };
  }

  async compactSession(sessionId, { instructions = '', strategy = 'auto', signal } = {}) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    if (this.store.activeTaskForSession(sessionId)) {
      throw new WebAcpError('ERR_SESSION_BUSY', 'Cannot compact session while a turn is active.', 409);
    }
    if (session.conversation_url && session.last_marker && this.wsHub.isOnline()) {
      try {
        await this.syncSession(sessionId);
      } catch {}
    }
    const refreshed = this.store.getSession(sessionId) || session;
    const uncompactedTasks = this.store.listSessionCompletedTasks(sessionId, {
      afterTaskId: refreshed.compacted_through_task_id || null,
    });
    if (uncompactedTasks.length === 0 && !refreshed.compaction_summary) {
      return {
        ok: true,
        compacted: false,
        reason: 'no_turns',
        summary: '',
        compactedTurns: 0,
        preservedTurns: 0,
        session: refreshed,
      };
    }

    const { head, recent } = splitTasksForCompaction(uncompactedTasks);
    const tasksToSummarize = head.length > 0 ? head : uncompactedTasks;
    const pivotTaskId = tasksToSummarize.length > 0
      ? tasksToSummarize[tasksToSummarize.length - 1].task_id
      : (refreshed.compacted_through_task_id || refreshed.last_task_id || null);

    let summary = '';
    let usedStrategy = 'deterministic';
    if (strategy !== 'deterministic' && tasksToSummarize.length > 0 && this.wsHub.isOnline()) {
      const ephemeralSessionId = `__compact_${randomUUID().slice(0, 8)}`;
      const ephemeralSlot = {
        sessionId: ephemeralSessionId,
        currentTurnId: null,
        abortController: new AbortController(),
      };
      const onAbort = () => ephemeralSlot.abortController.abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        const compactionPrompt = buildSessionCompactionPrompt({
          priorSummary: refreshed.compaction_summary || '',
          tasks: tasksToSummarize,
          customInstructions: instructions,
        });
        const stepRes = await this.#runSingleBrowserStep({
          taskId: `compact-${sessionId.slice(0, 8)}`,
          sessionId: ephemeralSessionId,
          slot: ephemeralSlot,
          text: compactionPrompt,
          conversationUrl: null,
          newChat: true,
          mode: 'chat',
          model: await this.#resolveModelForTurn({ sessionId: null, requestedModel: 'Helium' })
            .then((r) => r.model)
            .catch(() => 'Helium'),
          stripToolBlocks: false,
          timeoutMs: Math.min(45_000, this.timeoutMs),
          onCleanDelta: () => {},
        });
        const candidate = String(stepRes?.finalText || '').trim();
        if (candidate && candidate.includes('## Objective') && !isTransientErrorReply(candidate) && !isCannedRefusalReply(candidate)) {
          summary = candidate;
          usedStrategy = 'llm';
        }
      } catch {
        // Fall back deterministically to the local SQLite ledger summary
      } finally {
        signal?.removeEventListener?.('abort', onAbort);
        if (this.wsHub.isOnline()) {
          await this.wsHub.request('CLOSE_TAB', { sessionId: ephemeralSessionId }, { timeoutMs: 2_500 }).catch(() => {});
        }
      }
    }

    if (!summary) {
      summary = buildDeterministicCompactionSummary({
        priorSummary: refreshed.compaction_summary || '',
        tasks: tasksToSummarize,
        customInstructions: instructions,
      });
      usedStrategy = 'deterministic';
    }

    const hadBoundTab = Boolean(refreshed.conversation_url || refreshed.tab_id);
    const updatedSession = this.store.recordSessionCompaction(sessionId, {
      summary,
      compactedThroughTaskId: pivotTaskId,
      unbindConversation: true,
    });
    if (hadBoundTab && this.wsHub.isOnline()) {
      await this.wsHub.request('CLOSE_TAB', { sessionId }, { timeoutMs: 2_500 }).catch(() => {});
    }

    return {
      ok: true,
      compacted: true,
      strategy: usedStrategy,
      summary,
      compactedTurns: tasksToSummarize.length,
      preservedTurns: head.length > 0 ? recent.length : 0,
      session: updatedSession,
    };
  }

  forkSession(sourceSessionId, {
    targetSessionId = randomUUID(),
    cwd,
    additionalDirectories = [],
    mode,
    model,
    toolTransport,
    attachDirectory,
    mcpServers = undefined,
  } = {}) {
    if (this.store.activeTaskForSession(sourceSessionId)) {
      throw new WebAcpError('ERR_SESSION_BUSY', 'Cannot fork session while a turn is active.', 409);
    }
    const source = this.store.getSession(sourceSessionId);
    const completedTasks = source ? this.store.listSessionCompletedTasks(sourceSessionId) : [];
    let summaryOverride;
    if (source && completedTasks.length > 0) {
      const uncompacted = this.store.listSessionCompletedTasks(sourceSessionId, {
        afterTaskId: source.compacted_through_task_id || null,
      });
      if (!source.compaction_summary || uncompacted.length > 3) {
        summaryOverride = buildDeterministicCompactionSummary({
          priorSummary: source.compaction_summary || '',
          tasks: uncompacted.length > 0 ? uncompacted : completedTasks,
        });
      }
    }
    const result = this.store.forkSession({
      sourceSessionId,
      targetSessionId,
      cwd,
      additionalDirectories,
      mode,
      model,
      toolTransport,
      attachDirectory,
      summaryOverride,
    });
    if (Array.isArray(mcpServers)) {
      this.sessionMcp.setServers(result.session.session_id, mcpServers);
    }
    return result;
  }

  submit({
    taskId,
    sessionId = null,
    prompt,
    images = undefined,
    mode,
    model = null,
    directory = null,
    requireExistingDirectory = true,
    continueFromTaskId = null,
    timeoutSeconds = null,
    marker,
    roots = null,
    mcpServers = undefined,
    approvalMode = null,
    clientCapabilities = null,
  }) {
    const quota = this.getQuotaCircuit();
    if (quota.active) {
      throw new WebAcpError(
        'ERR_QUOTA_LIMIT',
        `${quota.detail}${quota.resetAt ? ` (resets ${quota.resetAt})` : ''} [quota circuit active for ${Math.max(1, Math.ceil(quota.remainingMs / 1000))}s]`,
        429,
      );
    }
    const normalizedImages = normalizeTurnImages(images);
    if (sessionId && Array.isArray(mcpServers)) {
      this.sessionMcp.setServers(sessionId, mcpServers);
    }
    const normalizedApprovalMode = VALID_APPROVAL_MODES.has(approvalMode) ? approvalMode : null;
    const session = sessionId ? this.store.getSession(sessionId) : null;
    const effectiveMode = mode || session?.mode || 'task';
    const effectiveModel = model || session?.model || null;
    const resolvedContinueFromTaskId = continueFromTaskId || (
      session && session.turns > 0 && session.last_task_id ? session.last_task_id : null
    );
    const isInitialTurn = !resolvedContinueFromTaskId && (!session || session.turns === 0);
    const effectiveDirectory = isAgenticMode(effectiveMode)
      ? (directory ?? (isInitialTurn ? session?.attach_directory ?? null : null))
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
      this.taskRuntimeOptions.set(taskId, {
        approvalMode: normalizedApprovalMode,
        images: normalizedImages,
        clientCapabilities: isPlainObject(clientCapabilities) ? clientCapabilities : null,
      });
      this.log({
        event: 'task_queued',
        taskId,
        sessionId,
        mode: effectiveMode,
        model: task.model,
        conversationUrl: task.conversation_url,
      });
      this.kick();
    }
    return { task, created };
  }

  kick() {
    if (this.pumping || this.store?.db?.isOpen === false) return;
    this.pumping = true;
    setImmediate(() => {
      try {
        if (this.store?.db?.isOpen === false) return;
        // Dispatch all runnable sessions concurrently!
        for (;;) {
          const next = this.store.nextRunnableQueued();
          if (!next) break;
          this.#launchTaskFiber(next);
        }
      } finally {
        this.pumping = false;
        this.#notifyIdleIfEmpty();
      }
    });
  }

  #notifyIdleIfEmpty() {
    if (this.store?.db?.isOpen === false) return;
    if (this.inFlightTasks.size === 0 && !this.store.nextRunnableQueued()) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
  }

  #launchTaskFiber(task) {
    const { task_id: taskId, session_id: sessionId } = task;
    try {
      this.store.transition(taskId, 'submitting');
    } catch {
      return;
    }

    const abortController = new AbortController();
    const slot = { sessionId, currentTurnId: null, abortController };
    this.inFlightTasks.set(taskId, slot);

    this.#executeTask(task, slot)
      .catch((error) => {
        this.log({ event: 'task_fiber_error', taskId, detail: String(error?.message || error) });
      })
      .finally(() => {
        this.inFlightTasks.delete(taskId);
        this.kick();
      });
  }

  async #runSingleBrowserStep({
    taskId,
    sessionId,
    slot,
    text,
    images = [],
    conversationUrl,
    newChat,
    mode,
    model,
    chipAppName = '',
    stripToolBlocks = false,
    toolNonce = null,
    loopbackTools = [],
    timeoutMs,
    onCleanDelta,
  }) {
    const quota = this.getQuotaCircuit();
    if (quota.active) {
      throw new WebAcpError(
        'ERR_QUOTA_LIMIT',
        `${quota.detail}${quota.resetAt ? ` (resets ${quota.resetAt})` : ''} [quota circuit active for ${Math.max(1, Math.ceil(quota.remainingMs / 1000))}s]`,
        429,
      );
    }
    const pendingSessionCancel = sessionId ? this.sessionCancels.get(sessionId) : null;
    if (pendingSessionCancel) {
      await pendingSessionCancel.catch(() => {});
      if (slot.abortController.signal.aborted) {
        throw new WebAcpError('ERR_TASK_CANCELLED', 'Task cancelled.', 499);
      }
    }
    await this.#ensureExtensionOnline({
      signal: slot.abortController.signal,
      budgetMs: timeoutMs,
    });
    if (slot.abortController.signal.aborted) {
      throw new WebAcpError('ERR_TASK_CANCELLED', 'Task cancelled.', 499);
    }

    const turnId = `turn_${taskId}_${randomUUID().slice(0, 8)}`;
    slot.currentTurnId = turnId;
    let emittedCleanPrefix = '';
    let bestStreamedCleanText = '';
    let timer;

    const cleanupWaiter = () => {
      clearTimeout(timer);
      this.turnWaiters.delete(turnId);
      if (this.turnWaiters.size === 0) {
        this.#clearDisconnectGraceTimer();
      }
      if (slot.currentTurnId === turnId) {
        slot.currentTurnId = null;
      }
    };

    const turnDonePromise = new Promise((resolveTurn, rejectTurn) => {
      timer = setTimeout(() => {
        cleanupWaiter();
        rejectTurn(new WebAcpError('ERR_TASK_TIMEOUT', `Browser step timed out after ${timeoutMs} ms.`, 504));
      }, timeoutMs);
      timer.unref?.();

      const allowUrlMigration = Boolean(
        newChat || !conversationUrl || !/\/app\/[a-zA-Z0-9_-]{6,}/.test(String(conversationUrl)),
      );
      this.turnWaiters.set(turnId, {
        taskId,
        sessionId: sessionId || taskId,
        allowUrlMigration,
        dispatched: true,
        onDelta: (evt) => {
          const fullRaw = typeof evt.fullText === 'string' ? evt.fullText : '';
          const visibleText = stripToolBlocks
            ? stripLoopbackToolBlocks(fullRaw, {
                streaming: true,
                nonce: toolNonce,
                tools: loopbackTools,
              })
            : fullRaw;
          const trimmedVis = visibleText.trim();
          if (
            trimmedVis &&
            !isCannedRefusalReply(trimmedVis) &&
            !isTransientErrorReply(trimmedVis) &&
            visibleText.length >= bestStreamedCleanText.length
          ) {
            bestStreamedCleanText = visibleText;
          }
          const delta = computeMonotonicStreamDelta(emittedCleanPrefix, visibleText);
          if (delta) {
            emittedCleanPrefix = visibleText.startsWith(emittedCleanPrefix)
              ? visibleText
              : `${emittedCleanPrefix}${delta}`;
            onCleanDelta(delta);
          }
        },
        onThought: (evt) => {
          if (typeof evt.delta === 'string' && evt.delta) {
            this.emitTaskEvent(taskId, {
              type: 'thought_delta',
              delta: evt.delta,
              ...(evt.replace ? { replace: true } : {}),
            });
          }
        },
        resolve: (val) => {
          cleanupWaiter();
          resolveTurn({ ...val, emittedCleanPrefix, bestStreamedCleanText });
        },
        reject: (err) => {
          cleanupWaiter();
          if (err && typeof err === 'object') {
            err.emittedCleanPrefix = emittedCleanPrefix;
            err.bestStreamedCleanText = bestStreamedCleanText;
          }
          rejectTurn(err);
        },
      });
    });

    try {
      const sendPromise = this.wsHub.request('SEND_TURN', {
        turnId,
        sessionId: sessionId || taskId,
        conversationUrl,
        newChat,
        text,
        ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
        mode,
        model: model || 'default',
        chipAppName,
        timeoutMs,
      }, { signal: slot.abortController.signal });

      const [, done] = await Promise.all([sendPromise, turnDonePromise]);
      return done;
    } finally {
      cleanupWaiter();
    }
  }

  getTunnelStatus({ force = false } = {}) {
    const ts = this.now();
    if (!force && this.cachedTunnelStatus && ts - this.cachedTunnelStatusAt < 10_000) {
      return this.cachedTunnelStatus;
    }
    const gwPort = this.nativeMcpGateway?.status?.()?.port || resolveNativeMcpPort(this.env);
    const computed = typeof this.tunnelStatusProvider === 'function'
      ? this.tunnelStatusProvider({ gatewayPort: gwPort, env: this.env })
      : getTunnelStatus({ gatewayPort: gwPort, env: this.env });
    this.cachedTunnelStatus = computed;
    this.cachedTunnelStatusAt = ts;
    return computed;
  }

  async getTunnelStatusAsync({ force = false } = {}) {
    const ts = this.now();
    if (!force && this.cachedTunnelStatus && ts - this.cachedTunnelStatusAt < 10_000) {
      return this.cachedTunnelStatus;
    }
    if (!force && this.tunnelStatusInFlight) {
      return this.tunnelStatusInFlight;
    }
    const gwPort = this.nativeMcpGateway?.status?.()?.port || resolveNativeMcpPort(this.env);
    let run;
    run = (async () => {
      try {
        const computed = typeof this.tunnelStatusProvider === 'function'
          ? await this.tunnelStatusProvider({ gatewayPort: gwPort, env: this.env })
          : await getTunnelStatusAsync({ gatewayPort: gwPort, env: this.env });
        this.cachedTunnelStatus = computed;
        this.cachedTunnelStatusAt = this.now();
        return computed;
      } finally {
        if (this.tunnelStatusInFlight === run) {
          this.tunnelStatusInFlight = null;
        }
      }
    })();
    this.tunnelStatusInFlight = run;
    return run;
  }

  async getNativeMcpHealth() {
    if (!this.nativeMcpGateway) {
      return {
        enabled: false,
        listening: false,
        port: resolveNativeMcpPort(this.env),
        clientBound: false,
        readyForAuto: false,
        tunnel: null,
      };
    }
    const gw = this.nativeMcpGateway.status();
    const clientBound = Boolean(this.nativeMcpGateway.hasAuthorizedClients?.());
    const tunnel = await this.getTunnelStatusAsync();
    const gatewayReachable = Boolean(gw.listening || this.nativeMcpGateway.allowInProcessAuto === true);
    return {
      enabled: true,
      ...gw,
      clientBound,
      readyForAuto: Boolean(gatewayReachable && clientBound && tunnel?.funnelActive),
      tunnel,
    };
  }

  resolveEffectiveTransport(configuredTransport, mode) {
    if (!isAgenticMode(mode)) return 'none';
    const raw = configuredTransport || this.defaultTransport || 'auto';
    if (raw !== 'auto') return raw;
    if (!this.nativeMcpGateway) return 'loopback';
    const gw = this.nativeMcpGateway.status?.() || {};
    const gatewayReachable = Boolean(gw.listening || this.nativeMcpGateway.allowInProcessAuto === true);
    if (!gatewayReachable) return 'loopback';
    // Zero-overhead fast-path: until a Cloud MCP client has bound once via OAuth 2.1 or /mcp initialize,
    // keep 127.0.0.1 loopback immediately without spawning tailscale subprocesses or selecting an unbound @Chip.
    if (!this.nativeMcpGateway.hasAuthorizedClients?.()) return 'loopback';
    const tunnel = this.getTunnelStatus();
    return tunnel?.funnelActive ? 'native' : 'loopback';
  }

  async resolveEffectiveTransportAsync(configuredTransport, mode) {
    if (!isAgenticMode(mode)) return 'none';
    const raw = configuredTransport || this.defaultTransport || 'auto';
    if (raw !== 'auto') return raw;
    if (!this.nativeMcpGateway) return 'loopback';
    const gw = this.nativeMcpGateway.status?.() || {};
    const gatewayReachable = Boolean(gw.listening || this.nativeMcpGateway.allowInProcessAuto === true);
    if (!gatewayReachable) return 'loopback';
    if (!this.nativeMcpGateway.hasAuthorizedClients?.()) return 'loopback';
    const tunnel = await this.getTunnelStatusAsync();
    return tunnel?.funnelActive ? 'native' : 'loopback';
  }

  async #executeTask(initialTask, slot) {
    const { task_id: taskId, session_id: sessionId } = initialTask;
    const session = sessionId ? this.store.getSession(sessionId) : null;
    const configuredTransport = session?.tool_transport || this.defaultTransport;
    const transport = await this.resolveEffectiveTransportAsync(configuredTransport, initialTask.mode);
    const taskBudgetMs = initialTask.timeout_ms || this.timeoutMs;
    const isFollowUp = Boolean(
      initialTask.continue_from_task_id ||
      session?.conversation_url ||
      (session?.turns ?? 0) > 0,
    );
    const initialConvUrl = session?.conversation_url || initialTask.conversation_url || null;
    const isFreshTabTurn = !initialConvUrl;

    try {
      const pendingSessionCancel = sessionId ? this.sessionCancels.get(sessionId) : null;
      if (pendingSessionCancel) {
        await pendingSessionCancel.catch(() => {});
        if (slot.abortController.signal.aborted) {
          return;
        }
      }

      // Piggyback manual web turns sync before submitting follow-up turn on an already-bound tab
      if (sessionId && isFollowUp && session?.conversation_url && (session?.last_marker || Number(session?.synced_external_count || 0) > 0)) {
        try {
          const synced = await this.syncSession(sessionId);
          if (synced.turns.length > 0) {
            this.emitTaskEvent(taskId, {
              type: 'external_sync',
              turns: synced.turns,
              windowTitle: synced.windowTitle || null,
            });
          }
        } catch {}
      }

      let activeCompactionSummary = session?.compaction_summary || '';
      let compactedThroughTaskId = session?.compacted_through_task_id || null;
      let seededTabContext = '';
      if (sessionId && isFreshTabTurn && isFollowUp) {
        const recentUncompacted = this.store.listSessionCompletedTasks(sessionId, {
          afterTaskId: compactedThroughTaskId,
        });
        if (!activeCompactionSummary && recentUncompacted.length > 0) {
          const { head, recent } = splitTasksForCompaction(recentUncompacted);
          activeCompactionSummary = head.length > 0
            ? buildDeterministicCompactionSummary({ tasks: head })
            : '';
          seededTabContext = buildSeededTabContextBlock({
            compactionSummary: activeCompactionSummary,
            recentTasks: head.length > 0 ? recent : recentUncompacted,
            reason: session?.forked_from_session_id ? 'forked_session' : 'compacted_session',
          });
        } else {
          seededTabContext = buildSeededTabContextBlock({
            compactionSummary: activeCompactionSummary,
            recentTasks: recentUncompacted,
            reason: session?.forked_from_session_id ? 'forked_session' : 'compacted_session',
          });
        }
      }

      const normalizedTurnPrompt = (!isFreshTabTurn && isFollowUp)
        ? deduplicateFollowUpHostEnvelope(initialTask.prompt)
        : (this.autoBootstrapEnabled ? slimInitialHostEnvelope(initialTask.prompt) : initialTask.prompt);
      const effectiveUserPrompt = seededTabContext
        ? `${seededTabContext}\n\n[Current User Prompt]\n${normalizedTurnPrompt}`
        : normalizedTurnPrompt;
      let outboundPrompt = promptWithMarker(effectiveUserPrompt, initialTask.marker);

      // Helium/Hydrogen fallback: resolve the requested model against the live
      // Gemini Web menu once per turn; emit a one-shot user notice on fallback.
      let turnModel = initialTask.model || session?.model || 'default';
      if (turnModel !== 'default') {
        try {
          const resolvedTurnModel = await this.#resolveModelForTurn({ sessionId, requestedModel: turnModel });
          if (resolvedTurnModel.notice) {
            outboundPrompt = promptWithMarker(
              `[Model Availability Note for the assistant] ${resolvedTurnModel.notice}\n\n${effectiveUserPrompt}`,
              initialTask.marker,
            );
            this.emitTaskEvent(taskId, {
              type: 'thought_delta',
              delta: `\n[${resolvedTurnModel.notice}]\n`,
            });
            this.log({
              event: 'model_fallback_applied',
              taskId,
              sessionId,
              requested: initialTask.model || session?.model || 'default',
              resolved: resolvedTurnModel.model,
            });
          }
          turnModel = resolvedTurnModel.model;
        } catch {}
      }
      let loopbackToolsEnabled = false;
      let useBuiltinWorkspaceTools = false;
      let loopbackTools = [];
      let hostToolNames = [];
      let loopbackProjectRef = '';
      let wcProjectTargets = [];
      let toolNonce = null;
      const taskCwd = initialTask.directory || session?.cwd || process.cwd();
      const taskRoots = initialTask.roots || session?.roots || [taskCwd];
      const runtimeOpts = this.taskRuntimeOptions.get(taskId) || {};
      const taskApprovalMode = runtimeOpts.approvalMode ?? null;
      const taskClientCaps = runtimeOpts.clientCapabilities ?? null;
      const resolveMcpMeta = (toolName) => {
        if (!sessionId) return null;
        if (typeof this.sessionMcp.describeTool === 'function') {
          return this.sessionMcp.describeTool(sessionId, toolName);
        }
        if (typeof this.sessionMcp.ownsTool === 'function' && this.sessionMcp.ownsTool(sessionId, toolName)) {
          return { server: 'host', tool: toolName, readOnlyHint: false };
        }
        return null;
      };
      const isToolReadOnly = (toolName) => {
        const mcpMeta = resolveMcpMeta(toolName);
        if (mcpMeta) return mcpMeta.readOnlyHint === true;
        return isReadOnlyWebCodexTool(toolName);
      };

      if (transport === 'loopback' && isAgenticMode(initialTask.mode)) {
        const signal = slot.abortController.signal;
        let wcTools = [];
        try {
          // One catalog for the turn: an aggregator directory yields sibling repos and
          // worktrees, and every later call picks one exact target from this list.
          wcProjectTargets = this.webcodex.resolveTargets
            ? await this.webcodex.resolveTargets({ cwd: taskCwd, signal })
            : [];
          const requested = initialTask.project || '';
          const chosen = wcProjectTargets.length === 0
            ? null
            : selectWebCodexTarget(wcProjectTargets, requested);
          if (chosen?.target) {
            const wcCtx = await this.webcodex.resolveContext({ cwd: chosen.target.gitRoot, signal });
            wcTools = wcCtx.tools;
            loopbackProjectRef = wcCtx.projectRef || '';
          } else if (wcProjectTargets.length === 0) {
            const wcCtx = await this.webcodex.resolveContext({ cwd: taskCwd, signal });
            wcTools = wcCtx.tools;
            loopbackProjectRef = wcCtx.projectRef || '';
          } else {
            // Several worktrees and no choice yet: WebCodex's CLI surface exposes the same
            // shared tools across every checkout, so stop probing as soon as one running target
            // answers instead of spamming fetch failures across unstarted sibling ports. If no
            // target is running yet, auto-start the first configured checkout solely to read the
            // shared tool schemas while keeping loopbackProjectRef empty (explicit target required).
            for (const target of wcProjectTargets) {
              try {
                const ctx = await this.webcodex.resolveContext({
                  cwd: target.gitRoot,
                  signal,
                  allowAutoStart: false,
                });
                if (Array.isArray(ctx?.tools) && ctx.tools.length > 0) {
                  wcTools = ctx.tools;
                  break;
                }
              } catch {}
            }
            if (wcTools.length === 0) {
              const seedTarget = wcProjectTargets.find((t) => t?.configured) || wcProjectTargets[0];
              if (seedTarget?.gitRoot) {
                try {
                  const ctx = await this.webcodex.resolveContext({
                    cwd: seedTarget.gitRoot,
                    signal,
                    allowAutoStart: true,
                  });
                  if (Array.isArray(ctx?.tools)) wcTools = ctx.tools;
                } catch (err) {
                  this.log({
                    event: 'webcodex_target_unavailable',
                    taskId,
                    target: seedTarget.gitRoot,
                    detail: String(err?.message || err).slice(0, 160),
                  });
                }
              }
            }
          }
        } catch (err) {
          this.log({
            event: 'webcodex_loopback_unavailable_fallback',
            taskId,
            detail: String(err?.message || err),
          });
        }

        // Out-of-the-box zero-dep workspace fallback when external `webcodex` is not installed.
        if (
          wcTools.length === 0 &&
          this.webcodex instanceof LoopbackWebCodexClient &&
          !this.webcodex.customFetch &&
          wcProjectTargets.length <= 1 &&
          this.env.GEMINI_WEB_ACP_BUILTIN_TOOLS !== '0'
        ) {
          useBuiltinWorkspaceTools = true;
          wcTools = [...BUILTIN_WORKSPACE_TOOL_SCHEMAS];
        }

        // Host-supplied MCP tools do not depend on WebCodex being available for this cwd.
        const hostTools = sessionId
          ? await this.sessionMcp.listTools(sessionId, { signal }).catch(() => [])
          : [];
        hostToolNames = hostTools.map((tool) => tool.name);

        const interactiveTools = [];
        if (taskClientCaps?.planUpdates === true) {
          interactiveTools.push(UPDATE_PLAN_TOOL_SCHEMA);
        }
        if (taskClientCaps?.elicitationForm === true) {
          interactiveTools.push(ASK_USER_TOOL_SCHEMA);
        }

        loopbackTools = [...wcTools, ...interactiveTools, ...hostTools];
        if (loopbackTools.length > 0) {
          loopbackToolsEnabled = true;
          toolNonce = generateToolNonce();
          const headerOpts = {
            cwd: taskCwd,
            sid: shortSid(sessionId || taskId),
            tools: loopbackTools,
            projectRef: loopbackProjectRef,
            nonce: toolNonce,
            mode: initialTask.mode,
            hostTools: hostToolNames,
            projectTargets: wcProjectTargets,
          };
          const needsFullToolHeader = isFreshTabTurn || !session?.first_marker;
          const headerOrReminder = needsFullToolHeader
            ? buildLoopbackToolSystemHeader(headerOpts)
            : buildLoopbackToolReminder(headerOpts);
          const bottomNonceFooter = `[Active tool-call nonce for this reply: ${toolNonce} — echo this exact nonce in "gwa_mcp_call.nonce" if calling local tools]`;
          outboundPrompt = `${promptWithMarker(headerOrReminder, initialTask.marker)}\n\n${effectiveUserPrompt}\n\n${bottomNonceFooter}`;
        }
      } else if (transport === 'native' && isAgenticMode(initialTask.mode) && this.nativeMcpGateway) {
        this.nativeMcpGateway.registerActiveTurn({
          taskId,
          sessionId: sessionId || taskId,
          cwd: taskCwd,
          roots: taskRoots,
          mode: initialTask.mode,
          approvalMode: taskApprovalMode,
          clientCapabilities: taskClientCaps,
          generation: `${compactedThroughTaskId || session?.compacted_at || 0}:r0`,
          signal: slot.abortController.signal,
        });
      }

      this.store.transition(taskId, 'running');
      if (sessionId) {
        this.store.recordSessionSubmission(sessionId, {
          taskId,
          marker: initialTask.marker,
        });
      }

      let activeConvUrl = initialConvUrl;
      let stepPrompt = outboundPrompt;
      let stepImages = runtimeOpts.images ?? [];
      let stepNewChat = isFreshTabTurn;
      let accumulatedCleanReply = '';
      let reactStep = 0;
      const hasReactStepLimit = this.maxReactSteps > 0;
      const isUnderReactStepLimit = () => !hasReactStepLimit || reactStep < this.maxReactSteps;
      const isAtReactStepLimit = () => hasReactStepLimit && reactStep >= this.maxReactSteps;
      let forcedFinalSynthesis = false;
      let invalidEnvelopeRetries = 0;
      let transientRetries = 0;
      let rolloverCount = 0;
      let tabSteps = 0;
      let tabApproxChars = 0;
      const loopGuard = createLoopGuardState();
      const executedToolsHistory = [];
      const touchedFiles = [];
      let turnPhase = 'streaming';
      let turnPhaseTimer = null;

      for (;;) {
        if (slot.abortController.signal.aborted) {
          return;
        }

        const replySnapshotBeforeStep = accumulatedCleanReply;
        let stepEmittedAnyDelta = false;
        let stepResult;
        // "Reply finished but the turn is still running" visibility: while a step's browser
        // stream is silent (tools executing, tab switching, rollover bookkeeping), surface an
        // explicit turn_phase event instead of leaving the host guessing whether output ended.
        const emitTurnPhase = (phase, extra = {}) => {
          if (turnPhase === phase) return;
          turnPhase = phase;
          this.emitTaskEvent(taskId, {
            type: 'turn_phase',
            phase,
            ...(phase === 'awaiting_tools' ? { idleMs: this.turnPhaseIdleMs } : {}),
            ...extra,
          });
        };
        const noteStreamActivity = () => {
          if (turnPhaseTimer) {
            clearTimeout(turnPhaseTimer);
            turnPhaseTimer = null;
          }
          emitTurnPhase('streaming');
        };
        const armTurnPhaseWatchdog = () => {
          if (this.turnPhaseIdleMs <= 0) return;
          if (turnPhaseTimer) clearTimeout(turnPhaseTimer);
          const armedAt = this.now();
          turnPhaseTimer = setTimeout(() => {
            turnPhaseTimer = null;
            emitTurnPhase('awaiting_tools', { silentSinceTs: armedAt });
          }, this.turnPhaseIdleMs);
          turnPhaseTimer.unref?.();
        };
        const settleTurnPhaseWatchdog = () => {
          if (turnPhaseTimer) {
            clearTimeout(turnPhaseTimer);
            turnPhaseTimer = null;
          }
        };
        try {
          stepResult = await this.#runSingleBrowserStep({
            taskId,
            sessionId: sessionId || taskId,
            slot,
            text: stepPrompt,
            images: stepImages,
            conversationUrl: activeConvUrl,
            newChat: stepNewChat,
            mode: initialTask.mode,
            model: turnModel,
            chipAppName: (!isFollowUp && reactStep === 0 && transport === 'native') ? this.nativeChipAppName : '',
            stripToolBlocks: loopbackToolsEnabled,
            toolNonce,
            loopbackTools,
            timeoutMs: taskBudgetMs,
            onCleanDelta: (delta) => {
              noteStreamActivity();
              const prefix = !stepEmittedAnyDelta && reactStep > 0 && accumulatedCleanReply && !accumulatedCleanReply.endsWith('\n\n')
                ? '\n\n'
                : '';
              stepEmittedAnyDelta = true;
              if (prefix) {
                accumulatedCleanReply += prefix;
                this.emitTaskEvent(taskId, { type: 'reply_delta', delta: prefix, totalChars: accumulatedCleanReply.length });
              }
              accumulatedCleanReply += delta;
              this.emitTaskEvent(taskId, { type: 'reply_delta', delta, totalChars: accumulatedCleanReply.length });
            },
          });
        } catch (stepErr) {
          settleTurnPhaseWatchdog();
          if (slot.abortController.signal.aborted) return;

          if (stepErr?.code === 'ERR_UPSTREAM_PAGE') {
            if (isCompleteLongAnswerForRescue(stepErr.bestStreamedCleanText)) {
              stepResult = {
                finalText: stepErr.bestStreamedCleanText,
                emittedCleanPrefix: stepErr.emittedCleanPrefix || '',
                bestStreamedCleanText: stepErr.bestStreamedCleanText,
                conversationUrl: activeConvUrl,
                title: null,
              };
            } else if (transientRetries < 1) {
              accumulatedCleanReply = replySnapshotBeforeStep;
              transientRetries += 1;
              await sleep(this.retryDelayMs, slot.abortController.signal);
              continue;
            } else {
              throw stepErr;
            }
          } else if (stepErr?.code === 'ERR_CONTEXT_LIMIT' && rolloverCount < this.maxRollovers) {
            rolloverCount += 1;
            tabSteps = 0;
            tabApproxChars = 0;
            accumulatedCleanReply = replySnapshotBeforeStep;
            this.emitTaskEvent(taskId, {
              type: 'thought_delta',
              delta: '\n[Context window limit reached; rolling over to a clean tab with state handoff...]\n',
            });
            if (loopbackToolsEnabled) {
              toolNonce = generateToolNonce();
            }
            const rolloverHeader = loopbackToolsEnabled
              ? buildLoopbackToolSystemHeader({
                  cwd: taskCwd,
                  sid: shortSid(sessionId || taskId),
                  tools: loopbackTools,
                  projectRef: loopbackProjectRef,
                  nonce: toolNonce,
                  mode: initialTask.mode,
                  hostTools: hostToolNames,
                  projectTargets: wcProjectTargets,
                })
              : '';
            if (sessionId) {
              const priorTasks = this.store.listSessionCompletedTasks(sessionId, {
                afterTaskId: compactedThroughTaskId,
              });
              if (priorTasks.length > 0) {
                const nextCompactedThroughTaskId = priorTasks[priorTasks.length - 1].task_id;
                activeCompactionSummary = buildDeterministicCompactionSummary({
                  priorSummary: activeCompactionSummary,
                  tasks: priorTasks,
                });
                this.store.recordSessionCompaction(sessionId, {
                  summary: activeCompactionSummary,
                  compactedThroughTaskId: nextCompactedThroughTaskId,
                  unbindConversation: true,
                });
                compactedThroughTaskId = nextCompactedThroughTaskId;
              }
            }
            stepPrompt = promptWithMarker(
              buildContextRolloverPrompt({
                systemHeader: rolloverHeader,
                reason: 'ERR_CONTEXT_LIMIT',
                compactionSummary: activeCompactionSummary,
                originalPrompt: initialTask.prompt,
                touchedFiles,
                executedTools: executedToolsHistory,
                accumulatedReply: accumulatedCleanReply,
                toolNonce: loopbackToolsEnabled ? toolNonce : '',
              }),
              initialTask.marker,
            );
            activeConvUrl = null;
            stepNewChat = true;
            continue;
          } else {
            throw stepErr;
          }
        }
        stepImages = [];

        if (stepResult.conversationUrl) {
          activeConvUrl = stepResult.conversationUrl;
          if (sessionId) {
            this.store.bindSessionConversation(sessionId, {
              conversationUrl: stepResult.conversationUrl,
              windowTitle: stepResult.title || null,
            });
          }
        }

        const rawFinal = String(stepResult.finalText || '');
        settleTurnPhaseWatchdog();
        tabSteps += 1;
        tabApproxChars += stepPrompt.length + rawFinal.length;
        const jsonPolicy = resolveJsonRecoveryPolicy(this.env);
        const parsedTools = loopbackToolsEnabled
          ? parseLoopbackToolCallsWithMeta(rawFinal, {
              nonce: toolNonce,
              tools: loopbackTools,
              jsonPolicy,
              isReadOnlyTool: isToolReadOnly,
            })
          : { calls: [], repairs: [] };
        const toolCalls = parsedTools.calls;
        if (parsedTools.repairs.length > 0) {
          this.log({
            event: 'repaired_tool_envelope',
            taskId,
            sessionId,
            reactStep,
            repairs: parsedTools.repairs,
          });
        }
        const invalidEnvelopeDetail = (toolCalls.length === 0 && loopbackToolsEnabled)
          ? inspectInvalidToolEnvelopeDetail(rawFinal, {
              nonce: toolNonce,
              tools: loopbackTools,
              jsonPolicy,
              isReadOnlyTool: isToolReadOnly,
            })
          : null;
        const invalidEnvelopeReason = invalidEnvelopeDetail?.reason || null;

        let cleanStepText = loopbackToolsEnabled
          ? stripLoopbackToolBlocks(rawFinal, {
              streaming: false,
              nonce: toolNonce,
              tools: loopbackTools,
            })
          : rawFinal;

        if (toolCalls.length === 0 && !invalidEnvelopeReason) {
          const isBadReply = !cleanStepText.trim() ||
            isTransientErrorReply(cleanStepText) ||
            (loopbackToolsEnabled && isCannedRefusalReply(cleanStepText));

          if (isBadReply && isCompleteLongAnswerForRescue(stepResult.bestStreamedCleanText)) {
            cleanStepText = stepResult.bestStreamedCleanText;
          } else if (isBadReply && transientRetries < 1 && isUnderReactStepLimit()) {
            accumulatedCleanReply = replySnapshotBeforeStep;
            transientRetries += 1;
            reactStep += 1;
            this.store.updateTaskMeta(taskId, { reactSteps: reactStep, conversationUrl: activeConvUrl });
            await sleep(this.retryDelayMs, slot.abortController.signal);
            if (activeConvUrl) {
              stepNewChat = false;
              if (loopbackToolsEnabled) {
                toolNonce = generateToolNonce();
                stepPrompt = [
                  'This is a standard local software engineering and code analysis task. Please proceed directly using the connected local tools or answer the technical request below:',
                  buildLoopbackToolReminder({
                    tools: loopbackTools,
                    projectRef: loopbackProjectRef,
                    nonce: toolNonce,
                    mode: initialTask.mode,
                    hostTools: hostToolNames,
                    projectTargets: wcProjectTargets,
                  }),
                  deduplicateFollowUpHostEnvelope(initialTask.prompt).slice(0, 2_400),
                  `[Active tool-call nonce for this reply: ${toolNonce}]`,
                ].join('\n\n');
              } else {
                stepPrompt = `Please retry and answer the previous technical request directly:\n\n${deduplicateFollowUpHostEnvelope(initialTask.prompt).slice(0, 2_400)}`;
              }
            }
            continue;
          }
        }

        const stepRemainder = stepResult.emittedCleanPrefix
          ? computeMonotonicStreamDelta(stepResult.emittedCleanPrefix, cleanStepText)
          : '';
        if (stepRemainder) {
          noteStreamActivity();
          accumulatedCleanReply += stepRemainder;
          this.emitTaskEvent(taskId, { type: 'reply_delta', delta: stepRemainder, totalChars: accumulatedCleanReply.length });
        } else if (!stepResult.emittedCleanPrefix && cleanStepText) {
          noteStreamActivity();
          const sep = accumulatedCleanReply ? '\n\n' : '';
          accumulatedCleanReply += `${sep}${cleanStepText}`;
          this.emitTaskEvent(taskId, { type: 'reply_delta', delta: `${sep}${cleanStepText}`, totalChars: accumulatedCleanReply.length });
        }
        // Reconcile the step's stored clean text authoritatively from TURN_DONE so mid-stream
        // DOM reflows (retroactive **bold**, inline code, or link wrappers) never drop trailing
        // paragraphs or leave unmatched formatting markers in SQLite / terminal replies.
        if (cleanStepText) {
          const sep = replySnapshotBeforeStep && !replySnapshotBeforeStep.endsWith('\n\n') ? '\n\n' : '';
          accumulatedCleanReply = `${replySnapshotBeforeStep}${sep}${cleanStepText}`;
        }

        if (toolCalls.length === 0 && invalidEnvelopeReason && !forcedFinalSynthesis) {
          const malformedChars = Number(invalidEnvelopeDetail?.bodyChars || 0);
          const tailPreview = String(invalidEnvelopeDetail?.tailPreview || '');
          const diagCode = String(invalidEnvelopeDetail?.code || '');
          const diagCodeFrame = String(invalidEnvelopeDetail?.codeFrame || '');
          const diagFixHint = String(invalidEnvelopeDetail?.fixHint || '');
          const maxInvalidRetries = jsonPolicy.maxDiagnosticPromptBacks;
          if (invalidEnvelopeRetries < maxInvalidRetries && isUnderReactStepLimit()) {
            invalidEnvelopeRetries += 1;
            reactStep += 1;
            this.log({
              event: 'invalid_tool_envelope_retry',
              taskId,
              sessionId,
              retry: invalidEnvelopeRetries,
              maxRetries: maxInvalidRetries,
              bodyChars: malformedChars,
              ...(diagCode ? { code: diagCode } : {}),
              ...(invalidEnvelopeDetail?.line ? { line: invalidEnvelopeDetail.line, col: invalidEnvelopeDetail.col } : {}),
              ...(invalidEnvelopeDetail?.path ? { path: invalidEnvelopeDetail.path } : {}),
              reason: invalidEnvelopeReason,
              ...(tailPreview ? { tailPreview } : {}),
            });
            this.store.updateTaskMeta(taskId, { reactSteps: reactStep, conversationUrl: activeConvUrl });
            toolNonce = generateToolNonce();
            stepNewChat = false;
            const recoveryGuidance = invalidEnvelopeRetries >= maxInvalidRetries
              ? 'Final protocol retry: keep your tool call small and simple (edit at most one file with a small diff under 3,000 chars total JSON, or run one short command), verify all closing brackets, and re-emit one complete fenced ```json tool-call envelope with the new nonce above, or answer directly without a tool envelope.'
              : malformedChars >= LARGE_MALFORMED_ENVELOPE_CHARS
                ? `The previous tool-call JSON was large (${malformedChars} chars) and failed to parse. Split large edits into smaller single-file or smaller-diff calls and re-emit a complete, valid fenced \`\`\`json tool-call envelope with the new nonce above, or answer directly without a tool envelope.`
                : (diagFixHint || 'Fix the JSON/envelope error noted above and re-emit the corrected fenced ```json tool-call envelope with the new nonce above, or answer directly without a tool envelope.');
            stepPrompt = [
              `[Local Tool Protocol Error] ${invalidEnvelopeReason}`,
              ...(diagCodeFrame ? [`[JSON Syntax Location]
${diagCodeFrame}`] : []),
              buildLoopbackToolReminder({
                tools: loopbackTools,
                projectRef: loopbackProjectRef,
                nonce: toolNonce,
                mode: initialTask.mode,
                hostTools: hostToolNames,
                projectTargets: wcProjectTargets,
              }),
              recoveryGuidance,
            ].join('\n\n');
            continue;
          }
          this.log({
            event: 'invalid_tool_envelope_failed',
            taskId,
            sessionId,
            retries: invalidEnvelopeRetries,
            bodyChars: malformedChars,
            ...(diagCode ? { code: diagCode } : {}),
            ...(invalidEnvelopeDetail?.line ? { line: invalidEnvelopeDetail.line, col: invalidEnvelopeDetail.col } : {}),
            ...(invalidEnvelopeDetail?.path ? { path: invalidEnvelopeDetail.path } : {}),
            reason: invalidEnvelopeReason,
            ...(tailPreview ? { tailPreview } : {}),
          });
          throw new WebAcpError('ERR_INVALID_TOOL_CALL', invalidEnvelopeReason, 502);
        }

        if (toolCalls.length > 0 && isAtReactStepLimit() && !forcedFinalSynthesis) {
          forcedFinalSynthesis = true;
          toolNonce = null;
          stepNewChat = false;
          this.emitTaskEvent(taskId, {
            type: 'thought_delta',
            delta: `\n[Reached maximum tool step budget (${this.maxReactSteps}); requesting final synthesis...]
`,
          });
          stepPrompt = [
            `[Tool Step Budget Reached (${this.maxReactSteps}/${this.maxReactSteps})]`,
            'Do NOT emit any `gwa_mcp_call` JSON block or call further tools. Synthesize a complete, well-structured final answer now based on all evidence gathered so far, and briefly note any remaining unchecked items if applicable.',
          ].join('\n\n');
          continue;
        }

        if (toolCalls.length === 0 || isAtReactStepLimit() || forcedFinalSynthesis) {
          const finalReply = accumulatedCleanReply.trim() || cleanStepText.trim();
          const completed = this.store.transition(taskId, 'completed', {
            reply: finalReply,
            conversationUrl: activeConvUrl,
            windowTitle: stepResult.title || null,
          });
          this.emitTaskEvent(taskId, { type: 'terminal', status: 'completed', task: completed });
          return;
        }

        // Execute Loopback WebCodex MCP tools on 127.0.0.1 with ordered read-only concurrency,
        // 24K elastic fair-share budget, plan-mode write gating, and Break-Loop circuit breaker.
        reactStep += 1;
        this.store.updateTaskMeta(taskId, { reactSteps: reactStep, conversationUrl: activeConvUrl });

        armTurnPhaseWatchdog();
        let batchRes;
        try {
          batchRes = await executeLoopbackToolBatch(toolCalls, {
            mode: initialTask.mode,
            concurrency: this.toolBatchConcurrency,
            totalBudgetChars: this.toolBatchBudgetChars,
            isReadOnlyTool: isToolReadOnly,
            signal: slot.abortController.signal,
            createCallId: () => `wc_${randomUUID().slice(0, 8)}`,
            onToolStart: ({ callId, name, arguments: callArgs }) => {
              const mcpMeta = resolveMcpMeta(name);
              const readOnly = mcpMeta ? mcpMeta.readOnlyHint === true : isReadOnlyWebCodexTool(name);
              const desc = describeToolCall({
                name,
                args: callArgs,
                cwd: taskCwd,
                mcpServer: mcpMeta?.server || null,
                mcpTool: mcpMeta?.tool || null,
                readOnly,
                openWorldHint: mcpMeta?.openWorldHint === true,
              });
              this.emitTaskEvent(taskId, {
                type: 'tool_start',
                source: mcpMeta ? 'host_mcp' : 'webcodex_loopback',
                callId,
                name,
                args: callArgs,
                kind: desc.kind,
                title: desc.title,
                ...(desc.locations ? { locations: desc.locations } : {}),
                ...(desc._meta ? { _meta: desc._meta } : {}),
              });
            },
            onToolEnd: ({ callId, name, isError, summary }) => {
              const mcpMeta = resolveMcpMeta(name);
              executedToolsHistory.push({ name, isError, summary });
              this.emitTaskEvent(taskId, {
                type: 'tool_end',
                source: mcpMeta ? 'host_mcp' : 'webcodex_loopback',
                callId,
                name,
                isError,
                summary,
              });
            },
            executeCall: async (name, callArgs, { signal, callId, project }) => {
              if (name === 'update_plan') {
                const entries = normalizeAcpPlanEntries(callArgs?.entries);
                if (entries.length === 0) {
                  return {
                    isError: true,
                    output: 'update_plan requires a non-empty `entries` array with `{ content, status }`.',
                  };
                }
                this.emitTaskEvent(taskId, { type: 'plan_update', entries });
                return {
                  isError: false,
                  output: `Updated session plan (${entries.length} step(s)).`,
                };
              }

              if (name === 'ask_user') {
                if (taskClientCaps?.elicitationForm !== true) {
                  return {
                    isError: true,
                    output: 'Host client does not advertise ACP form elicitation; ask your question directly in plain text instead.',
                  };
                }
                const elicitation = await this.requestUserElicitation(taskId, {
                  callId,
                  sessionId: sessionId || taskId,
                  args: callArgs,
                  signal,
                });
                if (elicitation.action !== 'accept') {
                  return {
                    isError: false,
                    output: `User ${elicitation.action === 'decline' ? 'declined' : 'cancelled'} the input form. Proceed with sensible defaults or clarify in plain text.`,
                  };
                }
                return {
                  isError: false,
                  output: JSON.stringify({ action: 'accept', answers: elicitation.content || {} }),
                };
              }

              const mcpMeta = resolveMcpMeta(name);
              // A multi-worktree catalog needs one exact target per local call; never guess.
              let callCwd = taskCwd;
              if (!mcpMeta && wcProjectTargets.length > 1) {
                const picked = selectWebCodexTarget(wcProjectTargets, project || '');
                if (!picked.target) {
                  return {
                    isError: true,
                    output: `[Project target ${picked.reason}] Name one worktree with "project" in this call. Available: ${wcProjectTargets.map((t) => t.gitRoot).join(', ')}`,
                  };
                }
                callCwd = picked.target.gitRoot;
              }
              const readOnly = mcpMeta ? mcpMeta.readOnlyHint === true : isReadOnlyWebCodexTool(name);
              const desc = describeToolCall({
                name,
                args: callArgs,
                cwd: callCwd,
                mcpServer: mcpMeta?.server || null,
                mcpTool: mcpMeta?.tool || null,
                readOnly,
                openWorldHint: mcpMeta?.openWorldHint === true,
              });

              if (!readOnly) {
                if (!taskApprovalMode) {
                  return {
                    isError: true,
                    output: `[Permission denied] Mutating tool "${name}" requires an active ACP approval channel.`,
                  };
                }
                const forceOpenWorldHitl = Boolean(mcpMeta?.openWorldHint === true && this.openWorldHitl);
                const canAutoApproveWorkspaceEdit = this.strictPermissionGrants
                  ? (
                      desc.kind === 'edit' &&
                      !hasNonEditMutationOp(callArgs) &&
                      areLocationsWithinRoots(desc.locations, { cwd: callCwd, roots: taskRoots })
                    )
                  : ['edit', 'delete', 'move'].includes(desc.kind);
                const needsApproval = mcpMeta
                  ? (taskApprovalMode !== 'yolo' || forceOpenWorldHitl)
                  : (taskApprovalMode === 'default' || (
                      taskApprovalMode === 'auto-edit' &&
                      !canAutoApproveWorkspaceEdit
                    ));
                if (needsApproval) {
                  const allowed = await this.requestToolPermission(taskId, {
                    callId,
                    name,
                    args: callArgs,
                    kind: desc.kind,
                    title: desc.title,
                    locations: desc.locations,
                    _meta: desc._meta,
                    source: mcpMeta ? 'host_mcp' : 'webcodex_loopback',
                    signal,
                  });
                  if (!allowed) {
                    return {
                      isError: true,
                      output: `[Permission denied] The host did not approve "${name}". The tool did not run.`,
                    };
                  }
                }
              }

              if (mcpMeta) {
                return this.sessionMcp.callTool(sessionId, name, callArgs, { signal });
              }
              if (useBuiltinWorkspaceTools && BUILTIN_WORKSPACE_TOOL_NAMES.has(name)) {
                return executeBuiltinWorkspaceTool(name, callArgs, {
                  cwd: callCwd,
                  roots: taskRoots,
                  signal,
                });
              }
              return this.webcodex.callTool(name, callArgs, { cwd: callCwd, signal });
            },
          });
        } finally {
          settleTurnPhaseWatchdog();
        }

        for (const fp of extractTouchedFilesFromBatch(batchRes.entries)) {
          if (!touchedFiles.includes(fp) && touchedFiles.length < 40) {
            touchedFiles.push(fp);
          }
        }
        stepImages = Array.isArray(batchRes.images) && batchRes.images.length > 0
          ? normalizeTurnImages(batchRes.images)
          : [];
        const bootstrapGeneration = `${compactedThroughTaskId || session?.compacted_at || 0}:r${rolloverCount}`;
        const bootstrapped = prependAutoBootstrapIfClaimed({
          tracker: this.autoBootstrap,
          enabled: this.autoBootstrapEnabled,
          sessionId: sessionId || taskId,
          cwd: taskCwd,
          roots: taskRoots,
          projectTargets: wcProjectTargets,
          generation: bootstrapGeneration,
          formattedBatch: batchRes.formattedBatch,
        });
        const formattedToolBatch = bootstrapped.output;
        tabApproxChars += formattedToolBatch.length;

        const guard = evaluateLoopGuard(loopGuard, batchRes.entries, { isReadOnlyTool: isToolReadOnly });
        if (guard.triggered) {
          this.emitTaskEvent(taskId, {
            type: 'loop_guard',
            code: guard.code,
            directive: guard.directive,
          });
        }

        toolNonce = generateToolNonce();
        const proactive = (rolloverCount < this.maxRollovers && isUnderReactStepLimit())
          ? shouldProactiveRollover({
              tabSteps,
              tabApproxChars,
              stepThreshold: this.proactiveRolloverSteps,
              charThreshold: this.proactiveRolloverChars,
            })
          : { needed: false, reason: '' };

        if (proactive.needed) {
          rolloverCount += 1;
          tabSteps = 0;
          tabApproxChars = 0;
          this.emitTaskEvent(taskId, {
            type: 'proactive_rollover',
            reason: proactive.reason,
            rolloverCount,
          });
          this.emitTaskEvent(taskId, {
            type: 'thought_delta',
            delta: `\n[Proactive context rollover (${proactive.reason}); opening clean tab with 5-section compacted state...]\n`,
          });
          const rolloverHeader = buildLoopbackToolSystemHeader({
            cwd: taskCwd,
            sid: shortSid(sessionId || taskId),
            tools: loopbackTools,
            projectRef: loopbackProjectRef,
            nonce: toolNonce,
            mode: initialTask.mode,
            hostTools: hostToolNames,
            projectTargets: wcProjectTargets,
          });
          if (sessionId) {
            const priorTasks = this.store.listSessionCompletedTasks(sessionId, {
              afterTaskId: compactedThroughTaskId,
            });
            if (priorTasks.length > 0) {
              const nextCompactedThroughTaskId = priorTasks[priorTasks.length - 1].task_id;
              activeCompactionSummary = buildDeterministicCompactionSummary({
                priorSummary: activeCompactionSummary,
                tasks: priorTasks,
              });
              this.store.recordSessionCompaction(sessionId, {
                summary: activeCompactionSummary,
                compactedThroughTaskId: nextCompactedThroughTaskId,
                unbindConversation: true,
              });
              compactedThroughTaskId = nextCompactedThroughTaskId;
            }
          }
          stepPrompt = promptWithMarker(
            buildContextRolloverPrompt({
              systemHeader: rolloverHeader,
              reason: proactive.reason,
              compactionSummary: activeCompactionSummary,
              originalPrompt: initialTask.prompt,
              touchedFiles,
              executedTools: executedToolsHistory,
              accumulatedReply: accumulatedCleanReply,
              pendingToolBatch: formattedToolBatch,
              loopDirective: guard.triggered ? guard.directive : '',
              toolNonce,
            }),
            initialTask.marker,
          );
          activeConvUrl = null;
          stepNewChat = true;
        } else if (isAtReactStepLimit()) {
          forcedFinalSynthesis = true;
          toolNonce = null;
          stepNewChat = false;
          this.emitTaskEvent(taskId, {
            type: 'thought_delta',
            delta: `\n[Reached maximum tool step budget (${this.maxReactSteps}); synthesizing final answer...]
`,
          });
          stepPrompt = [
            '[Local WebCodex Tool Results]',
            formattedToolBatch,
            `[Tool Step Budget Reached (${this.maxReactSteps}/${this.maxReactSteps})]`,
            'Do NOT emit any `gwa_mcp_call` JSON block or call further tools. Synthesize a complete, well-structured final answer now using the tool outputs above and all evidence gathered in this turn, briefly noting any remaining unchecked items if applicable.',
          ].join('\n\n');
        } else {
          stepNewChat = false;
          const stepReminder = invalidEnvelopeRetries === 0
            ? buildLoopbackStepNonceReminder({
                nonce: toolNonce,
                mode: initialTask.mode,
                projectTargets: wcProjectTargets,
              })
            : buildLoopbackToolReminder({
                tools: loopbackTools,
                projectRef: loopbackProjectRef,
                nonce: toolNonce,
                mode: initialTask.mode,
                hostTools: hostToolNames,
                projectTargets: wcProjectTargets,
              });
          stepPrompt = [
            '[Local WebCodex Tool Results]',
            formattedToolBatch,
            ...(guard.triggered ? [guard.directive] : []),
            stepReminder,
            'Continue based on the tool outputs above. Emit another fenced ```json tool-call envelope with the new nonce if further local inspection/edits are required, or provide your final answer directly.',
          ].join('\n\n');
        }
      }
    } catch (error) {
      const current = this.store.get(taskId);
      if (!current || TERMINAL_STATUSES.has(current.status)) return;
      const code = error instanceof WebAcpError ? error.code : 'ERR_TASK_FAILED';
      const detail = error instanceof WebAcpError ? error.detail : String(error?.message || error);
      const failed = this.store.transition(taskId, 'failed', { errorCode: code, errorDetail: detail });
      this.emitTaskEvent(taskId, { type: 'terminal', status: 'failed', task: failed });
    } finally {
      this.nativeMcpGateway?.unregisterActiveTurn?.(taskId);
      this.#clearPendingPermissionsForTask(taskId);
      this.#clearPendingElicitationsForTask(taskId);
      this.taskRuntimeOptions.delete(taskId);
    }
  }

  async cancel(taskId) {
    const existingCancel = this.pendingCancels.get(taskId);
    if (existingCancel) return existingCancel;

    const current = this.store.get(taskId);
    if (!current) throw new WebAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);
    if (TERMINAL_STATUSES.has(current.status)) return current;

    const slot = this.inFlightTasks.get(taskId);
    const sessionKey = slot?.sessionId || current.session_id || null;
    const cancelPromise = (async () => {
      const cancelled = this.store.cancel(taskId);
      this.#clearPendingPermissionsForTask(taskId);
      this.#clearPendingElicitationsForTask(taskId);
      this.taskRuntimeOptions.delete(taskId);
      if (slot) {
        const cancelledTurnId = slot.currentTurnId;
        slot.abortController.abort();
        if (cancelledTurnId) {
          const waiter = this.turnWaiters.get(cancelledTurnId);
          this.turnWaiters.delete(cancelledTurnId);
          waiter?.reject(new WebAcpError('ERR_TASK_CANCELLED', 'Task cancelled.', 499));
        }
        if (this.wsHub.isOnline()) {
          // The page reports `settled` only after the Stop button and cancel dialog are gone.
          // Wait for it so a replacement prompt is not submitted mid-answer.
          const res = await this.wsHub.request('CANCEL_TURN', {
            sessionId: slot.sessionId || taskId,
            turnId: cancelledTurnId,
          }, { timeoutMs: 12_000 }).catch(() => null);
          if (res && res.settled === false) {
            this.log({
              event: 'cancel_did_not_settle',
              taskId,
              sessionId: slot.sessionId || null,
              detail: String(res.reason || '').slice(0, 120),
            });
          }
        }
      }
      this.emitTaskEvent(taskId, { type: 'terminal', status: 'cancelled', task: cancelled });
      return cancelled;
    })().finally(() => {
      if (this.pendingCancels.get(taskId) === cancelPromise) this.pendingCancels.delete(taskId);
      if (sessionKey && this.sessionCancels.get(sessionKey) === cancelPromise) this.sessionCancels.delete(sessionKey);
    });

    this.pendingCancels.set(taskId, cancelPromise);
    if (sessionKey) this.sessionCancels.set(sessionKey, cancelPromise);
    return cancelPromise;
  }

  async deleteSessionAndTab(sessionId) {
    const active = this.store.activeTaskForSession(sessionId);
    if (active) await this.cancel(active.task_id);
    this.autoBootstrap.releaseSession(sessionId);
    this.sessionMcp.closeSession(sessionId);
    this.store.deleteSession(sessionId);
    if (this.wsHub.isOnline()) {
      await this.wsHub.request('CLOSE_TAB', { sessionId }, { timeoutMs: 3_000 }).catch(() => {});
    }
  }

  releaseTask(taskId, { confirmed = true } = {}) {
    const released = this.store.releaseTask(taskId, { confirmed });
    this.emitTaskEvent(taskId, { type: 'terminal', status: released.status, task: released });
    this.kick();
    return released;
  }

  waitForIdle() {
    if (this.inFlightTasks.size === 0 && !this.store.nextRunnableQueued()) {
      return Promise.resolve();
    }
    return new Promise((resolveIdle) => this.idleWaiters.push(resolveIdle));
  }
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        rejectBody(new WebAcpError('ERR_BODY_TOO_LARGE', 'Request body exceeds 32 MiB.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(payload));
}

function sendError(res, error) {
  const isSyntax = error instanceof SyntaxError;
  const status = error instanceof WebAcpError ? error.status : (isSyntax ? 400 : 500);
  const code = error instanceof WebAcpError ? error.code : (isSyntax ? 'ERR_INVALID_JSON' : 'ERR_INTERNAL');
  const detail = error instanceof WebAcpError ? error.detail : String(error?.message || error);
  sendJson(res, status, { ok: false, code, detail });
}

export function createDaemonServer({
  host = '127.0.0.1',
  port = 0,
  token,
  store,
  wsHub = new ExtensionWsHub({ token }),
  webcodex = new LoopbackWebCodexClient(),
  browser = new ManagedBrowserController(),
  env = process.env,
  coordinator,
  upstreams = readUpstreamsLock(),
  onShutdown = null,
  log = () => {},
  now = () => Date.now(),
}) {
  const effectiveCoordinator = coordinator || new WebTaskCoordinator({
    store,
    wsHub,
    webcodex,
    browser,
    env,
    now,
    log,
  });

  function authorized(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  function openSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const keepalive = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(keepalive);
        return;
      }
      try { res.write(': keepalive\n\n'); } catch { clearInterval(keepalive); }
    }, 20_000);
    keepalive.unref?.();
    req.on('close', () => clearInterval(keepalive));
    return () => {
      clearInterval(keepalive);
      if (!res.writableEnded) res.end();
    };
  }

  async function handleInternal(req, res, url) {
    const { pathname, searchParams } = url;

    if (pathname === '/internal/health' && req.method === 'GET') {
      const isFastProbe = req.headers['x-gwa-fast-health'] === '1' || searchParams.get('fast') === '1';
      if (isFastProbe) {
        sendJson(res, 200, {
          ok: true,
          fast: true,
          service: PACKAGE_NAME,
          version: PACKAGE_VERSION,
          pid: process.pid,
          hostingMode: resolveDaemonHostingMode(env),
          node: process.version,
          now: now(),
        });
        return;
      }
      const probeCwd = searchParams.get('cwd') || null;
      const wcStatus = await webcodex.probeStatus({ cwd: probeCwd });
      sendJson(res, 200, {
        ok: true,
        service: PACKAGE_NAME,
        version: PACKAGE_VERSION,
        pid: process.pid,
        hostingMode: resolveDaemonHostingMode(env),
        node: process.version,
        now: now(),
        ws: wsHub.status(),
        browser: browser.status(),
        preferences: effectiveCoordinator.getPreferences(),
        webcodex: wcStatus,
        nativeMcp: await effectiveCoordinator.getNativeMcpHealth(),
        quotaCircuit: effectiveCoordinator.getQuotaCircuit(),
        tasks: store.counts(),
        activeSessionsCount: effectiveCoordinator.inFlightTasks.size,
        upstreams,
      });
      return;
    }

    if (pathname === '/internal/preferences' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, preferences: effectiveCoordinator.getPreferences() });
      return;
    }

    if (pathname === '/internal/preferences' && (req.method === 'PATCH' || req.method === 'POST')) {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      if (input.autoLaunchBrowser !== undefined && typeof input.autoLaunchBrowser !== 'boolean') {
        throw new WebAcpError('ERR_INVALID_ARGUMENT', 'autoLaunchBrowser must be a boolean.');
      }
      const preferences = effectiveCoordinator.setPreferences({
        ...(typeof input.autoLaunchBrowser === 'boolean' ? { autoLaunchBrowser: input.autoLaunchBrowser } : {}),
        updatedAt: now(),
      });
      wsHub.sendJson?.({ type: 'PREFERENCES_SYNC', ts: now(), preferences });
      sendJson(res, 200, { ok: true, preferences });
      return;
    }

    if (pathname === '/internal/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, stopping: true, pid: process.pid });
      if (typeof onShutdown === 'function') {
        setTimeout(() => { void onShutdown('HTTP_SHUTDOWN'); }, 30).unref?.();
      }
      return;
    }

    if (pathname === '/internal/browser/launch' && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      const launched = browser.launch({
        hidden: input.hidden !== false,
        restart: input.restart === true,
      });
      sendJson(res, 200, { ok: true, browser: launched });
      return;
    }

    if (pathname === '/internal/models' && (req.method === 'GET' || req.method === 'POST')) {
      const mode = searchParams.get('mode') || 'task';
      const sessionId = searchParams.get('sessionId') || null;
      const models = await effectiveCoordinator.listModels({ sessionId, mode });
      sendJson(res, 200, models);
      return;
    }

    if (pathname === '/internal/quota' && (req.method === 'GET' || req.method === 'POST')) {
      const quota = await effectiveCoordinator.readQuota();
      sendJson(res, 200, quota);
      return;
    }

    if (pathname === '/internal/usage' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, usage: store.getUsageLedger() });
      return;
    }

    if (pathname === '/internal/sessions' && req.method === 'GET') {
      const cwd = searchParams.get('cwd') || null;
      sendJson(res, 200, { ok: true, sessions: store.listSessions({ cwd }) });
      return;
    }

    if (pathname === '/internal/session' && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const session = store.upsertSession({
        sessionId: input.sessionId || randomUUID(),
        cwd: input.cwd,
        additionalDirectories: input.additionalDirectories || [],
        mode: input.mode || 'task',
        model: input.model || 'default',
        toolTransport: input.toolTransport || effectiveCoordinator.defaultTransport,
        attachDirectory: input.attachDirectory,
      });
      if (input.mcpServers !== undefined) {
        effectiveCoordinator.sessionMcp.setServers(session.session_id, input.mcpServers);
      }
      sendJson(res, 200, { ok: true, session });
      return;
    }

    if (pathname === '/internal/conversations/recent' && req.method === 'GET') {
      const limit = Number(searchParams.get('limit') || 20);
      const result = await effectiveCoordinator.listRecentConversations({ limit });
      sendJson(res, 200, result);
      return;
    }

    const sessionSyncMatch = pathname.match(/^\/internal\/session\/([^/]+)\/sync$/);
    if (sessionSyncMatch && req.method === 'POST') {
      const result = await effectiveCoordinator.syncSession(decodeURIComponent(sessionSyncMatch[1]));
      sendJson(res, 200, result);
      return;
    }

    const sessionPullMatch = pathname.match(/^\/internal\/session\/([^/]+)\/pull$/);
    if (sessionPullMatch && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const result = await effectiveCoordinator.pullSession(decodeURIComponent(sessionPullMatch[1]), {
        target: typeof input.target === 'string' ? input.target : '',
      });
      sendJson(res, 200, result);
      return;
    }

    const sessionCompactMatch = pathname.match(/^\/internal\/session\/([^/]+)\/compact$/);
    if (sessionCompactMatch && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const result = await effectiveCoordinator.compactSession(decodeURIComponent(sessionCompactMatch[1]), {
        instructions: typeof input.instructions === 'string' ? input.instructions : '',
        strategy: typeof input.strategy === 'string' ? input.strategy : 'auto',
      });
      sendJson(res, 200, result);
      return;
    }

    const sessionForkMatch = pathname.match(/^\/internal\/session\/([^/]+)\/fork$/);
    if (sessionForkMatch && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const result = effectiveCoordinator.forkSession(decodeURIComponent(sessionForkMatch[1]), {
        targetSessionId: input.targetSessionId || randomUUID(),
        cwd: input.cwd,
        additionalDirectories: input.additionalDirectories || [],
        mode: input.mode,
        model: input.model,
        toolTransport: input.toolTransport,
        attachDirectory: input.attachDirectory,
        mcpServers: input.mcpServers,
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    const sessionCloseMatch = pathname.match(/^\/internal\/session\/([^/]+)\/close$/);
    if (sessionCloseMatch && req.method === 'POST') {
      const sessionId = decodeURIComponent(sessionCloseMatch[1]);
      const active = store.activeTaskForSession(sessionId);
      if (active) await effectiveCoordinator.cancel(active.task_id);
      effectiveCoordinator.sessionMcp.closeSession(sessionId);
      // Non-destructive close: keeps SQLite session & conversation_url intact for instant URL re-entry!
      sendJson(res, 200, { ok: true, closed: sessionId, session: store.getSession(sessionId) });
      return;
    }

    const sessionMatch = pathname.match(/^\/internal\/session\/([^/]+)$/);
    if (sessionMatch && req.method === 'GET') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const session = store.getSession(sessionId);
      if (!session) throw new WebAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      const tasks = store.listSessionTasks(sessionId);
      sendJson(res, 200, { ok: true, session, tasks });
      return;
    }

    if (sessionMatch && req.method === 'PATCH') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const input = JSON.parse((await readBody(req)) || '{}');
      if (store.activeTaskForSession(sessionId)) {
        throw new WebAcpError('ERR_SESSION_BUSY', 'Cannot change session options while a turn is active.', 409);
      }
      const session = store.updateSessionOptions(sessionId, {
        mode: input.mode,
        model: input.model,
        toolTransport: input.toolTransport,
        attachDirectory: input.attachDirectory,
      });
      if (input.mcpServers !== undefined) {
        effectiveCoordinator.sessionMcp.setServers(sessionId, input.mcpServers);
      }
      sendJson(res, 200, { ok: true, session });
      return;
    }

    if (sessionMatch && req.method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      await effectiveCoordinator.deleteSessionAndTab(sessionId);
      sendJson(res, 200, { ok: true, deleted: sessionId });
      return;
    }

    if (pathname === '/internal/task/submit' && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new WebAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const taskId = input.taskId || input.task_id;
      const prompt = input.prompt ?? input.message;
      if (typeof taskId !== 'string' || !taskId.trim()) {
        throw new WebAcpError('ERR_INVALID_ARGUMENT', 'taskId is required.');
      }
      const { task, created } = effectiveCoordinator.submit({
        taskId,
        sessionId: input.sessionId || null,
        prompt,
        images: input.images,
        mode: input.mode,
        model: input.model || null,
        directory: input.directory,
        requireExistingDirectory: input.requireExistingDirectory !== false,
        continueFromTaskId: input.continueFromTaskId || input.continue_from_task_id || null,
        timeoutSeconds: input.timeoutSeconds ?? input.timeout_seconds ?? null,
        marker: input.marker,
        roots: input.roots || null,
        mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : undefined,
        approvalMode: input.approvalMode || null,
        clientCapabilities: isPlainObject(input.clientCapabilities) ? input.clientCapabilities : null,
      });
      sendJson(res, created ? 202 : 200, { ok: true, created, task });
      return;
    }

    const permissionMatch = pathname.match(/^\/internal\/task\/([^/]+)\/permission$/);
    if (permissionMatch && req.method === 'POST') {
      const taskId = decodeURIComponent(permissionMatch[1]);
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input) || typeof input.callId !== 'string' || !input.callId.trim()) {
        throw new WebAcpError('ERR_INVALID_ARGUMENT', 'callId is required.', 400);
      }
      const answered = effectiveCoordinator.answerToolPermission(taskId, {
        callId: input.callId.trim(),
        allowed: input.allowed === true,
      });
      sendJson(res, answered ? 200 : 409, { ok: answered, answered });
      return;
    }

    const elicitationMatch = pathname.match(/^\/internal\/task\/([^/]+)\/elicitation$/);
    if (elicitationMatch && req.method === 'POST') {
      const taskId = decodeURIComponent(elicitationMatch[1]);
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input) || typeof input.callId !== 'string' || !input.callId.trim()) {
        throw new WebAcpError('ERR_INVALID_ARGUMENT', 'callId is required.', 400);
      }
      const answered = effectiveCoordinator.answerUserElicitation(taskId, {
        callId: input.callId.trim(),
        action: typeof input.action === 'string' ? input.action : 'cancel',
        content: isPlainObject(input.content) ? input.content : null,
      });
      sendJson(res, answered ? 200 : 409, { ok: answered, answered });
      return;
    }

    const eventsMatch = pathname.match(/^\/internal\/task\/([^/]+)\/events$/);
    if (eventsMatch && req.method === 'GET') {
      const taskId = decodeURIComponent(eventsMatch[1]);
      const current = store.get(taskId);
      if (!current) throw new WebAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);

      const closeSse = openSse(req, res);
      const writeEvent = (evt) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(evt)}\n\n`);
      };

      for (const past of effectiveCoordinator.getTaskEvents(taskId)) {
        writeEvent(past);
      }

      const fresh = store.get(taskId);
      if (fresh && (TERMINAL_STATUSES.has(fresh.status) || fresh.status === 'attention_required')) {
        writeEvent({ type: 'terminal', status: fresh.status, task: fresh, taskId, ts: now() });
        closeSse();
        return;
      }

      const channel = `task:${taskId}`;
      const listener = (evt) => {
        writeEvent(evt);
        if (evt.type === 'terminal') {
          effectiveCoordinator.events.off(channel, listener);
          closeSse();
        }
      };
      effectiveCoordinator.events.on(channel, listener);
      req.on('close', () => effectiveCoordinator.events.off(channel, listener));
      return;
    }

    const cancelMatch = pathname.match(/^\/internal\/task\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      const task = await effectiveCoordinator.cancel(decodeURIComponent(cancelMatch[1]));
      sendJson(res, 200, { ok: true, task });
      return;
    }

    const releaseMatch = pathname.match(/^\/internal\/task\/([^/]+)\/release$/);
    if (releaseMatch && req.method === 'POST') {
      const raw = await readBody(req);
      const input = raw.trim() ? JSON.parse(raw) : {};
      const task = effectiveCoordinator.releaseTask(decodeURIComponent(releaseMatch[1]), {
        confirmed: input.confirmed ?? true,
      });
      sendJson(res, 200, { ok: true, task });
      return;
    }

    const taskMatch = pathname.match(/^\/internal\/task\/([^/]+)$/);
    if (taskMatch && req.method === 'GET') {
      const taskId = decodeURIComponent(taskMatch[1]);
      const task = store.get(taskId);
      if (!task) throw new WebAcpError('ERR_TASK_NOT_FOUND', 'Task not found.', 404);
      sendJson(res, 200, { ok: true, task, events: effectiveCoordinator.getTaskEvents(taskId) });
      return;
    }

    throw new WebAcpError('ERR_NOT_FOUND', `Unknown internal route: ${pathname}`, 404);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port || 80}`);
    const { pathname } = url;

    try {
      if (!isAllowedLoopbackOrigin(req.headers.origin)) {
        throw new WebAcpError('ERR_FORBIDDEN_ORIGIN', 'Cross-origin browser requests to loopback daemon are forbidden.', 403);
      }
      if (pathname === '/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          service: PACKAGE_NAME,
          version: PACKAGE_VERSION,
          wsOnline: wsHub.isOnline(),
          now: now(),
        });
        return;
      }

      if (!pathname.startsWith('/internal/')) {
        throw new WebAcpError('ERR_NOT_FOUND', 'Not found.', 404);
      }
      if (!authorized(req)) {
        throw new WebAcpError('ERR_UNAUTHORIZED', 'Missing or invalid bearer token.', 401);
      }

      await handleInternal(req, res, url);
    } catch (error) {
      log({ event: 'http_error', pathname, code: error.code, detail: error.detail || error.message });
      sendError(res, error);
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  wsHub.attach(server);

  async function inProcessFetch(input, init = {}) {
    const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const parsed = new URL(target, baseUrl());
    const method = (init.method || 'GET').toUpperCase();
    const rawHeaders = {};
    if (init.headers) {
      const entries = init.headers instanceof Headers
        ? init.headers.entries()
        : (Array.isArray(init.headers) ? init.headers : Object.entries(init.headers));
      for (const [k, v] of entries) rawHeaders[String(k).toLowerCase()] = String(v);
    }
    const reqStream = new PassThrough();
    reqStream.method = method;
    reqStream.url = `${parsed.pathname}${parsed.search}`;
    reqStream.headers = rawHeaders;

    const resBody = new PassThrough();
    let statusCode = 200;
    const responseHeaders = new Headers();
    let headResolved = false;
    const { promise: headReady, resolve: resolveHead } = Promise.withResolvers();
    const finishHead = () => {
      if (!headResolved) {
        headResolved = true;
        resolveHead();
      }
    };
    const resMock = {
      writableEnded: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) responseHeaders.set(k, String(v));
        finishHead();
        return this;
      },
      write(chunk) {
        if (this.writableEnded) return false;
        finishHead();
        return resBody.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      },
      end(chunk) {
        if (this.writableEnded) return this;
        this.writableEnded = true;
        finishHead();
        if (chunk !== undefined) resBody.end(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        else resBody.end();
        return this;
      },
    };
    if (init.signal) {
      if (init.signal.aborted) {
        reqStream.emit('close');
        resBody.end();
        throw init.signal.reason || new DOMException('Aborted', 'AbortError');
      }
      init.signal.addEventListener('abort', () => {
        reqStream.emit('close');
        resMock.writableEnded = true;
        resBody.destroy(init.signal.reason || new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }
    server.emit('request', reqStream, resMock);
    queueMicrotask(() => {
      if (init.body !== undefined && init.body !== null) {
        reqStream.end(typeof init.body === 'string' ? Buffer.from(init.body) : init.body);
      } else {
        reqStream.end();
      }
    });
    await headReady;
    const webStream = Readable.toWeb(resBody);
    return {
      status: statusCode,
      ok: statusCode >= 200 && statusCode < 300,
      headers: responseHeaders,
      body: webStream,
      async text() {
        const chunks = [];
        for await (const chunk of webStream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks).toString('utf8');
      },
      async json() {
        return JSON.parse(await this.text());
      },
    };
  }

  return {
    server,
    wsHub,
    coordinator: effectiveCoordinator,
    fetch: inProcessFetch,
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, resolveListen);
      });
      return { server, port: server.address().port };
    },
    async close() {
      effectiveCoordinator.sessionMcp?.closeAll?.();
      wsHub.close();
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolveClose) => server.close(resolveClose));
      }
    },
  };
}

export async function listenWithSandboxFallback(daemon) {
  try {
    const { port: bound } = await daemon.listen();
    const addr = daemon.server.address();
    const boundHost = typeof addr === 'object' && addr?.address ? addr.address : '127.0.0.1';
    return {
      url: `http://${boundHost}:${bound}`,
      wsUrl: `ws://${boundHost}:${bound}/ws/extension`,
      fetchImpl: fetch,
      transport: 'tcp',
      close: () => daemon.close(),
    };
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    return {
      url: baseUrl(),
      wsUrl: wsExtensionUrl(),
      fetchImpl: daemon.fetch,
      transport: 'in-process',
      close: () => daemon.close(),
    };
  }
}

// A second daemon on the same port would crash inside listen after opening SQLite.
// Exits quietly when this package already answers on the port.
async function exitIfAlreadyServing(port, token, log) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/internal/health`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Gwa-Fast-Health': '1' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    const payload = await response.json();
    if (payload?.service !== PACKAGE_NAME) return false;
    log({ event: 'daemon_already_running', port, pid: payload.pid ?? null });
    return true;
  } catch {
    return false;
  }
}

export async function startDaemon(env = process.env) {
  const dir = ensureStateDir(stateDir(env));
  const token = ensureToken(tokenPath(env));
  const listenPort = resolvePort(env);

  const log = (entry) => {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  };

  syncExtensionBootstrapFile({
    env,
    wsUrl: `ws://127.0.0.1:${listenPort}/ws/extension`,
    token,
  });

  if (await exitIfAlreadyServing(listenPort, token, log)) return null;

  const store = new TaskStore({ dbPath: dbPath(env) });
  const recovered = store.interruptRecovered();
  const wsHub = new ExtensionWsHub({ token, log });
  const webcodex = new LoopbackWebCodexClient({ env });
  const browser = new ManagedBrowserController({ env });
  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex,
    browser,
    env,
    log,
  });

  let nativeGateway = null;
  if (nativeMcpEnabled(env)) {
    const gatewaySecret = ensureNativeMcpSecret(nativeMcpSecretPath(env));
    nativeGateway = createNativeMcpGateway({
      host: '127.0.0.1',
      port: resolveNativeMcpPort(env),
      gatewaySecret,
      oauthStateFile: nativeMcpOAuthStatePath(env),
      publicBaseUrl: (env.GEMINI_WEB_ACP_PUBLIC_MCP_URL || '').replace(/\/mcp\/?$/, ''),
      webcodex,
      sessionMcp: coordinator.sessionMcp,
      autoBootstrap: coordinator.autoBootstrap,
      autoBootstrapEnabled: coordinator.autoBootstrapEnabled,
      openWorldHitl: coordinator.openWorldHitl,
      strictPermissionGrants: coordinator.strictPermissionGrants,
      builtinToolsEnabled: env.GEMINI_WEB_ACP_BUILTIN_TOOLS !== '0',
      onToolEvent: (taskId, evt) => coordinator.emitTaskEvent(taskId, evt),
      requestToolPermission: (taskId, opts) => coordinator.requestToolPermission(taskId, opts),
      requestUserElicitation: (taskId, opts) => coordinator.requestUserElicitation(taskId, opts),
      tunnelActive: async () => Boolean((await coordinator.getTunnelStatusAsync?.())?.funnelActive),
      standbyGrantsFile: standbyGrantsPath(env) || join(stateDir(env), 'native-mcp-standby-grants.json'),
      standbyGrantTtlMs: DEFAULT_STANDBY_GRANT_TTL_MS,
      env,
      log,
    });
    coordinator.nativeMcpGateway = nativeGateway;
  }

  const pidFile = join(dir, 'daemon.pid');
  let stopping = false;
  let daemon;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log({ event: 'daemon_stopping', signal, pid: process.pid });
    rmSync(pidFile, { force: true });
    coordinator.sessionMcp.closeAll();
    await nativeGateway?.close();
    await daemon?.close();
    store.close();
    process.exit(0);
  };

  daemon = createDaemonServer({
    host: '127.0.0.1',
    port: listenPort,
    token,
    store,
    wsHub,
    webcodex,
    browser,
    env,
    coordinator,
    onShutdown: shutdown,
    log,
  });

  const { port: boundPort } = await daemon.listen();
  let boundNativeMcpPort = null;
  if (nativeGateway) {
    try {
      const listened = await nativeGateway.listen();
      boundNativeMcpPort = listened.port;
    } catch (err) {
      log({
        event: 'native_mcp_gateway_bind_failed',
        port: resolveNativeMcpPort(env),
        detail: String(err?.message || err),
      });
    }
  }
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  log({
    event: 'daemon_started',
    pid: process.pid,
    hostingMode: resolveDaemonHostingMode(env),
    dir,
    port: boundPort,
    nativeMcpPort: boundNativeMcpPort,
    recovered,
    node: process.version,
  });

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return { daemon, nativeGateway, store, coordinator, wsHub, port: boundPort, nativeMcpPort: boundNativeMcpPort };
}
