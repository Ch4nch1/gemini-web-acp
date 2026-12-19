import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import readline from 'node:readline';
import { parseAcpElicitationResponse } from './builtin-tools.mjs';
import {
  VALID_APPROVAL_MODES,
  VALID_MODES,
  computeSessionPermissionGrantKey,
  isAgenticMode,
} from './harness.mjs';
import { mergeModelCatalog } from './model-catalog.mjs';
import {
  DEFAULT_STANDBY_GRANT_TTL_MS,
  loadStandbyGrants,
  saveStandbyGrants,
  standbyGrantsPath,
} from './standby-grants.mjs';
import {
  PACKAGE_NAME,
  PACKAGE_VERSION,
  baseUrl,
  computeMonotonicStreamDelta,
  defaultToolTransport,
  ensureStateDir,
  ensureToken,
  isPlainObject,
  normalizeConversationTitle,
  port,
  repoRoot,
  sleep,
  stateDir,
  strictPermissionGrants,
  syncExtensionBootstrapFile,
  tokenPath,
} from './constants.mjs';

export const SUPPORTED_MODELS = Object.freeze([
  { value: 'default', name: 'Current Gemini Web Model', description: 'Keep the model currently active in the session tab.' },
  { value: 'Carbon', name: 'Gemini 4 Carbon', description: 'Coding and complex reasoning.' },
  { value: 'Neon', name: 'Gemini 4 Neon', description: 'Deeper multi-step analysis.' },
  { value: 'Helium', name: 'Gemini 4 Helium', description: 'Fast everyday tasks.' },
  { value: 'Hydrogen', name: 'Gemini 4 Hydrogen (legacy)', description: 'Fast everyday tasks. Retired by Gemini Web; requests fall back to Helium.' },
  { value: 'Pro', name: 'Gemini Pro', description: 'Pro reasoning tier.' },
]);

export const SUPPORTED_MODES = Object.freeze([
  { value: 'task', name: 'Task (Gemini Web + Loopback WebCodex MCP)', description: 'Gemini Web Task Mode with 127.0.0.1 WebCodex MCP read/write tools.' },
  { value: 'plan', name: 'Plan (Read-Only Inspection)', description: 'Read-only planning mode: allows WebCodex file/search inspection while blocking file edits and shell execution.' },
  { value: 'chat', name: 'Chat (Cloud Only)', description: 'Standard Gemini Web Chat Mode without local tool execution.' },
]);

export const AVAILABLE_SLASH_COMMANDS = Object.freeze([
  {
    name: 'compact',
    description: 'Compact multi-turn session history into a 5-section summary and rotate to a clean Gemini Web tab',
    input: { hint: '[optional focus instructions]' },
  },
  {
    name: 'pull',
    description: 'List or import an existing Gemini Web conversation into this session to inspect and continue',
    input: { hint: '[list | current | <conversation-url-or-id> | <title>]' },
  },
  {
    name: 'sync',
    description: 'Read back manual turns typed directly in the Gemini Web tab since the last ACP turn',
  },
  {
    name: 'quota',
    description: 'Read signed-in Gemini Web 5-hour and weekly usage quota',
  },
  {
    name: 'models',
    description: 'Probe live unlocked Gemini Web models and refresh session model options',
  },
  {
    name: 'health',
    description: 'Check daemon, extension WebSocket, managed browser profile, and 127.0.0.1 WebCodex MCP status',
  },
  {
    name: 'transport',
    description: 'Switch session tool transport between auto (Tailscale/HTTPS native -> loopback fallback), loopback (127.0.0.1 WebCodex), native (@CustomApp), or none',
    input: { hint: 'auto | loopback | native | none' },
  },
]);

export function buildConfigOptions({ model = 'default', mode = 'task', availableModels = SUPPORTED_MODELS } = {}) {
  const models = Array.isArray(availableModels) && availableModels.length > 0 ? availableModels : SUPPORTED_MODELS;
  const currentModel = models.some((m) => m.value === model) ? model : 'default';
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: models.map(({ value, name, description }) => ({
        value,
        name,
        ...(description ? { description } : {}),
      })),
    },
    {
      id: 'mode',
      name: 'Interaction mode',
      category: 'mode',
      type: 'select',
      currentValue: VALID_MODES.has(mode) ? mode : 'task',
      options: SUPPORTED_MODES.map(({ value, name, description }) => ({ value, name, description })),
    },
  ];
}

export function buildModeState(mode = 'task') {
  return {
    currentModeId: VALID_MODES.has(mode) ? mode : 'task',
    availableModes: SUPPORTED_MODES.map(({ value, name, description }) => ({
      id: value,
      name,
      description,
    })),
  };
}

class AcpRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function isLocalDaemonUrl(targetUrl) {
  try {
    const { hostname } = new URL(targetUrl);
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
}

function defaultSpawnDaemon() {
  const dir = ensureStateDir();
  const tok = ensureToken();
  const portNumber = port();
  syncExtensionBootstrapFile({ wsUrl: `ws://127.0.0.1:${portNumber}/ws/extension`, token: tok });
  const logFd = openSync(join(dir, 'daemon.log'), 'a');
  const cliEntry = join(repoRoot(), 'src', 'cli.mjs');
  const child = spawn(process.execPath, ['--no-warnings', cliEntry, 'daemon'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, GEMINI_WEB_ACP_HOSTING_MODE: 'acp-autospawn' },
  });
  child.unref?.();
  return child;
}

export function createDaemonBackend({
  url = baseUrl(),
  token = existsSync(tokenPath()) ? readFileSync(tokenPath(), 'utf8').trim() : ensureToken(),
  fetchImpl = fetch,
  autoStart = fetchImpl === fetch,
  spawnDaemon = defaultSpawnDaemon,
  autoStartTimeoutMs = 8_000,
  autoStartPollMs = 120,
} = {}) {
  let startingPromise = null;

  async function ensureLocalDaemonReady(signal) {
    if (startingPromise) return startingPromise;
    startingPromise = (async () => {
      spawnDaemon();
      const deadline = Date.now() + autoStartTimeoutMs;
      while (Date.now() < deadline && !signal?.aborted) {
        try {
          const probe = await fetchImpl(`${url}/internal/health`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal,
          });
          if (probe.ok) {
            const payload = JSON.parse((await probe.text()) || '{}');
            if (payload?.service === PACKAGE_NAME) return true;
          }
        } catch {}
        await sleep(Math.min(autoStartPollMs, Math.max(10, deadline - Date.now())), signal);
      }
      return false;
    })().finally(() => {
      startingPromise = null;
    });
    return startingPromise;
  }

  function doFetch(method, path, body, signal) {
    return fetchImpl(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  }

  async function request(method, path, body, signal) {
    let response;
    try {
      response = await doFetch(method, path, body, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (autoStart && isLocalDaemonUrl(url)) {
        const started = await ensureLocalDaemonReady(signal).catch(() => false);
        if (signal?.aborted) throw error;
        if (started) {
          try {
            response = await doFetch(method, path, body, signal);
          } catch (retryError) {
            if (signal?.aborted) throw retryError;
            throw new AcpRpcError(
              -32603,
              `Cannot reach ${PACKAGE_NAME} daemon at ${url}. Run "gemini-web-acp daemon". (${retryError.message})`,
            );
          }
        }
      }
      if (!response) {
        throw new AcpRpcError(
          -32603,
          `Cannot reach ${PACKAGE_NAME} daemon at ${url}. Run "gemini-web-acp daemon". (${error.message})`,
        );
      }
    }
    const raw = await response.text();
    const parsed = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      throw new AcpRpcError(
        -32603,
        parsed?.detail || `Daemon HTTP ${response.status}`,
        parsed?.code ? { code: parsed.code, status: response.status } : { status: response.status },
      );
    }
    return parsed;
  }

  async function* streamTaskEvents(taskId, signal) {
    const streamUrl = `${url}/internal/task/${encodeURIComponent(taskId)}/events`;
    const streamInit = {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
      signal,
    };
    let response;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetchImpl(streamUrl, streamInit);
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        const causeCode = error?.cause?.code || error?.code || '';
        const causeDetail = error?.cause?.message || error?.message || String(error);
        throw new AcpRpcError(
          -32603,
          `Failed to open event stream for task ${taskId}: ${causeDetail}${causeCode ? ` (${causeCode})` : ''}`,
        );
      }
    }
    if (!response.ok || !response.body) {
      throw new AcpRpcError(-32603, `Failed to open event stream for task ${taskId} (HTTP ${response.status})`);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const jsonText = line.slice(5).trim();
          if (!jsonText) continue;
          yield JSON.parse(jsonText);
        }
      }
    }
  }

  return {
    getHealth: (signal) => request('GET', '/internal/health', undefined, signal),
    listModels: (mode = 'task', sessionIdOrSignal = undefined, maybeSignal = undefined) => {
      const hasSid = typeof sessionIdOrSignal === 'string' && sessionIdOrSignal.trim();
      const signal = hasSid ? maybeSignal : sessionIdOrSignal;
      const sidQs = hasSid ? `&sessionId=${encodeURIComponent(sessionIdOrSignal)}` : '';
      return request('GET', `/internal/models?mode=${encodeURIComponent(mode)}${sidQs}`, undefined, signal);
    },
    getQuota: (signal) => request('GET', '/internal/quota', undefined, signal),
    listSessions: ({ cwd = null } = {}, signal) => {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
      return request('GET', `/internal/sessions${qs}`, undefined, signal);
    },
    getSession: (sessionId, signal) => request('GET', `/internal/session/${encodeURIComponent(sessionId)}`, undefined, signal),
    listRecentConversations: (signal) => request('GET', '/internal/conversations/recent', undefined, signal),
    pullSession: (sessionId, payload = {}, signal) =>
      request('POST', `/internal/session/${encodeURIComponent(sessionId)}/pull`, payload, signal),
    syncSession: (sessionId, signal) => request('POST', `/internal/session/${encodeURIComponent(sessionId)}/sync`, {}, signal),
    compactSession: (sessionId, payload = {}, signal) =>
      request('POST', `/internal/session/${encodeURIComponent(sessionId)}/compact`, payload, signal),
    forkSession: (sessionId, payload = {}, signal) =>
      request('POST', `/internal/session/${encodeURIComponent(sessionId)}/fork`, payload, signal),
    createSession: (payload) => request('POST', '/internal/session', payload),
    updateSession: (sessionId, payload) => request('PATCH', `/internal/session/${encodeURIComponent(sessionId)}`, payload),
    closeSession: (sessionId) => request('POST', `/internal/session/${encodeURIComponent(sessionId)}/close`),
    deleteSession: (sessionId) => request('DELETE', `/internal/session/${encodeURIComponent(sessionId)}`),
    submitTask: (payload, signal) => request('POST', '/internal/task/submit', payload, signal),
    cancelTask: (taskId) => request('POST', `/internal/task/${encodeURIComponent(taskId)}/cancel`),
    answerToolPermission: (taskId, payload) =>
      request('POST', `/internal/task/${encodeURIComponent(taskId)}/permission`, payload),
    answerUserElicitation: (taskId, payload) =>
      request('POST', `/internal/task/${encodeURIComponent(taskId)}/elicitation`, payload),
    streamTaskEvents,
    // Real daemon backend: opt in to the session/new live model probe.
    probeModelsOnNewSession: true,
  };
}

export const SUPPORTED_PROMPT_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
export const MAX_PROMPT_IMAGES = 4;
export const MAX_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024;

function normalizePromptImageBlock({ rawBase64, rawMimeType, rawUri, index }) {
  const mimeType = typeof rawMimeType === 'string' ? rawMimeType.trim().toLowerCase() : '';
  if (!SUPPORTED_PROMPT_IMAGE_MIMES.has(mimeType)) {
    throw new AcpRpcError(-32602, `Unsupported image MIME type: ${String(rawMimeType || 'missing')}`);
  }
  if (typeof rawBase64 !== 'string') {
    throw new AcpRpcError(-32602, 'Image block requires a base64 string payload.');
  }
  const stripped = rawBase64
    .replace(/^data:[^;,]+;base64,/i, '')
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!stripped || stripped.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new AcpRpcError(-32602, 'Invalid base64 image data.');
  }
  const padded = stripped.padEnd(stripped.length + ((4 - (stripped.length % 4)) % 4), '=');
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.length === 0) {
    throw new AcpRpcError(-32602, 'Image payload must not be empty.');
  }
  if (decoded.length > MAX_PROMPT_IMAGE_BYTES) {
    throw new AcpRpcError(-32602, `Image exceeds 10 MiB limit (${decoded.length} bytes).`);
  }
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1];
  let filename = `prompt-image-${index + 1}.${ext}`;
  if (typeof rawUri === 'string' && rawUri.trim()) {
    const tail = rawUri.trim().split(/[/?#]/).filter(Boolean).pop() || '';
    if (/^[A-Za-z0-9._-]{1,72}\.(?:png|jpe?g|webp|gif)$/i.test(tail)) {
      filename = tail;
    }
  }
  return {
    mimeType,
    dataBase64: decoded.toString('base64'),
    filename,
  };
}

export function extractPromptPayload(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new AcpRpcError(-32602, 'Expected a non-empty prompt block array.');
  }
  const parts = [];
  const images = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) throw new AcpRpcError(-32602, 'Invalid prompt block.');
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      if (images.length >= MAX_PROMPT_IMAGES) {
        throw new AcpRpcError(-32602, `At most ${MAX_PROMPT_IMAGES} images are supported per prompt.`);
      }
      images.push(normalizePromptImageBlock({
        rawBase64: block.data,
        rawMimeType: block.mimeType,
        rawUri: block.uri,
        index: images.length,
      }));
    } else if (block.type === 'resource' && isPlainObject(block.resource)) {
      if (typeof block.resource.text === 'string') {
        const uri = typeof block.resource.uri === 'string' ? `${block.resource.uri}\n` : '';
        parts.push(`${uri}${block.resource.text}`);
      } else if (typeof block.resource.blob === 'string') {
        if (images.length >= MAX_PROMPT_IMAGES) {
          throw new AcpRpcError(-32602, `At most ${MAX_PROMPT_IMAGES} images are supported per prompt.`);
        }
        images.push(normalizePromptImageBlock({
          rawBase64: block.resource.blob,
          rawMimeType: block.resource.mimeType,
          rawUri: block.resource.uri,
          index: images.length,
        }));
      } else {
        throw new AcpRpcError(-32602, 'Unsupported resource prompt block.');
      }
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(block.uri);
    } else {
      throw new AcpRpcError(-32602, `Unsupported prompt block type: ${String(block.type)}`);
    }
  }
  const joined = parts.join('\n\n').trim();
  if (!joined && images.length === 0) {
    throw new AcpRpcError(-32602, 'Prompt text must not be blank.');
  }
  return {
    text: joined || 'Analyze the attached image(s).',
    hasUserText: Boolean(joined),
    images,
  };
}

export function extractPromptText(blocks) {
  return extractPromptPayload(blocks).text;
}

function formatQuotaReport(quota) {
  const fh = quota?.five_hour || {};
  const wk = quota?.weekly || {};
  const fmtPeriod = (label, p) => {
    if (!p || p.status !== 'ready') return `- **${label}**: unavailable (${p?.status || 'unknown'})`;
    const used = p.used_percent !== null && p.used_percent !== undefined ? ` (used ${p.used_percent}%)` : '';
    const resetText = p.reset_display || p.reset_hint || '';
    const resetSuffix = resetText ? ` · resets ${resetText.replace(/^(?:resets?\s*(?:at|on|in|:)?|重置时间\s*[:：]?|恢复时间\s*[:：]?)\s*/i, '').trim()}` : '';
    return `- **${label}**: **${p.remaining_percent}%** remaining${used}${resetSuffix}`;
  };
  return [
    '### Gemini Web Account Quota',
    fmtPeriod('5-Hour Window', fh),
    fmtPeriod('Weekly Limit', wk),
  ].join('\n');
}

function formatHealthReport(health) {
  const ws = health?.ws || {};
  const br = health?.browser || {};
  const wc = health?.webcodex || {};
  const nm = health?.nativeMcp || null;
  const qc = health?.quotaCircuit || {};
  return [
    `### ${PACKAGE_NAME} v${health?.version || PACKAGE_VERSION}`,
    `- **Daemon Hosting**: ${health?.hostingMode || 'standalone'}${health?.pid ? ` (PID ${health.pid})` : ''}`,
    `- **Extension WebSocket**: ${ws.online ? `connected (${ws.extension?.managedTabs?.length ?? 0} managed tab(s))` : 'offline (run `gemini-web-acp launch-browser`)'}`,
    `- **Managed Browser**: ${br.running ? `running (PID ${br.pid}, profile \`${br.profileDir}\`)` : 'not running'}`,
    `- **Loopback WebCodex MCP**: ${wc.connected ? `connected at \`${wc.url}\` (${wc.toolCount} tools)` : `not connected (\`${wc.url || '127.0.0.1:3006'}\`)`}`,
    ...(nm
      ? [`- **Isolated Native MCP Gateway**: ${nm.listening ? `listening on \`127.0.0.1:${nm.port}\`` : `configured on \`127.0.0.1:${nm.port}\``}${nm.tunnel?.funnelActive ? ` · HTTPS tunnel active (\`${nm.tunnel.publicMcpUrl}\`)` : ' · HTTPS tunnel offline (run `gemini-web-acp tunnel up`)'}`]
      : []),
    `- **Concurrent Active Sessions**: ${health?.activeSessionsCount ?? 0}`,
    ...(qc.active ? [`- **Quota Circuit Breaker**: active${qc.resetAt ? ` (resets ${qc.resetAt})` : ''} — ${qc.detail || 'usage limit active'}`] : []),
  ].join('\n');
}

export function formatExternalTurnsMarkdown(turns) {
  return turns.map((turn, idx) => (
    `**你（Gemini Web 手动操作 #${idx + 1}）**\n${turn.prompt}\n\n**Gemini 回复**\n${turn.reply || '*(空)*'}`
  )).join('\n\n');
}

function isRealDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath === '/') return false;
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseAdditionalDirectories(params) {
  const list = Array.isArray(params.additionalDirectories) ? params.additionalDirectories : [];
  for (const dir of list) {
    if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) {
      throw new AcpRpcError(-32602, 'additionalDirectories entries must be absolute paths.');
    }
  }
  return list.map((d) => resolve(d));
}

export const ACP_PERMISSION_OPTIONS = Object.freeze([
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow for session', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
]);

// Strict ACP v1 RequestPermissionResponse decoder (schema-v1.gen.ts & T3 Code adapter.ts):
// Real hosts respond with `{ outcome: { outcome: 'selected', optionId } | { outcome: 'cancelled' } }`.
// Flat non-spec payloads (e.g. `{ outcome: 'selected', optionId }`) are rejected to prevent fake-green mocks.
export function parseAcpPermissionDecision(result) {
  if (!isPlainObject(result) || !isPlainObject(result.outcome)) {
    return { allowed: false, scope: 'none', reason: 'malformed_outcome' };
  }
  const inner = result.outcome;
  if (inner.outcome !== 'selected' || typeof inner.optionId !== 'string') {
    return {
      allowed: false,
      scope: 'none',
      reason: inner.outcome === 'cancelled' ? 'cancelled' : 'invalid_outcome',
    };
  }
  if (inner.optionId === 'allow-once') {
    return { allowed: true, scope: 'once', reason: 'selected' };
  }
  if (inner.optionId === 'allow-always') {
    return { allowed: true, scope: 'session', reason: 'selected' };
  }
  return { allowed: false, scope: 'none', reason: 'rejected' };
}

export function createAcpHandler({
  backend,
  write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`),
  connectionSignal,
  approvalMode = 'default',
  env = process.env,
} = {}) {
  const effectiveApprovalMode = VALID_APPROVAL_MODES.has(approvalMode) ? approvalMode : 'default';
  const strictGrants = strictPermissionGrants(env);
  let initialized = false;
  let negotiatedClientCapabilities = {
    elicitationForm: false,
    sessionCompaction: false,
    planUpdates: true,
  };
  const sessions = new Map();
  const closedSessions = new Set();
  const activeTurns = new Map();
  const pendingClientRequests = new Map();
  let nextClientRequestId = 1;

  // Mirror an in-turn "Allow for session" fingerprint into the gateway standby store so
  // the same exact command can be admitted while no ACP turn is active. Best-effort and
  // TTL-bounded; the gateway still independently re-derives and re-checks every call.
  function persistStandbyGrant(grantKey, roots) {
    const file = standbyGrantsPath(env) || join(stateDir(env), 'native-mcp-standby-grants.json');
    try {
      const grants = loadStandbyGrants(file);
      const nowMs = Date.now();
      const deduped = grants.filter((g) => g.grantKey !== grantKey);
      deduped.push({
        grantKey,
        roots: [...new Set(roots.map((r) => String(r).trim()).filter(Boolean))],
        grantedAt: nowMs,
        expiresAt: nowMs + DEFAULT_STANDBY_GRANT_TTL_MS,
      });
      saveStandbyGrants(file, deduped);
    } catch {}
  }

  function requestClient(method, params, { timeoutMs = 120_000, signal } = {}) {
    const id = `agent-${nextClientRequestId++}`;
    return new Promise((resolveRequest, rejectRequest) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        pendingClientRequests.delete(id);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRequest(new AcpRpcError(-32603, `Cancelled pending ${method}.`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRequest(new AcpRpcError(-32603, `Host did not answer ${method} in time.`));
      }, timeoutMs);
      timer.unref?.();
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      pendingClientRequests.set(id, {
        resolve: (message) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (message.error) {
            rejectRequest(new AcpRpcError(-32603, message.error.message || `Host rejected ${method}.`));
          } else {
            resolveRequest(message.result ?? null);
          }
        },
      });
      write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async function requestToolPermissionFromHost(session, evt, signal) {
    const isNativeCard = evt.name === 'gemini_native_confirmation' || evt.source === 'native_card';
    const sessionRoots = [session.cwd, ...(session.additionalDirectories || [])];
    const grantKey = computeSessionPermissionGrantKey(evt, {
      cwd: session.cwd,
      roots: sessionRoots,
      strict: strictGrants,
    });
    if (grantKey && session.alwaysAllowedTools?.has(grantKey)) {
      return true;
    }
    try {
      const title = evt.title || (isNativeCard
        ? `Gemini Web native confirmation: ${String(evt.args?.labels || 'Allow')}`
        : (evt.source === 'host_mcp' ? `Host MCP tool: ${evt.name}` : `WebCodex MCP: ${evt.name}`));
      const rawInput = isNativeCard
        ? { kind: 'native_confirmation', label: evt.args?.labels, text: evt.args?.text }
        : evt.args;
      const meta = isPlainObject(evt._meta)
        ? evt._meta
        : (isNativeCard ? { kind: 'native_confirmation' } : undefined);
      const result = await requestClient('session/request_permission', {
        sessionId: session.sessionId,
        toolCall: {
          toolCallId: evt.callId,
          title,
          kind: isNativeCard ? 'other' : (evt.kind || 'other'),
          status: 'pending',
          rawInput,
          ...(Array.isArray(evt.locations) && evt.locations.length > 0 ? { locations: evt.locations } : {}),
          ...(meta ? { _meta: meta } : {}),
        },
        options: ACP_PERMISSION_OPTIONS,
      }, { signal });
      const decision = parseAcpPermissionDecision(result);
      if (grantKey && decision.allowed && decision.scope === 'session') {
        session.alwaysAllowedTools?.add(grantKey);
        // Persist the same fingerprint for gateway standby admission (turnless calls).
        // Best-effort: a broken store only downgrades to the previous behavior.
        persistStandbyGrant(grantKey, [session.cwd, ...(session.additionalDirectories || [])].filter(Boolean));
      }
      return decision.allowed;
    } catch {
      return false;
    }
  }

  async function requestElicitationFromHost(session, evt, signal) {
    if (!negotiatedClientCapabilities.elicitationForm) {
      return { action: 'cancel', content: null };
    }
    try {
      const result = await requestClient('elicitation/create', {
        sessionId: session.sessionId,
        ...(evt.callId ? { toolCallId: evt.callId } : {}),
        mode: 'form',
        message: typeof evt.message === 'string' && evt.message.trim()
          ? evt.message
          : 'Please provide additional details.',
        requestedSchema: isPlainObject(evt.requestedSchema)
          ? evt.requestedSchema
          : { type: 'object', properties: { response: { type: 'string', title: 'Response' } } },
      }, { timeoutMs: 300_000, signal });
      return parseAcpElicitationResponse(result);
    } catch {
      return { action: 'cancel', content: null };
    }
  }

  function sendNotification(sessionId, update) {
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    });
  }

  function emitExternalSyncCard(sessionId, turns, { callId, windowTitle = null, verb = '已同步 Gemini Web 手动对话' } = {}) {
    if (!Array.isArray(turns) || turns.length === 0) return;
    const markdown = formatExternalTurnsMarkdown(turns);
    const cleanTitle = normalizeConversationTitle(windowTitle);
    sendNotification(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: callId || `gemini-web-sync-${randomUUID().slice(0, 8)}`,
      title: `${verb} (${turns.length} 轮)${cleanTitle ? ` · ${cleanTitle}` : ''}`,
      kind: 'other',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: markdown } }],
      rawInput: { source: 'gemini.google.com', syncedTurns: turns.length },
      rawOutput: markdown,
    });
  }

  function hydrateSessionState({
    sessionId,
    cwd,
    additionalDirectories = [],
    persistedRow = null,
    mcpServers = undefined,
    previousState = null,
  }) {
    const normalizedCwd = resolve(cwd || persistedRow?.cwd || previousState?.cwd || process.cwd());
    const storedRoots = Array.isArray(persistedRow?.roots) ? persistedRow.roots : [];
    const mergedAdditional = [...new Set([
      ...storedRoots.filter((root) => root !== normalizedCwd),
      ...(previousState?.additionalDirectories || []),
      ...additionalDirectories,
    ])];
    const model = persistedRow?.model || previousState?.model || 'default';
    const availableModels = SUPPORTED_MODELS.some((m) => m.value === model)
      ? [...SUPPORTED_MODELS]
      : [...SUPPORTED_MODELS, { value: model, name: model, description: 'Live Gemini Web model label' }];

    const state = {
      sessionId,
      cwd: normalizedCwd,
      additionalDirectories: mergedAdditional,
      attachDirectory: persistedRow
        ? persistedRow.attach_directory
        : (normalizedCwd !== '/' ? normalizedCwd : null),
      mode: VALID_MODES.has(persistedRow?.mode) ? persistedRow.mode : (previousState?.mode || 'task'),
      model,
      toolTransport: persistedRow?.tool_transport || previousState?.toolTransport || defaultToolTransport(env),
      availableModels,
      turns: persistedRow?.turns ?? previousState?.turns ?? 0,
      persisted: Boolean(persistedRow || previousState?.persisted),
      mcpServers: Array.isArray(mcpServers) ? mcpServers : (previousState?.mcpServers || []),
      alwaysAllowedTools: previousState?.alwaysAllowedTools instanceof Set
        ? previousState.alwaysAllowedTools
        : new Set(),
    };
    closedSessions.delete(sessionId);
    sessions.set(sessionId, state);
    return state;
  }

  async function loadPersistedSession(sessionId) {
    if (typeof backend.getSession !== 'function') return null;
    try {
      return await backend.getSession(sessionId);
    } catch (error) {
      if (error?.data?.code === 'ERR_SESSION_NOT_FOUND' || error?.data?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  function announceCommandsAsync(sessionId) {
    queueMicrotask(() => {
      if (sessions.has(sessionId)) {
        sendNotification(sessionId, {
          sessionUpdate: 'available_commands_update',
          availableCommands: AVAILABLE_SLASH_COMMANDS,
        });
      }
    });
  }

  async function handleSlashCommand(session, rawText, signal) {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('/')) return null;
    const [cmd, ...rest] = trimmed.slice(1).split(/\s+/);
    const argText = rest.join(' ').trim();

    if (cmd === 'compact') {
      if (typeof backend.compactSession !== 'function') {
        return '当前后端未启用会话压缩能力。';
      }
      const compactionId = `compact-${session.sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
      const emitNativeCompaction = negotiatedClientCapabilities.sessionCompaction;
      if (emitNativeCompaction) {
        sendNotification(session.sessionId, {
          sessionUpdate: 'compaction_update',
          compactionId,
          status: 'in_progress',
        });
      }
      try {
        if (!session.persisted || session.turns === 0) {
          const emptyMsg = '当前会话尚无已完成轮次，无需压缩上下文。';
          if (emitNativeCompaction) {
            sendNotification(session.sessionId, {
              sessionUpdate: 'compaction_update',
              compactionId,
              status: 'completed',
              summary: [{ type: 'text', text: emptyMsg }],
            });
            return '';
          }
          return emptyMsg;
        }
        const compacted = await backend.compactSession(session.sessionId, {
          instructions: argText,
        }, signal);
        const summaryText = typeof compacted?.summary === 'string' && compacted.summary.trim()
          ? compacted.summary.trim()
          : '当前会话尚无新增轮次需要压缩。';
        if (emitNativeCompaction) {
          sendNotification(session.sessionId, {
            sessionUpdate: 'compaction_summary_chunk',
            compactionId,
            content: { type: 'text', text: summaryText },
          });
          sendNotification(session.sessionId, {
            sessionUpdate: 'compaction_update',
            compactionId,
            status: 'completed',
            summary: [{ type: 'text', text: summaryText }],
          });
          return '';
        }
        return [
          `### Context Compacted (${compacted?.compactedTurns ?? 0} turn(s) distilled, next prompt opens a clean tab)`,
          summaryText,
        ].join('\n\n');
      } catch (error) {
        if (emitNativeCompaction) {
          sendNotification(session.sessionId, {
            sessionUpdate: 'compaction_update',
            compactionId,
            status: 'failed',
            error: String(error?.message || error),
          });
        }
        throw error;
      }
    }

    if (cmd === 'pull') {
      if (typeof backend.pullSession !== 'function') {
        return '当前后端未启用 `/pull` 对话拉取能力。';
      }
      if (!argText || /^list$/i.test(argText)) {
        const listed = await backend.listRecentConversations?.(signal);
        const convs = Array.isArray(listed?.conversations) ? listed.conversations : [];
        if (convs.length === 0) {
          return '未在托管浏览器页签或侧边栏发现已打开的 Gemini Web 对话。也可直接执行 `/pull <对话URL或ID>` 导入。';
        }
        const lines = convs.slice(0, 15).map((c, idx) => {
          const badges = [];
          if (c.source === 'open_tab') badges.push(c.active ? '当前活动页签' : '已打开页签');
          else badges.push('侧边栏最近');
          if (c.generating) badges.push('生成中');
          return `${idx + 1}. **${c.title}** (\`${c.conversationId}\`) — *${badges.join(' · ')}*`;
        });
        return [
          '### 可拉取的 Gemini Web 对话',
          ...lines,
          '',
          '用法：`/pull current`（拉取当前活动页签）、`/pull <对话ID或URL>` 或 `/pull <标题关键词>`。',
        ].join('\n');
      }

      if (!session.persisted) {
        const firstTurnDir = isAgenticMode(session.mode) && isRealDirectory(session.attachDirectory)
          ? session.attachDirectory
          : null;
        await backend.createSession({
          sessionId: session.sessionId,
          cwd: session.cwd,
          additionalDirectories: session.additionalDirectories,
          mode: session.mode,
          model: session.model,
          toolTransport: session.toolTransport,
          attachDirectory: firstTurnDir,
          mcpServers: session.mcpServers,
        });
        session.persisted = true;
      }

      const pulled = await backend.pullSession(session.sessionId, { target: argText }, signal);
      const importedTurns = Array.isArray(pulled?.turns) ? pulled.turns : [];
      session.turns = typeof pulled?.session?.turns === 'number' ? pulled.session.turns : importedTurns.length;
      if (importedTurns.length > 0) {
        emitExternalSyncCard(session.sessionId, importedTurns, {
          callId: `slash-pull-${randomUUID().slice(0, 8)}`,
          windowTitle: pulled?.windowTitle || null,
          verb: '已拉取 Gemini Web 对话',
        });
      }
      const label = normalizeConversationTitle(pulled?.windowTitle) || pulled?.windowTitle || pulled?.conversationId || '目标对话';
      return `已将 Gemini Web 对话 **${label}** (\`${pulled?.conversationId || ''}\`) 绑定到当前会话，共导入 **${importedTurns.length}** 轮历史记录。接下来可直接在此继续提问或调用本地工具。`;
    }

    if (cmd === 'sync') {
      if (!session.persisted || session.turns === 0) {
        const persisted = await loadPersistedSession(session.sessionId);
        if (persisted?.session) {
          session.persisted = true;
          session.turns = persisted.session.turns;
        }
      }
      if (!session.persisted || session.turns === 0) {
        return '当前会话尚未在 Gemini Web 中发起过首轮对话，暂无可同步记录。';
      }
      const synced = await backend.syncSession(session.sessionId, signal);
      const deltaTurns = Array.isArray(synced?.turns) ? synced.turns : [];
      if (deltaTurns.length > 0) {
        session.turns += deltaTurns.length;
        emitExternalSyncCard(session.sessionId, deltaTurns, {
          callId: `slash-sync-${randomUUID().slice(0, 8)}`,
          windowTitle: synced?.windowTitle || null,
        });
        const inProgressSuffix = synced?.inProgress
          ? ' 另外检测到 Gemini Web 仍有 1 轮对话正在思考/生成中，待回答完成后可再次执行 `/sync` 同步。'
          : '';
        return `已从 Gemini Web 增量同步 **${deltaTurns.length}** 轮手动对话（点击上方卡片可展开查看内容）。${inProgressSuffix}`;
      }
      const cleanTitle = normalizeConversationTitle(synced?.windowTitle) || synced?.windowTitle || '当前会话';
      if (synced?.inProgress) {
        return `**${cleanTitle}** 在 Gemini Web 中仍有对话正在思考/生成中，正文尚未输出完成，请等网页回答结束后再执行 \`/sync\`。`;
      }
      return `**${cleanTitle}** 与 Gemini Web 页签已保持最新，上一条锚点后没有新的手动对话轮次。`;
    }

    if (cmd === 'quota') {
      return formatQuotaReport(await backend.getQuota?.(signal));
    }

    if (cmd === 'health' || cmd === 'status') {
      return formatHealthReport(await backend.getHealth?.(signal));
    }

    if (cmd === 'models') {
      const probeSid = session.persisted && session.turns > 0 ? session.sessionId : null;
      const live = await backend.listModels?.(session.mode, probeSid, signal);
      const discovered = Array.isArray(live?.models) ? live.models : [];
      if (discovered.length > 0) {
        const merged = mergeModelCatalog(SUPPORTED_MODELS, discovered, { currentModel: session.model });
        const nextModels = merged;
        if (
          (!session.model || session.model === 'default')
          && probeSid !== null
          && typeof live.selected === 'string'
          && live.selected
        ) {
          session.model = live.selected;
        }
        if (
          typeof session.model === 'string'
          && session.model
          && !nextModels.some((m) => m.value === session.model)
        ) {
          const prev = session.availableModels.find((m) => m.value === session.model);
          nextModels.push(prev || {
            value: session.model,
            name: session.model,
            description: 'Configured session model',
          });
        }
        session.availableModels = nextModels;
        sendNotification(session.sessionId, {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions(session),
        });
      }
      const lines = discovered.map((m) => `- **${m.label}**${m.selected ? ' *(selected)*' : ''}`);
      return [
        `### Gemini Web Unlocked Models (${session.mode} mode)`,
        ...(lines.length ? lines : ['- No models returned.']),
      ].join('\n');
    }

    if (cmd === 'transport') {
      if (!argText) {
        return `Current session tool transport: \`${session.toolTransport}\` (options: \`auto\`, \`loopback\`, \`native\`, \`none\`).`;
      }
      if (!['auto', 'loopback', 'native', 'none'].includes(argText)) {
        throw new AcpRpcError(-32602, '/transport accepts auto, loopback, native, or none.');
      }
      session.toolTransport = argText;
      if (session.persisted) {
        await backend.updateSession(session.sessionId, { toolTransport: argText });
      }
      return `Updated session tool transport to \`${argText}\`.`;
    }

    return null;
  }

  return async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      write({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const { id, method, params = {} } = message;

    if (id !== undefined && method === undefined) {
      const pending = pendingClientRequests.get(id);
      if (pending) pending.resolve(message);
      return;
    }

    if (id === undefined) {
      if (method === 'session/cancel' && typeof params?.sessionId === 'string') {
        const active = activeTurns.get(params.sessionId);
        if (active) active.controller.abort();
      }
      return;
    }

    if (typeof method !== 'string' || (id !== null && typeof id !== 'string' && typeof id !== 'number')) {
      write({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const respondResult = (result) => write({ jsonrpc: '2.0', id, result });
    const respondError = (error) => {
      const code = error instanceof AcpRpcError ? error.code : -32603;
      const msg = error?.message || 'Internal ACP error';
      const data = error instanceof AcpRpcError ? error.data : undefined;
      write({
        jsonrpc: '2.0',
        id,
        error: { code, message: msg, ...(data !== undefined ? { data } : {}) },
      });
    };

    try {
      if (!isPlainObject(params)) throw new AcpRpcError(-32602, 'Params must be a JSON object.');

      if (method === 'initialize') {
        if (!Number.isInteger(params.protocolVersion) || params.protocolVersion < 1) {
          throw new AcpRpcError(-32602, 'Expected a positive integer protocolVersion.');
        }
        const rawCaps = isPlainObject(params.clientCapabilities) ? params.clientCapabilities : {};
        negotiatedClientCapabilities = {
          elicitationForm: isPlainObject(rawCaps.elicitation) && isPlainObject(rawCaps.elicitation.form),
          sessionCompaction: isPlainObject(rawCaps.session) && isPlainObject(rawCaps.session.compaction),
          planUpdates: rawCaps.plan !== false,
        };
        initialized = true;
        return respondResult({
          protocolVersion: 1,
          agentInfo: {
            name: PACKAGE_NAME,
            title: 'Gemini Web (Multi-Tab + Loopback WebCodex MCP)',
            version: PACKAGE_VERSION,
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            sessionCapabilities: {
              list: {},
              fork: {},
              resume: {},
              close: {},
              delete: {},
              additionalDirectories: {},
            },
          },
          authMethods: [],
        });
      }

      if (!initialized) throw new AcpRpcError(-32600, 'Call initialize before session operations.');

      if (method === 'session/new') {
        if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || params.cwd.includes('\0')) {
          throw new AcpRpcError(-32602, 'session/new requires an absolute cwd.');
        }
        const additionalDirectories = parseAdditionalDirectories(params);
        const sessionId = randomUUID();
        const state = hydrateSessionState({
          sessionId,
          cwd: params.cwd,
          additionalDirectories,
          persistedRow: null,
          mcpServers: params.mcpServers,
        });

        respondResult({
          sessionId,
          modes: buildModeState(state.mode),
          configOptions: buildConfigOptions(state),
        });
        announceCommandsAsync(sessionId);
        // Best-effort live model menu refresh, gated on an explicit backend
        // capability so side-effect-free hosts (discovery probes, contract
        // tests) keep zero backend calls during session setup.
        if (backend.probeModelsOnNewSession === true) {
          queueMicrotask(() => {
            void (async () => {
              try {
                const live = await backend.listModels?.(state.mode, undefined, undefined);
                const discovered = Array.isArray(live?.models) ? live.models : [];
                if (!sessions.has(sessionId) || discovered.length === 0) return;
                const liveSession = sessions.get(sessionId);
                liveSession.availableModels = mergeModelCatalog(SUPPORTED_MODELS, discovered, {
                  currentModel: liveSession.model,
                });
                sendNotification(sessionId, {
                  sessionUpdate: 'config_option_update',
                  configOptions: buildConfigOptions(liveSession),
                });
              } catch {}
            })();
          });
        }
        return;
      }

      if (method === 'session/fork') {
        const sourceSessionId = params.sessionId;
        if (typeof sourceSessionId !== 'string' || !sourceSessionId.trim()) {
          throw new AcpRpcError(-32602, 'session/fork requires a non-empty sessionId.');
        }
        if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || params.cwd.includes('\0')) {
          throw new AcpRpcError(-32602, 'session/fork requires an absolute cwd.');
        }
        if (params.cursorId != null && isPlainObject(params._meta?.jetbrains?.air?.fork)) {
          throw new AcpRpcError(-32602, 'session/fork accepts either cursorId or _meta.jetbrains.air.fork, not both.');
        }
        if (activeTurns.has(sourceSessionId)) {
          throw new AcpRpcError(-32603, 'Cannot fork session while a prompt turn is active.');
        }
        const additionalDirectories = parseAdditionalDirectories(params);
        const sourceInMem = sessions.get(sourceSessionId) || null;
        const loaded = await loadPersistedSession(sourceSessionId);
        const sourcePersisted = loaded?.session || null;
        if (!sourceInMem && !sourcePersisted) {
          throw new AcpRpcError(-32602, `Unknown sessionId: ${sourceSessionId}`);
        }

        // Prefer live in-memory mode/model/transport before persisted state (`claude-agent-acp#1749`).
        const effectiveMode = sourceInMem?.mode || sourcePersisted?.mode || 'task';
        const effectiveModel = sourceInMem?.model || sourcePersisted?.model || 'default';
        const effectiveTransport = sourceInMem?.toolTransport || sourcePersisted?.tool_transport || defaultToolTransport(env);
        const effectiveMcpServers = Array.isArray(params.mcpServers)
          ? params.mcpServers
          : (sourceInMem?.mcpServers || []);
        const targetSessionId = randomUUID();

        let forkedPersistedRow = null;
        if ((sourceInMem?.persisted || sourcePersisted) && typeof backend.forkSession === 'function') {
          const forkedRes = await backend.forkSession(sourceSessionId, {
            targetSessionId,
            cwd: resolve(params.cwd),
            additionalDirectories,
            mode: effectiveMode,
            model: effectiveModel,
            toolTransport: effectiveTransport,
            mcpServers: effectiveMcpServers,
          });
          forkedPersistedRow = forkedRes?.session || null;
        }

        const forkedState = hydrateSessionState({
          sessionId: targetSessionId,
          cwd: params.cwd,
          additionalDirectories,
          persistedRow: forkedPersistedRow,
          mcpServers: effectiveMcpServers,
          previousState: {
            mode: effectiveMode,
            model: effectiveModel,
            toolTransport: effectiveTransport,
            turns: forkedPersistedRow?.turns ?? sourceInMem?.turns ?? sourcePersisted?.turns ?? 0,
            persisted: Boolean(forkedPersistedRow),
            alwaysAllowedTools: new Set(),
          },
        });

        respondResult({
          sessionId: targetSessionId,
          modes: buildModeState(forkedState.mode),
          configOptions: buildConfigOptions(forkedState),
        });
        announceCommandsAsync(targetSessionId);
        return;
      }

      if (method === 'session/load' || method === 'session/resume') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new AcpRpcError(-32602, `${method} requires a non-empty sessionId.`);
        }
        if (params.cwd !== undefined && (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || params.cwd.includes('\0'))) {
          throw new AcpRpcError(-32602, `${method} cwd must be an absolute path when provided.`);
        }
        const additionalDirectories = parseAdditionalDirectories(params);
        const loaded = await loadPersistedSession(sessionId);
        const existingInMem = sessions.get(sessionId);
        const state = hydrateSessionState({
          sessionId,
          cwd: params.cwd || loaded?.session?.cwd || existingInMem?.cwd || process.cwd(),
          additionalDirectories,
          persistedRow: loaded?.session || null,
          mcpServers: params.mcpServers,
          previousState: existingInMem || null,
        });
        if (state.persisted && Array.isArray(params.mcpServers) && typeof backend.updateSession === 'function') {
          await backend.updateSession(sessionId, { mcpServers: state.mcpServers });
        }

        if (method === 'session/load' && Array.isArray(loaded?.tasks)) {
          for (const task of loaded.tasks) {
            if (typeof task.prompt === 'string' && task.prompt) {
              sendNotification(sessionId, {
                _meta: { isReplay: true },
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: task.prompt },
              });
            }
            if (typeof task.reply === 'string' && task.reply) {
              sendNotification(sessionId, {
                _meta: { isReplay: true },
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: task.reply },
              });
            }
          }
        }

        respondResult({
          modes: buildModeState(state.mode),
          configOptions: buildConfigOptions(state),
        });
        announceCommandsAsync(sessionId);
        return;
      }

      if (method === 'session/list') {
        if (params.cwd !== undefined && params.cwd !== null && (typeof params.cwd !== 'string' || !isAbsolute(params.cwd))) {
          throw new AcpRpcError(-32602, 'session/list cwd must be an absolute path when provided.');
        }
        const res = typeof backend.listSessions === 'function'
          ? await backend.listSessions({ cwd: params.cwd ? resolve(params.cwd) : null })
          : { sessions: [] };
        const rows = Array.isArray(res?.sessions) ? res.sessions : [];
        return respondResult({
          sessions: rows.map((row) => ({
            sessionId: row.session_id,
            cwd: row.cwd,
            title: normalizeConversationTitle(row.window_title) || row.window_title || null,
            updatedAt: new Date(row.updated_at).toISOString(),
          })),
        });
      }

      if (method === 'session/set_config_option' || method === 'session/set_mode') {
        const { sessionId } = params;
        const session = sessions.get(sessionId);
        if (!session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        if (activeTurns.has(sessionId)) {
          throw new AcpRpcError(-32603, 'Cannot update configuration while a prompt turn is active.');
        }

        if (method === 'session/set_mode') {
          const nextMode = params.modeId;
          if (!VALID_MODES.has(nextMode)) {
            throw new AcpRpcError(-32602, `Unsupported modeId: ${String(nextMode)}`);
          }
          if (session.turns > 0 && isAgenticMode(nextMode) !== isAgenticMode(session.mode)) {
            throw new AcpRpcError(-32603, 'Start a new session to switch between Task/Plan and Chat mode.');
          }
          session.mode = nextMode;
          if (session.persisted) await backend.updateSession(sessionId, { mode: session.mode });
          sendNotification(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: session.mode });
          return respondResult({});
        }

        const key = params.configId ?? params.id ?? params.optionId;
        const value = params.value;
        if (key === 'mode' || key === '_t3/session-mode') {
          if (!VALID_MODES.has(value)) {
            throw new AcpRpcError(-32602, `Unsupported mode value: ${String(value)}`);
          }
          if (session.turns > 0 && isAgenticMode(value) !== isAgenticMode(session.mode)) {
            throw new AcpRpcError(-32603, 'Start a new session to switch between Task/Plan and Chat mode.');
          }
          session.mode = value;
        } else if (key === 'model') {
          if (typeof value !== 'string' || !value.trim() || value.length > 256) {
            throw new AcpRpcError(-32602, `Unsupported model value: ${String(value)}`);
          }
          if (!session.availableModels.some((m) => m.value === value)) {
            session.availableModels = [...session.availableModels, { value, name: value, description: 'Live Gemini Web model label' }];
          }
          session.model = value;
        } else {
          throw new AcpRpcError(-32602, `Unsupported config option: ${String(key)}`);
        }

        if (session.persisted) {
          await backend.updateSession(sessionId, { mode: session.mode, model: session.model });
        }
        return respondResult({ configOptions: buildConfigOptions(session) });
      }

      if (method === 'session/close') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        }
        const session = sessions.get(sessionId);
        if (!session) {
          const persisted = await loadPersistedSession(sessionId);
          if (!persisted?.session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        }
        sessions.delete(sessionId);
        closedSessions.add(sessionId);
        const running = activeTurns.get(sessionId);
        if (running) {
          running.controller.abort();
          await running.settled.catch(() => {});
        }
        if (session?.persisted || !session) {
          await backend.closeSession?.(sessionId).catch(() => {});
        }
        return respondResult({});
      }

      if (method === 'session/delete') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        }
        sessions.delete(sessionId);
        closedSessions.add(sessionId);
        const running = activeTurns.get(sessionId);
        if (running) {
          running.controller.abort();
          await running.settled.catch(() => {});
        }
        await (backend.deleteSession ? backend.deleteSession(sessionId) : backend.closeSession?.(sessionId)).catch(() => {});
        return respondResult({});
      }

      if (method === 'session/prompt') {
        const { sessionId } = params;
        let session = sessions.get(sessionId);
        if (!session && typeof sessionId === 'string' && sessionId.trim() && !closedSessions.has(sessionId)) {
          const loaded = await loadPersistedSession(sessionId);
          if (loaded?.session) {
            session = hydrateSessionState({ sessionId, cwd: loaded.session.cwd, persistedRow: loaded.session });
          }
        }
        if (!session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        if (activeTurns.has(sessionId)) throw new AcpRpcError(-32603, 'This session already has an active turn.');

        const { text, images } = extractPromptPayload(params.prompt);
        const limit = isAgenticMode(session.mode) ? 64_000 : 16_000;
        if (text.length > limit) {
          throw new AcpRpcError(-32602, `Prompt exceeds ${limit} character limit for ${session.mode} mode.`);
        }

        const controller = new AbortController();
        const signal = connectionSignal ? AbortSignal.any([controller.signal, connectionSignal]) : controller.signal;
        const { promise: settled, resolve: resolveSettled } = Promise.withResolvers();
        const taskId = `acp-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
        // One assistant message id per turn keeps streamed chunks and the final tail in
        // one T3 item even if a late thought chunk arrives mid-stream.
        const assistantMessageId = `msg-${taskId}`;
        const thoughtMessageId = `thought-${taskId}`;
        let thoughtSegment = 0;
        activeTurns.set(sessionId, { taskId, controller, settled });

        try {
          const slashReply = images.length === 0 ? await handleSlashCommand(session, text, signal) : null;
          if (slashReply !== null) {
            if (slashReply) {
              sendNotification(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: slashReply },
              });
            }
            return respondResult({ stopReason: 'end_turn' });
          }

          const firstTurnDir = isAgenticMode(session.mode) && session.turns === 0 && isRealDirectory(session.attachDirectory)
            ? session.attachDirectory
            : null;

          if (!session.persisted) {
            const created = await backend.createSession({
              sessionId,
              cwd: session.cwd,
              additionalDirectories: session.additionalDirectories,
              mode: session.mode,
              model: session.model,
              toolTransport: session.toolTransport,
              attachDirectory: firstTurnDir,
              mcpServers: session.mcpServers,
            });
            session.persisted = true;
            if (typeof created?.session?.turns === 'number') session.turns = created.session.turns;
          }

          await backend.submitTask({
            taskId,
            sessionId,
            prompt: text,
            ...(images.length > 0 ? { images } : {}),
            mode: session.mode,
            ...(session.model && session.model !== 'default' ? { model: session.model } : {}),
            directory: session.turns === 0 ? firstTurnDir : null,
            roots: [session.cwd, ...session.additionalDirectories],
            mcpServers: session.mcpServers,
            approvalMode: effectiveApprovalMode,
            clientCapabilities: negotiatedClientCapabilities,
          }, signal);

          let terminalTask = null;
          let streamedText = '';
          const onAbort = () => {
            backend.cancelTask(taskId).catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });

          try {
            for await (const evt of backend.streamTaskEvents(taskId, signal)) {
              if (evt.type === 'external_sync' && Array.isArray(evt.turns) && evt.turns.length > 0) {
                emitExternalSyncCard(sessionId, evt.turns, {
                  callId: `web-delta-sync-${taskId}`,
                  windowTitle: evt.windowTitle || null,
                });
              } else if (evt.type === 'thought_delta' && typeof evt.delta === 'string' && evt.delta) {
                // A rewritten thought starts a new item so its text does not append to the old text.
                if (evt.replace) thoughtSegment += 1;
                sendNotification(sessionId, {
                  sessionUpdate: 'agent_thought_chunk',
                  messageId: `${thoughtMessageId}-${thoughtSegment}`,
                  content: { type: 'text', text: evt.delta },
                });
              } else if (evt.type === 'turn_phase' && evt.phase === 'awaiting_tools') {
                // Reply text has stopped streaming while the turn keeps running (tool batch,
                // tab switch, rollover bookkeeping); say so instead of looking like a hang.
                sendNotification(sessionId, {
                  sessionUpdate: 'agent_thought_chunk',
                  messageId: `${thoughtMessageId}-${thoughtSegment}`,
                  content: { type: 'text', text: `\n[Reply output finished; turn still waiting on local tool execution (${Math.round((evt.idleMs || 0) / 1000)}s silent)...]\n` },
                });
              } else if (evt.type === 'plan_update' && Array.isArray(evt.entries)) {
                sendNotification(sessionId, {
                  sessionUpdate: 'plan',
                  entries: evt.entries,
                });
              } else if (evt.type === 'tool_start') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: evt.callId,
                  title: evt.title || (evt.source === 'host_mcp' ? `Host MCP tool: ${evt.name}` : `WebCodex MCP: ${evt.name}`),
                  kind: evt.kind || 'execute',
                  status: 'in_progress',
                  rawInput: evt.args,
                  ...(Array.isArray(evt.locations) && evt.locations.length > 0 ? { locations: evt.locations } : {}),
                  ...(isPlainObject(evt._meta) ? { _meta: evt._meta } : {}),
                });
              } else if (evt.type === 'tool_end') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: evt.callId,
                  status: evt.isError ? 'failed' : 'completed',
                  rawOutput: evt.summary,
                });
              } else if (evt.type === 'permission_request') {
                const answered = await requestToolPermissionFromHost(session, evt, signal);
                backend.answerToolPermission?.(taskId, {
                  callId: evt.callId,
                  allowed: answered,
                })?.catch?.(() => {});
              } else if (evt.type === 'elicitation_request') {
                const answered = await requestElicitationFromHost(session, evt, signal);
                backend.answerUserElicitation?.(taskId, {
                  callId: evt.callId,
                  action: answered.action,
                  content: answered.content,
                })?.catch?.(() => {});
              } else if (evt.type === 'native_card_manual_required') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: evt.callId || `card-manual-${taskId}`,
                  title: `Manual confirmation required in Gemini Web (${evt.label || 'Allow'})`,
                  kind: 'other',
                  status: 'in_progress',
                  rawInput: { label: evt.label || 'Allow', text: evt.text || '' },
                });
              } else if (evt.type === 'native_card_cleared') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: evt.callId || `card-manual-${taskId}`,
                  status: 'completed',
                  rawOutput: 'Resolved directly in Gemini Web browser tab.',
                });
              } else if (evt.type === 'approval') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: evt.callId ? `card-approve-${taskId}-${evt.callId}` : `card-approve-${taskId}-${evt.count || 1}`,
                  title: `Gemini Web confirmation approved (${evt.label})`,
                  kind: 'other',
                  status: 'completed',
                });
              } else if (evt.type === 'reply_delta' && typeof evt.delta === 'string' && evt.delta) {
                streamedText += evt.delta;
                sendNotification(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: assistantMessageId,
                  content: { type: 'text', text: evt.delta },
                });
              } else if (evt.type === 'terminal') {
                terminalTask = evt.task;
                break;
              }
            }
          } finally {
            signal.removeEventListener('abort', onAbort);
          }

          const refreshed = await loadPersistedSession(sessionId).catch(() => null);
          if (typeof refreshed?.session?.turns === 'number') session.turns = refreshed.session.turns;

          if (signal.aborted || terminalTask?.status === 'cancelled') {
            await backend.cancelTask(taskId).catch(() => {});
            return respondResult({ stopReason: 'cancelled' });
          }

          if (!terminalTask || terminalTask.status !== 'completed') {
            const errCode = terminalTask?.error_code || 'ERR_TASK_INCOMPLETE';
            const errDetail = terminalTask?.error_detail || 'Gemini Web did not complete the turn.';
            throw new AcpRpcError(-32603, `${errCode}: ${errDetail}`, {
              status: terminalTask?.status ?? 'unknown',
              code: errCode,
            });
          }

          if (!refreshed?.session) session.turns += 1;
          const finalReply = terminalTask.reply ?? '';
          const remaining = streamedText.length === 0
            ? finalReply
            : computeMonotonicStreamDelta(streamedText, finalReply);
          if (remaining || streamedText.length === 0) {
            sendNotification(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              messageId: assistantMessageId,
              content: { type: 'text', text: remaining },
            });
          }
          return respondResult({ stopReason: 'end_turn' });
        } catch (error) {
          await backend.cancelTask(taskId).catch(() => {});
          if (signal.aborted) {
            return respondResult({ stopReason: 'cancelled' });
          }
          throw error;
        } finally {
          activeTurns.delete(sessionId);
          resolveSettled();
        }
      }

      throw new AcpRpcError(-32601, `Method not found: ${method}`);
    } catch (error) {
      respondError(error);
    }
  };
}

export function serveAcp({
  input = process.stdin,
  output = process.stdout,
  backend,
  approvalMode = 'default',
  env = process.env,
} = {}) {
  const disconnectController = new AbortController();
  let resolvedBackend = backend;
  const lazyBackend = {
    get client() {
      if (!resolvedBackend) resolvedBackend = createDaemonBackend();
      return resolvedBackend;
    },
    getHealth: (...args) => lazyBackend.client.getHealth?.(...args),
    listModels: (...args) => lazyBackend.client.listModels?.(...args),
    getQuota: (...args) => lazyBackend.client.getQuota?.(...args),
    listSessions: (...args) => lazyBackend.client.listSessions?.(...args),
    getSession: (...args) => lazyBackend.client.getSession?.(...args),
    listRecentConversations: (...args) => lazyBackend.client.listRecentConversations?.(...args),
    pullSession: (...args) => lazyBackend.client.pullSession?.(...args),
    syncSession: (...args) => lazyBackend.client.syncSession?.(...args),
    compactSession: (...args) => lazyBackend.client.compactSession?.(...args),
    forkSession: (...args) => lazyBackend.client.forkSession?.(...args),
    createSession: (...args) => lazyBackend.client.createSession(...args),
    updateSession: (...args) => lazyBackend.client.updateSession(...args),
    closeSession: (...args) => lazyBackend.client.closeSession?.(...args),
    deleteSession: (...args) => lazyBackend.client.deleteSession?.(...args),
    submitTask: (...args) => lazyBackend.client.submitTask(...args),
    cancelTask: (...args) => lazyBackend.client.cancelTask(...args),
    answerToolPermission: (...args) => lazyBackend.client.answerToolPermission?.(...args),
    answerUserElicitation: (...args) => lazyBackend.client.answerUserElicitation?.(...args),
    streamTaskEvents: (...args) => lazyBackend.client.streamTaskEvents(...args),
  };

  const safeWrite = (msg) => {
    if (disconnectController.signal.aborted || output.writableEnded || output.destroyed) return;
    try {
      output.write(`${JSON.stringify(msg)}\n`);
    } catch {
      disconnectController.abort();
    }
  };

  const handle = createAcpHandler({
    backend: lazyBackend,
    write: safeWrite,
    connectionSignal: disconnectController.signal,
    approvalMode,
    env,
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set();
  const onOutputBroken = () => {
    disconnectController.abort();
    try { rl.close(); } catch {}
  };
  output.on?.('error', onOutputBroken);

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      safeWrite({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const p = Promise.resolve(handle(parsed)).finally(() => inFlight.delete(p));
    inFlight.add(p);
  });

  return new Promise((resolveServe) => {
    let closed = false;
    const finishServe = async () => {
      if (closed) return;
      closed = true;
      output.off?.('error', onOutputBroken);
      disconnectController.abort();
      await Promise.allSettled([...inFlight]);
      resolveServe();
    };
    rl.on('close', finishServe);
    output.on?.('close', onOutputBroken);
  });
}
