import { hash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_NAME = 'gemini-web-acp';
export const PACKAGE_VERSION = '0.5.2';
export const ORCA_COMPAT_CLI_VERSION = '0.68.0';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const DEFAULT_PORT = 18769;
export const DEFAULT_NATIVE_MCP_PORT = 18770;
export const DEFAULT_NATIVE_MCP_CHIP_NAME = 'Gemini Web Acp Native Mcp';
export const DEFAULT_WEBCODEX_PORT = 3006;
export const VALID_TOOL_TRANSPORTS = Object.freeze(['auto', 'loopback', 'native', 'none']);

// Ordered timeout hierarchy invariant: toolCall < wsRpc < turnTotal
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_WS_RPC_TIMEOUT_MS = 133_000;
export const DEFAULT_TURN_TIMEOUT_MS = 600_000;
export const DEFAULT_MCP_SETTLE_GRACE_MS = 3_000;
export const DEFAULT_WS_RECONNECT_GRACE_MS = 10_000;
export const DEFAULT_WS_CONNECT_WAIT_MS = 15_000;
export const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
export const DEFAULT_TURN_PHASE_IDLE_MS = 15_000;
export const DEFAULT_MAX_REACT_STEPS = 16;
export const TAB_ROTATE_INTERVAL_MS = 2_200;
export const DEFAULT_LAUNCHD_LABEL = 'com.local.gemini-web-acp.daemon';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export class WebAcpError extends Error {
  constructor(code, detail, status = 400) {
    super(detail);
    this.name = 'WebAcpError';
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function realUserHomeDir() {
  try {
    const dir = userInfo().homedir;
    if (dir) return dir;
  } catch {}
  return homedir();
}

export function webcodexStateBaseDir(env = process.env) {
  if (env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim()) {
    return resolve(env.XDG_STATE_HOME.trim());
  }
  return join(realUserHomeDir(), '.local', 'state');
}

export function normalizeWebcodexMcpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/mcp';
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function normalizeConversationTitle(rawTitle) {
  if (typeof rawTitle !== 'string') return null;
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;
  const stripped = trimmed
    .replace(/^\s*Google\s+Gemini\s*[-–—·|:]\s*/i, '')
    .replace(/\s*[-–—·|:]\s*Google\s+Gemini\s*$/i, '')
    .replace(/^Gemini(?:\s*[-–—:]\s*|\s+$)/i, '')
    .trim();
  if (!stripped || /^(Gemini|Google Gemini|新对话|新建对话|New chat|Start a new chat)$/i.test(stripped)) {
    return null;
  }
  return stripped;
}

export function isGenericWindowTitle(rawTitle) {
  return normalizeConversationTitle(rawTitle) === null;
}

export function parseConversationId(urlOrId) {
  if (typeof urlOrId !== 'string') return null;
  const trimmed = urlOrId.trim();
  const match = trimmed.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
  if (match && !['settings', 'usage', 'download'].includes(match[1])) {
    return match[1];
  }
  return null;
}

export function normalizeConversationUrl(urlOrId) {
  const id = parseConversationId(urlOrId);
  const host = ['https:', '', 'gemini.google.com', 'app', id].join('/');
  return id ? host : null;
}

export function sha256(input) {
  return hash('sha256', String(input), 'hex');
}

export function shortSid(sessionId) {
  return `s${sha256(sessionId).slice(0, 6)}`;
}

function buildFormattingStrippedIndex(str) {
  let plain = '';
  const afterIndices = [];
  let boldOpen = false;
  let codeOpen = false;
  let i = 0;
  while (i < str.length) {
    if (str[i] === '*' && str[i + 1] === '*') {
      boldOpen = !boldOpen;
      i += 2;
      continue;
    }
    if (str[i] === '*') {
      i += 1;
      continue;
    }
    if (str[i] === '`') {
      codeOpen = !codeOpen;
      i += 1;
      continue;
    }
    plain += str[i];
    let after = i + 1;
    let bOpen = boldOpen;
    let cOpen = codeOpen;
    while (after < str.length) {
      if (bOpen && str[after] === '*' && str[after + 1] === '*') {
        bOpen = false;
        after += 2;
        continue;
      }
      if (cOpen && str[after] === '`') {
        cOpen = false;
        after += 1;
        continue;
      }
      break;
    }
    afterIndices.push(after);
    i += 1;
  }
  return { plain, afterIndices };
}

function findClosestAnchorIndex(haystack, needle, expectedPos) {
  const start = Math.max(0, expectedPos - 512);
  const end = Math.min(haystack.length, expectedPos + 2048);
  let best = -1;
  let bestDist = Infinity;
  let pos = haystack.indexOf(needle, start);
  while (pos !== -1 && pos <= end) {
    const dist = Math.abs(pos - expectedPos);
    if (dist < bestDist) {
      bestDist = dist;
      best = pos;
    }
    pos = haystack.indexOf(needle, pos + 1);
  }
  if (best !== -1) return best;
  if (needle.length >= 16) {
    pos = haystack.indexOf(needle);
    while (pos !== -1) {
      const dist = Math.abs(pos - expectedPos);
      if (dist < bestDist) {
        bestDist = dist;
        best = pos;
      }
      pos = haystack.indexOf(needle, pos + 1);
    }
  }
  return best;
}

// Computes an append-only stream delta even when Gemini Web's Angular renderer
// retroactively wraps already-streamed words in **bold**, `code`, or Google Search links mid-answer.
export function computeMonotonicStreamDelta(emittedText, nextText) {
  const prev = String(emittedText || '');
  const next = String(nextText || '');
  if (!next || next === prev) return '';
  if (!prev) return next;
  if (next.startsWith(prev)) return next.slice(prev.length);

  const plainPrev = prev.replace(/\*\*/g, '');
  const plainNext = next.replace(/\*\*/g, '');
  if (plainPrev && plainNext.startsWith(plainPrev)) {
    let need = plainNext.length - plainPrev.length;
    if (need <= 0) return '';
    let cut = next.length;
    while (cut > 0 && need > 0) {
      cut -= 1;
      if (next[cut] !== '*') need -= 1;
    }
    return next.slice(cut);
  }

  const pIdx = buildFormattingStrippedIndex(prev);
  const nIdx = buildFormattingStrippedIndex(next);
  if (!pIdx.plain || !nIdx.plain) return '';

  for (const back of [0, 12, 24]) {
    for (const len of [32, 20, 12, 6]) {
      if (back > 0 && len < 12) continue;
      if (pIdx.plain.length < len + back) continue;
      const anchorEnd = pIdx.plain.length - back;
      const anchorStart = anchorEnd - len;
      const anchor = pIdx.plain.slice(anchorStart, anchorEnd);
      const hit = findClosestAnchorIndex(nIdx.plain, anchor, anchorStart);
      if (hit !== -1) {
        const resumePlainIdx = hit + len + back;
        if (resumePlainIdx >= nIdx.plain.length) return '';
        return next.slice(nIdx.afterIndices[resumePlainIdx - 1]);
      }
    }
  }
  return '';
}

export function normalizeRoots(roots) {
  const list = (Array.isArray(roots) ? roots : [roots])
    .filter((root) => typeof root === 'string' && root.trim() && !root.includes('\0'))
    .map((root) => resolve(root.trim()));
  if (list.length === 0) {
    throw new WebAcpError('ERR_NO_DIRECTORY', 'At least one valid directory path is required.');
  }
  return [...new Set(list)];
}

export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function repoRoot() {
  return REPO_ROOT;
}

export function extensionDir() {
  return join(REPO_ROOT, 'extension');
}

export function readUpstreamsLock() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'upstreams.lock.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function stateDir(env = process.env) {
  return env.GEMINI_WEB_ACP_DIR
    ? resolve(env.GEMINI_WEB_ACP_DIR)
    : join(REPO_ROOT, 'runtime-data');
}

export function browserProfileDir(slotId = 'default', env = process.env) {
  const safeId = String(slotId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
  return join(stateDir(env), 'browser-slots', safeId);
}

export function browserPidMetaPath(slotId = 'default', env = process.env) {
  const safeId = String(slotId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
  return join(stateDir(env), 'browser-slots', `${safeId}.proc.json`);
}

export function tokenPath(env = process.env) {
  return join(stateDir(env), 'loopback-id.txt');
}

export function dbPath(env = process.env) {
  return join(stateDir(env), 'tasks.sqlite3');
}

export function preferencesPath(env = process.env) {
  return join(stateDir(env), 'preferences.json');
}

export function parseOptionalBoolEnv(raw) {
  if (raw === undefined || raw === null) return null;
  const norm = String(raw).trim().toLowerCase();
  if (!norm) return null;
  if (['1', 'true', 'yes', 'on'].includes(norm)) return true;
  if (['0', 'false', 'no', 'off'].includes(norm)) return false;
  return null;
}

export function connectWaitMs(env = process.env) {
  const raw = env.GEMINI_WEB_ACP_CONNECT_WAIT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_WS_CONNECT_WAIT_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_WS_CONNECT_WAIT_MS;
}

export function readDaemonPreferences(env = process.env) {
  const file = preferencesPath(env);
  let filePrefs = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (isPlainObject(parsed)) filePrefs = parsed;
    } catch {}
  }
  const persistedAutoLaunchBrowser = typeof filePrefs.autoLaunchBrowser === 'boolean'
    ? filePrefs.autoLaunchBrowser
    : true;
  const envOverride = parseOptionalBoolEnv(env.GEMINI_WEB_ACP_BROWSER_AUTOSTART);
  return {
    autoLaunchBrowser: envOverride !== null ? envOverride : persistedAutoLaunchBrowser,
    persistedAutoLaunchBrowser,
    lockedByEnv: envOverride !== null,
    updatedAt: Number.isFinite(filePrefs.updatedAt) ? filePrefs.updatedAt : 0,
  };
}

export function writeDaemonPreferences(patch = {}, env = process.env) {
  const current = readDaemonPreferences(env);
  const nextAuto = typeof patch.autoLaunchBrowser === 'boolean'
    ? patch.autoLaunchBrowser
    : current.persistedAutoLaunchBrowser;
  const updatedAt = Number.isFinite(patch.updatedAt) && patch.updatedAt > 0
    ? patch.updatedAt
    : Date.now();
  const file = preferencesPath(env);
  ensureStateDir(dirname(file));
  writeFileSync(
    file,
    `${JSON.stringify({ autoLaunchBrowser: nextAuto, updatedAt }, null, 2)}\n`,
    { mode: 0o600 },
  );
  try { chmodSync(file, 0o600); } catch {}
  return readDaemonPreferences(env);
}

export function port(env = process.env) {
  const raw = Number(env.GEMINI_WEB_ACP_PORT || DEFAULT_PORT);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : DEFAULT_PORT;
}

export function baseUrl(env = process.env) {
  if (env.GEMINI_WEB_ACP_URL) return env.GEMINI_WEB_ACP_URL.replace(/\/+$/, '');
  return `http://127.0.0.1:${port(env)}`;
}

export function wsExtensionUrl(env = process.env) {
  return `ws://127.0.0.1:${port(env)}/ws/extension`;
}

export function webcodexUrl(env = process.env) {
  if (env.GEMINI_WEB_ACP_WEBCODEX_URL && env.GEMINI_WEB_ACP_WEBCODEX_URL.trim()) {
    return normalizeWebcodexMcpUrl(env.GEMINI_WEB_ACP_WEBCODEX_URL);
  }
  return `http://127.0.0.1:${DEFAULT_WEBCODEX_PORT}/mcp`;
}

export function webcodexAuthHeader(env = process.env) {
  const raw = (env.GEMINI_WEB_ACP_WEBCODEX_AUTH || '').trim();
  if (!raw) return '';
  return /^bearer\s+/i.test(raw) ? raw : `Bearer ${raw}`;
}

export function nativeMcpPort(env = process.env) {
  const raw = Number(env.GEMINI_WEB_ACP_NATIVE_MCP_PORT || DEFAULT_NATIVE_MCP_PORT);
  return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : DEFAULT_NATIVE_MCP_PORT;
}

export function nativeMcpEnabled(env = process.env) {
  const parsed = parseOptionalBoolEnv(env.GEMINI_WEB_ACP_NATIVE_MCP);
  return parsed !== null ? parsed : true;
}

export function nativeMcpChipName(env = process.env) {
  const raw = typeof env?.GEMINI_WEB_ACP_NATIVE_CHIP === 'string'
    ? env.GEMINI_WEB_ACP_NATIVE_CHIP.trim()
    : '';
  return raw || DEFAULT_NATIVE_MCP_CHIP_NAME;
}

export function nativeMcpSecretPath(env = process.env) {
  return join(stateDir(env), 'native-mcp-secret.txt');
}

export function nativeMcpOAuthStatePath(env = process.env) {
  return join(stateDir(env), 'native-mcp-oauth.json');
}

export function ensureNativeMcpSecret(file = nativeMcpSecretPath()) {
  ensureStateDir(dirname(file));
  if (existsSync(file)) {
    const current = readFileSync(file, 'utf8').trim();
    if (current.length >= 32) {
      try { chmodSync(file, 0o600); } catch {}
      return current;
    }
  }
  const secret = `nmcp_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return secret;
}

export function defaultToolTransport(env = process.env) {
  const raw = (env.GEMINI_WEB_ACP_TOOL_TRANSPORT || 'auto').trim().toLowerCase();
  if (raw === 'loopback' || raw === 'native' || raw === 'none') return raw;
  return 'auto';
}

export function hostMcpMode(env = process.env) {
  const raw = (env.GEMINI_WEB_ACP_HOST_MCP_MODE || 'readonly').trim().toLowerCase();
  return raw === 'full' ? 'full' : 'readonly';
}

export function openWorldHitlRequired(env = process.env) {
  const parsed = parseOptionalBoolEnv(env.GEMINI_WEB_ACP_OPEN_WORLD_HITL);
  return parsed !== null ? parsed : true;
}

export function quotaCooldownMs(env = process.env) {
  const raw = env.GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_QUOTA_COOLDOWN_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_QUOTA_COOLDOWN_MS;
}

export function turnPhaseIdleMs(env = process.env) {
  const raw = env.GEMINI_WEB_ACP_TURN_PHASE_IDLE_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_TURN_PHASE_IDLE_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_TURN_PHASE_IDLE_MS;
}

export function strictPermissionGrants(env = process.env) {
  const parsed = parseOptionalBoolEnv(env.GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS);
  return parsed !== null ? parsed : true;
}

export function autoClickNativeCard(env = process.env) {
  const parsed = parseOptionalBoolEnv(env.GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD);
  return parsed !== null ? parsed : false;
}

export function parsePositiveIntEnv(raw, fallback, { min = 1, max = 10_000_000 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  const floored = Math.floor(parsed);
  if (floored < min || floored > max) return fallback;
  return floored;
}

export function maxReactSteps(env = process.env) {
  return parsePositiveIntEnv(env.GEMINI_WEB_ACP_MAX_REACT_STEPS, DEFAULT_MAX_REACT_STEPS, { min: 1, max: 100 });
}

export function launchdLabel(env = process.env) {
  const raw = typeof env.GEMINI_WEB_ACP_LAUNCHD_LABEL === 'string'
    ? env.GEMINI_WEB_ACP_LAUNCHD_LABEL.trim()
    : '';
  return raw || DEFAULT_LAUNCHD_LABEL;
}

export function resolveDaemonHostingMode(env = process.env) {
  const explicit = typeof env.GEMINI_WEB_ACP_HOSTING_MODE === 'string'
    ? env.GEMINI_WEB_ACP_HOSTING_MODE.trim().toLowerCase()
    : '';
  if (explicit) return explicit;
  const xpc = typeof env.XPC_SERVICE_NAME === 'string' ? env.XPC_SERVICE_NAME.trim() : '';
  if (xpc && xpc === launchdLabel(env)) return 'launchd';
  const systemdId = typeof env.INVOCATION_ID === 'string' ? env.INVOCATION_ID.trim() : '';
  if (systemdId) return 'systemd';
  return 'standalone';
}

export function isAllowedLoopbackOrigin(originHeader) {
  if (originHeader === undefined || originHeader === null || originHeader === '') return true;
  return String(originHeader).trim().toLowerCase().startsWith('chrome-extension://');
}

export function ensureStateDir(dir = stateDir()) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try { chmodSync(dir, 0o700); } catch {}
  return dir;
}

export function ensureToken(file = tokenPath()) {
  ensureStateDir(dirname(file));
  if (existsSync(file)) {
    const current = readFileSync(file, 'utf8').trim();
    if (current.length >= 32) {
      try { chmodSync(file, 0o600); } catch {}
      return current;
    }
  }
  const nonce = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  writeFileSync(file, `${nonce}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return nonce;
}

export function defaultBridgeConfigPath(env = process.env) {
  const explicit = env.GEMINI_WEB_ACP_BRIDGE_CONFIG || env.GEMINI_WEB_ACP_BOOTSTRAP_FILE;
  if (explicit && explicit.trim()) {
    return resolve(explicit.trim());
  }
  if (env.GEMINI_WEB_ACP_DIR && resolve(env.GEMINI_WEB_ACP_DIR) !== join(REPO_ROOT, 'runtime-data')) {
    return join(resolve(env.GEMINI_WEB_ACP_DIR), 'bridge-config.json');
  }
  return join(extensionDir(), 'bridge-config.json');
}

export function syncExtensionBootstrapFile({
  env = process.env,
  wsUrl = wsExtensionUrl(env),
  token = ensureToken(tokenPath(env)),
  file = defaultBridgeConfigPath(env),
} = {}) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ wsUrl, token, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return file;
}
