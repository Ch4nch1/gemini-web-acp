import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ORCA_COMPAT_CLI_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  ensureStateDir,
  ensureToken,
  isGenericWindowTitle,
  isPlainObject,
  normalizeConversationTitle,
  normalizeRoots as normalizeWebRoots,
  readUpstreamsLock,
  realUserHomeDir,
  repoRoot,
  sha256,
  sleep,
  stateDir as webStateDir,
} from '../constants.mjs';

export function expandHome(target, env = process.env) {
  if (target === '~') return realUserHomeDir(env);
  if (typeof target === 'string' && target.startsWith('~/')) {
    return join(realUserHomeDir(env), target.slice(2));
  }
  return target;
}

export {
  ORCA_COMPAT_CLI_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  ensureStateDir,
  ensureToken,
  isGenericWindowTitle,
  isPlainObject,
  normalizeConversationTitle,
  readUpstreamsLock,
  realUserHomeDir,
  repoRoot,
  sha256,
  sleep,
};

export const MAC_SERVICE_NAME = `${PACKAGE_NAME}-mac-app`;
export const MAC_MCP_PROTOCOL_VERSION = '2025-06-18';
export const MAC_LAUNCH_AGENT_LABEL = 'com.local.gemini-web-acp.mac-daemon';
export const MAC_AX_BUNDLE_ID = 'com.local.gemini-web-acp.mac-ax';
export const T3_MAC_PROVIDER_ID = 'gemini-mac-app';

export const DEFAULT_MAC_PORT = 18768;
export const DEFAULT_WATCH_ACTIVE_MS = 30 * 60 * 1000;
export const DEFAULT_WATCH_ACTIVE_INTERVAL_MS = 3500;
export const DEFAULT_WATCH_IDLE_INTERVAL_MS = 30 * 1000;
export const DEFAULT_APPROVE_TIMEOUT_MS = 8000;
export const DEFAULT_MAC_TURN_TIMEOUT_MS = 15000;
export const DEFAULT_MAC_MCP_SETTLE_GRACE_MS = 2500;
export const DEFAULT_STABLE_POLLS_REQUIRED = 2;

export class MacAppAcpError extends Error {
  constructor(code, detail, status = 400) {
    super(detail);
    this.name = 'MacAppAcpError';
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

export function normalizeRoots(roots) {
  try {
    return normalizeWebRoots(roots);
  } catch (err) {
    throw new MacAppAcpError(err?.code || 'ERR_NO_DIRECTORY', err?.detail || err?.message || 'Invalid root path.');
  }
}

export function macStateDir(env = process.env) {
  if (env.GEMINI_WEB_ACP_MAC_DIR) {
    return resolve(env.GEMINI_WEB_ACP_MAC_DIR);
  }
  return join(webStateDir(env), 'mac-app');
}

export function macTokenPath(env = process.env) {
  return join(macStateDir(env), 'token');
}

export function macDbPath(env = process.env) {
  return join(macStateDir(env), 'tasks.sqlite3');
}

export function macPort(env = process.env) {
  const raw = Number(env.GEMINI_WEB_ACP_MAC_PORT || DEFAULT_MAC_PORT);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : DEFAULT_MAC_PORT;
}

export function macBaseUrl(env = process.env) {
  if (env.GEMINI_WEB_ACP_MAC_URL) {
    return String(env.GEMINI_WEB_ACP_MAC_URL).replace(/\/+$/, '');
  }
  return `${['http:', '', `127.0.0.1:${macPort(env)}`].join('/')}`;
}

export function cuaRuntimeDir(env = process.env) {
  return join(macStateDir(env), 'runtime');
}

export function resolveCuaMcpScript(env = process.env) {
  const explicit = env.GEMINI_WEB_ACP_CUA_SCRIPT || env.CUA_MCP_SCRIPT;
  if (explicit && existsSync(explicit)) return resolve(explicit);
  const home = realUserHomeDir(env);
  const candidates = [
    join(cuaRuntimeDir(env), 'node_modules', 'codex-computer-use-mcp', 'dist', 'mcp-server.js'),
    join(home, '.local', 'share', 'cua-http-mcp', 'runtime', 'node_modules', 'codex-computer-use-mcp', 'dist', 'mcp-server.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function swiftDir() {
  return join(repoRoot(), 'swift');
}

export function axAppPath(env = process.env) {
  if (env.GEMINI_WEB_ACP_AX_APP) return resolve(env.GEMINI_WEB_ACP_AX_APP);
  return join(realUserHomeDir(env), 'Applications', 'GeminiMacAppAX.app');
}

export function axBinaryPath(env = process.env) {
  if (env.GEMINI_WEB_ACP_AX_BIN) return resolve(env.GEMINI_WEB_ACP_AX_BIN);
  return join(axAppPath(env), 'Contents', 'MacOS', 'GeminiMacAppAX');
}

export function detectInstalledGeminiMacApp(env = process.env, {
  platform = process.platform,
  existsSyncImpl = existsSync,
} = {}) {
  if (platform !== 'darwin') {
    return { installed: false, appPath: null };
  }
  const explicit = typeof env?.GEMINI_WEB_ACP_GEMINI_APP === 'string'
    ? env.GEMINI_WEB_ACP_GEMINI_APP.trim()
    : '';
  const home = realUserHomeDir(env);
  const candidates = [
    ...(explicit ? [resolve(expandHome(explicit, env))] : []),
    '/Applications/Gemini.app',
    join(home, 'Applications', 'Gemini.app'),
  ];
  for (const candidate of candidates) {
    if (existsSyncImpl(candidate)) {
      return { installed: true, appPath: candidate };
    }
  }
  return { installed: false, appPath: null };
}
