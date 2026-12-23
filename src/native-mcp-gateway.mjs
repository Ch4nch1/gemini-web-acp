import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import {
  PACKAGE_NAME,
  PACKAGE_VERSION,
  WebAcpError,
  isPlainObject,
  shortSid,
} from './constants.mjs';
import { prependAutoBootstrapIfClaimed } from './auto-bootstrap.mjs';
import {
  DEFAULT_STANDBY_GRANT_TTL_MS,
  findMatchingStandbyGrant,
  loadStandbyGrants,
  standbyYoloMode,
} from './standby-grants.mjs';
import {
  ASK_USER_TOOL_SCHEMA,
  BUILTIN_WORKSPACE_TOOL_NAMES,
  BUILTIN_WORKSPACE_TOOL_SCHEMAS,
  UPDATE_PLAN_TOOL_SCHEMA,
  executeBuiltinWorkspaceTool,
  normalizeAcpPlanEntries,
} from './builtin-tools.mjs';
import {
  areLocationsWithinRoots,
  canonicalPathForContainment,
  describeToolCall,
  hasNonEditMutationOp,
  isReadOnlyWebCodexTool,
  resolvePermissionLocationPath,
} from './harness.mjs';
import { computeStandbyGrantKey } from './standby-grants.mjs';

import { selectWebCodexTarget } from './webcodex.mjs';

export const NATIVE_MCP_PROTOCOL_VERSION = '2025-11-25';
const LEGACY_MCP_PROTOCOL_VERSION = '2025-06-18';
const BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
const AUTHORIZE_NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_AUTHORIZE_NONCES = 256;
const MAX_DCR_CLIENTS = 32;
const REFRESH_TOKEN_GRACE_MS = 60 * 1000;
const DCR_RATE_WINDOW_MS = 60 * 1000;
const DCR_RATE_MAX_REQUESTS = 10;
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const AUTH_FAIL_MAX_ATTEMPTS = 5;
const AUTH_FAIL_LOCKOUT_MS = 15 * 60 * 1000;
const MCP_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_MCP_SESSIONS = 64;

function base64UrlSha256(verifier) {
  return createHash('sha256').update(String(verifier || ''), 'utf8').digest('base64url');
}

function hashToken(raw) {
  return createHash('sha256').update(String(raw || ''), 'utf8').digest('hex');
}

function safeTimingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function escapeHtml(raw) {
  return String(raw || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isAllowedRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) return false;
  try {
    const parsed = new URL(rawUri.trim());
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function readRawBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        rejectBody(new WebAcpError('ERR_BODY_TOO_LARGE', 'Request body exceeds 4 MiB.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function parseFormOrJsonBody(rawBody, contentType = '') {
  const trimmed = String(rawBody || '').trim();
  if (!trimmed) return {};
  if (contentType.includes('application/x-www-form-urlencoded') || (!trimmed.startsWith('{') && trimmed.includes('='))) {
    return Object.fromEntries(new URLSearchParams(trimmed).entries());
  }
  return JSON.parse(trimmed);
}

function normalizeProjectCandidatePath(raw, baseCwd) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.includes('\0')) return null;
  const absolute = isAbsolute(value) ? resolve(value) : resolve(baseCwd, value);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function isInsideProjectRoot(candidatePath, gitRoot) {
  if (candidatePath === gitRoot) return true;
  const prefix = gitRoot.endsWith(sep) ? gitRoot : `${gitRoot}${sep}`;
  return candidatePath.startsWith(prefix);
}

// Deterministic worktree inference for multi-worktree calls without an explicit `project`.
// Returns a target only when every path-bearing argument points into the same worktree;
// otherwise it fails closed as ambiguous_project.
export function selectProjectTargetFromCallArgs(callArgs, taskCwd, projectTargets) {
  const targets = Array.isArray(projectTargets)
    ? projectTargets.filter((t) => t && typeof t.gitRoot === 'string' && t.gitRoot.trim())
    : [];
  const rawCandidates = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) rawCandidates.push(value);
  };
  push(callArgs?.cwd);
  push(callArgs?.path);
  if (Array.isArray(callArgs?.items)) {
    for (const item of callArgs.items) push(isPlainObject(item) ? item.path : null);
  }
  if (Array.isArray(callArgs?.operations)) {
    for (const op of callArgs.operations) push(isPlainObject(op) ? op.path : null);
  }
  const roots = targets.map((target) => ({
    target,
    realRoot: normalizeProjectCandidatePath(target.gitRoot, taskCwd) || target.gitRoot,
  }));
  const matched = [];
  for (const raw of rawCandidates) {
    const candidate = normalizeProjectCandidatePath(raw, taskCwd);
    if (!candidate) continue;
    for (const entry of roots) {
      if (isInsideProjectRoot(candidate, entry.realRoot) && !matched.includes(entry.target)) {
        matched.push(entry.target);
      }
    }
  }
  if (matched.length === 1) return { target: matched[0], reason: '' };
  return { target: null, reason: 'ambiguous_project' };
}

function resolvePublicIssuer(req, url, explicitBaseUrl = '') {
  if (explicitBaseUrl) return explicitBaseUrl.replace(/\/+$/, '');
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const fwdHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const proto = fwdProto === 'https' ? 'https' : (url.protocol.replace(/:$/, '') || 'http');
  const host = fwdHost || url.host || '127.0.0.1';
  return `${proto}://${host}`;
}

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
  });
  res.end(html);
}

export function createNativeMcpGateway({
  host = '127.0.0.1',
  port = 0,
  gatewaySecret,
  oauthStateFile = '',
  publicBaseUrl = '',
  webcodex = null,
  sessionMcp = null,
  autoBootstrap = null,
  autoBootstrapEnabled = true,
  openWorldHitl = true,
  strictPermissionGrants = true,
  builtinToolsEnabled = true,
  onToolEvent = () => {},
  requestToolPermission = null,
  requestUserElicitation = null,
  tunnelActive = null,
  standbyGrantsFile = '',
  standbyGrantTtlMs = DEFAULT_STANDBY_GRANT_TTL_MS,
  env = process.env,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (typeof gatewaySecret !== 'string' || gatewaySecret.trim().length < 16) {
    throw new Error('createNativeMcpGateway requires a gatewaySecret of at least 16 characters.');
  }
  const secret = gatewaySecret.trim();
  const resolvedStateFile = typeof oauthStateFile === 'string' && oauthStateFile.trim()
    ? resolve(oauthStateFile.trim())
    : '';

  const dcrClients = new Map(); // clientId -> { clientId, clientSecretHash, tokenEndpointAuthMethod, redirectUris, clientName }
  const authCodes = new Map(); // code -> { clientId, redirectUri, codeChallenge, expiresAt }
  const authorizeNonces = new Map(); // csrfToken -> { clientId, redirectUri, codeChallenge, expiresAt }
  const dcrRegisterTimestamps = new Map(); // rateKey -> number[]
  const authFailures = new Map(); // rateKey -> { count, windowStart, lockedUntil }
  const accessTokens = new Map(); // sha256(token) -> { clientId, expiresAt }
  const refreshTokens = new Map(); // sha256(token) -> { clientId, createdAt, expiresAt, graceUntil? }
  let bearerClientBound = false;
  const mcpSessions = new Map(); // mcpSessionId -> { createdAt, sseClients: Set<res>, lastSeenAt }
  // taskId -> { taskId, sessionId, sid, cwd, roots, mode, approvalMode, clientCapabilities, generation, signal }
  const activeTurns = new Map();

  function loadPersistedOAuthState() {
    if (!resolvedStateFile || !existsSync(resolvedStateFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(resolvedStateFile, 'utf8'));
      if (!isPlainObject(parsed)) return;
      const ts = now();
      if (parsed.bearerClientBound === true) bearerClientBound = true;
      if (Array.isArray(parsed.clients)) {
        for (const c of parsed.clients) {
          if (typeof c?.clientId === 'string' && Array.isArray(c?.redirectUris)) {
            const clientSecretHash = typeof c.clientSecretHash === 'string' && c.clientSecretHash.trim()
              ? c.clientSecretHash.trim()
              : null;
            const tokenEndpointAuthMethod = typeof c.tokenEndpointAuthMethod === 'string' && c.tokenEndpointAuthMethod.trim()
              ? c.tokenEndpointAuthMethod.trim()
              : (clientSecretHash ? 'client_secret_post' : 'none');
            dcrClients.set(c.clientId, {
              clientId: c.clientId,
              clientSecretHash,
              tokenEndpointAuthMethod,
              redirectUris: c.redirectUris.filter((u) => isAllowedRedirectUri(u)),
              clientName: typeof c.clientName === 'string' ? c.clientName.slice(0, 120) : 'Gemini Web Custom App',
            });
          }
        }
      }
      if (Array.isArray(parsed.accessTokens)) {
        for (const t of parsed.accessTokens) {
          if (typeof t?.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(t.tokenHash) && Number(t?.expiresAt) > ts) {
            accessTokens.set(t.tokenHash, {
              clientId: String(t.clientId || ''),
              expiresAt: Number(t.expiresAt),
            });
          }
        }
      }
      if (Array.isArray(parsed.refreshTokens)) {
        for (const rt of parsed.refreshTokens) {
          if (typeof rt?.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(rt.tokenHash)) {
            const createdAt = Number(rt.createdAt || ts);
            const expiresAt = Number.isFinite(Number(rt.expiresAt))
              ? Number(rt.expiresAt)
              : createdAt + REFRESH_TOKEN_TTL_MS;
            const graceUntil = Number.isFinite(Number(rt.graceUntil)) && Number(rt.graceUntil) > 0
              ? Number(rt.graceUntil)
              : null;
            const effectiveExpiry = graceUntil !== null ? Math.min(expiresAt, graceUntil) : expiresAt;
            if (effectiveExpiry > ts) {
              refreshTokens.set(rt.tokenHash, {
                clientId: String(rt.clientId || ''),
                createdAt,
                expiresAt,
                ...(graceUntil !== null ? { graceUntil } : {}),
              });
            }
          }
        }
      }
    } catch (err) {
      log({ event: 'native_mcp_oauth_state_load_failed', detail: String(err?.message || err) });
    }
  }

  function savePersistedOAuthState() {
    if (!resolvedStateFile) return;
    try {
      pruneExpiredAuth();
      mkdirSync(dirname(resolvedStateFile), { recursive: true, mode: 0o700 });
      const payload = {
        version: 1,
        updatedAt: now(),
        bearerClientBound,
        clients: [...dcrClients.values()],
        accessTokens: [...accessTokens.entries()].map(([tokenHash, rec]) => ({
          tokenHash,
          clientId: rec.clientId,
          expiresAt: rec.expiresAt,
        })),
        refreshTokens: [...refreshTokens.entries()].map(([tokenHash, rec]) => ({
          tokenHash,
          clientId: rec.clientId,
          createdAt: rec.createdAt || now(),
          expiresAt: rec.expiresAt || ((rec.createdAt || now()) + REFRESH_TOKEN_TTL_MS),
          ...(Number.isFinite(rec.graceUntil) ? { graceUntil: rec.graceUntil } : {}),
        })),
      };
      const tmpFile = `${resolvedStateFile}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
      writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      try { chmodSync(tmpFile, 0o600); } catch {}
      renameSync(tmpFile, resolvedStateFile);
      try { chmodSync(resolvedStateFile, 0o600); } catch {}
    } catch (err) {
      log({ event: 'native_mcp_oauth_state_save_failed', detail: String(err?.message || err) });
    }
  }

  function pruneExpiredAuth() {
    const ts = now();
    for (const [code, rec] of authCodes.entries()) {
      if (ts >= rec.expiresAt) authCodes.delete(code);
    }
    for (const [nonce, rec] of authorizeNonces.entries()) {
      if (ts >= rec.expiresAt) authorizeNonces.delete(nonce);
    }
    for (const [tokHash, rec] of accessTokens.entries()) {
      if (ts >= rec.expiresAt) accessTokens.delete(tokHash);
    }
    for (const [rtHash, rec] of refreshTokens.entries()) {
      const effectiveExpiry = Number.isFinite(rec.graceUntil)
        ? Math.min(rec.expiresAt, rec.graceUntil)
        : rec.expiresAt;
      if (!Number.isFinite(effectiveExpiry) || ts >= effectiveExpiry) refreshTokens.delete(rtHash);
    }
    for (const [key, failRec] of authFailures.entries()) {
      const windowExpired = ts - failRec.windowStart >= AUTH_FAIL_WINDOW_MS;
      const lockExpired = !failRec.lockedUntil || ts >= failRec.lockedUntil;
      if (windowExpired && lockExpired) authFailures.delete(key);
    }
    for (const [key, timestamps] of dcrRegisterTimestamps.entries()) {
      const fresh = timestamps.filter((t) => ts - t < DCR_RATE_WINDOW_MS);
      if (fresh.length === 0) dcrRegisterTimestamps.delete(key);
      else dcrRegisterTimestamps.set(key, fresh);
    }
  }

  function pruneMcpSessions({ reserveSlots = 0 } = {}) {
    const ts = now();
    for (const [sid, sess] of mcpSessions.entries()) {
      if (sess.sseClients.size === 0 && ts - (sess.lastSeenAt || sess.createdAt || 0) >= MCP_SESSION_IDLE_TTL_MS) {
        mcpSessions.delete(sid);
      }
    }
    const maxAllowed = Math.max(0, MAX_MCP_SESSIONS - reserveSlots);
    if (mcpSessions.size > maxAllowed) {
      const entries = [...mcpSessions.entries()].sort((a, b) => {
        const idleDiff = Number(a[1].sseClients.size > 0) - Number(b[1].sseClients.size > 0);
        if (idleDiff !== 0) return idleDiff;
        return (a[1].lastSeenAt || a[1].createdAt || 0) - (b[1].lastSeenAt || b[1].createdAt || 0);
      });
      for (const [sid, sess] of entries) {
        if (mcpSessions.size <= maxAllowed) break;
        for (const sseRes of sess.sseClients) {
          try { sseRes.end(); } catch {}
        }
        mcpSessions.delete(sid);
      }
    }
  }

  function rateLimitKey(req) {
    return String(req.socket?.remoteAddress || 'unknown').trim() || 'unknown';
  }

  function extractClientCredentials(req, params) {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Basic\s+/i.test(auth)) {
      try {
        const decoded = Buffer.from(auth.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx > 0) {
          return {
            clientId: decodeURIComponent(decoded.slice(0, idx)).trim(),
            clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
          };
        }
      } catch {}
    }
    return {
      clientId: String(params.client_id || '').trim(),
      clientSecret: typeof params.client_secret === 'string' ? params.client_secret : '',
    };
  }

  function hasActiveTokensForClient(clientId) {
    const ts = now();
    for (const rec of accessTokens.values()) {
      if (rec.clientId === clientId && ts < rec.expiresAt) return true;
    }
    for (const rec of refreshTokens.values()) {
      const effectiveExpiry = Number.isFinite(rec.graceUntil)
        ? Math.min(rec.expiresAt, rec.graceUntil)
        : rec.expiresAt;
      if (rec.clientId === clientId && Number.isFinite(effectiveExpiry) && ts < effectiveExpiry) return true;
    }
    return false;
  }

  function verifyTokenClient(req, params, expectedClientId, { allowMissingClientId = false } = {}) {
    const { clientId, clientSecret } = extractClientCredentials(req, params);
    if (clientId) {
      if (clientId !== expectedClientId) {
        return { ok: false, error: 'invalid_client', error_description: 'client_id must match the grant.' };
      }
    } else if (!allowMissingClientId) {
      return { ok: false, error: 'invalid_client', error_description: 'client_id is required.' };
    }
    const registered = expectedClientId ? dcrClients.get(expectedClientId) : null;
    if (
      registered
      && registered.tokenEndpointAuthMethod
      && registered.tokenEndpointAuthMethod !== 'none'
      && registered.clientSecretHash
    ) {
      if (!clientSecret || !safeTimingEqual(hashToken(clientSecret), registered.clientSecretHash)) {
        return { ok: false, error: 'invalid_client', error_description: 'Valid client_secret is required.' };
      }
    }
    return { ok: true, client: registered || null };
  }

  loadPersistedOAuthState();

  function authorizeBearer(req) {
    pruneExpiredAuth();
    const header = String(req.headers.authorization || '').trim();
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const candidate = m[1].trim();
    if (!candidate) return null;
    if (safeTimingEqual(candidate, secret)) return 'secret';
    const tokenRec = accessTokens.get(hashToken(candidate));
    if (tokenRec && now() < tokenRec.expiresAt) return 'oauth';
    return null;
  }

  // Local stdio mcp-bridge requests come directly over loopback with the local
  // 0600 gatewaySecret (never an OAuth token) and zero reverse-proxy headers.
  // Tailscale Funnel always injects forwarding headers and uses public Host.
  function isTrustedLocalBridgeRequest(req, authKind) {
    if (authKind !== 'secret') return false;
    if (String(req.headers['x-gwa-local-bridge'] || '').trim() !== '1') return false;
    if (
      req.headers['x-forwarded-for'] ||
      req.headers['x-forwarded-host'] ||
      req.headers['x-forwarded-proto'] ||
      req.headers.forwarded ||
      req.headers['tailscale-user-login']
    ) {
      return false;
    }
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    if (!hostHeader) return false;
    let hostname = hostHeader;
    try {
      hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    } catch {
      return false;
    }
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1' && hostname !== '[::1]') {
      return false;
    }
    const remote = String(req.socket?.remoteAddress || '').trim();
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      return false;
    }
    return true;
  }

  function broadcastToolsChanged() {
    const frame = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} })}\n\n`;
    for (const sess of mcpSessions.values()) {
      for (const sseRes of [...sess.sseClients]) {
        if (sseRes.writableEnded) sess.sseClients.delete(sseRes);
        else {
          try { sseRes.write(frame); } catch { sess.sseClients.delete(sseRes); }
        }
      }
    }
  }

  function registerActiveTurn(turnCtx) {
    if (!turnCtx?.taskId) return;
    activeTurns.set(turnCtx.taskId, {
      ...turnCtx,
      sid: shortSid(turnCtx.sessionId || turnCtx.taskId),
      registeredAt: now(),
    });
    broadcastToolsChanged();
  }

  function unregisterActiveTurn(taskId) {
    if (!taskId) return;
    if (activeTurns.delete(taskId)) {
      broadcastToolsChanged();
    }
  }

  function selectActiveTurn(callArgs = {}) {
    const turns = [...activeTurns.values()];
    if (turns.length === 0) return { turn: null, reason: 'no_active_turn' };
    if (turns.length === 1) return { turn: turns[0], reason: '' };
    const hint = String(callArgs?.session_id || callArgs?.sid || callArgs?.project || '').trim();
    if (hint) {
      const exact = turns.find(
        (t) => t.sessionId === hint || t.sid === hint || t.cwd === hint || (Array.isArray(t.roots) && t.roots.includes(hint)),
      );
      if (exact) return { turn: exact, reason: '' };
    }
    return { turn: null, reason: 'ambiguous_concurrent_turns' };
  }

  const resolvedStandbyGrantsFile = typeof standbyGrantsFile === 'string' && standbyGrantsFile.trim()
    ? resolve(standbyGrantsFile.trim())
    : '';

  // Turnless mutation admission. Fail-closed order: (1) an exact standby grant fingerprint
  // persisted from an in-turn "Allow for session" choice — funnel-exempt because the
  // public-tunnel caller IS the real Gemini server and the fingerprint bounds it to
  // commands a human pre-approved; (2) the explicit yolo killswitch — funnel-gated so a
  // stolen remote token never gets arbitrary confined execution. Everything else fails
  // closed with wording that names the active reason.
  async function admitTurnlessMutation({ name, args, cwd, roots, mcpMeta, desc: precomputedDesc = null }) {
    const funnelOn = typeof tunnelActive === 'function'
      ? Boolean(await tunnelActive())
      : false;
    const yolo = standbyYoloMode(env);

    const desc = precomputedDesc || describeToolCall({
      name,
      args,
      cwd,
      mcpServer: mcpMeta?.server || null,
      mcpTool: mcpMeta?.tool || null,
      readOnly: false,
      openWorldHint: mcpMeta?.openWorldHint === true,
    });

    // Only fingerprintable safe mutations may be pre-authorized; the shared grant-key
    // derivation already rejects chained shell text, dangerous binaries, open-world
    // tools, and deletes.
    const grantKey = computeStandbyGrantKey(
      { source: mcpMeta ? 'host_mcp' : 'native_mcp', name, kind: desc.kind, args, _meta: desc._meta, locations: desc.locations },
      { cwd, roots, strict: strictPermissionGrants },
    );

    if (grantKey && resolvedStandbyGrantsFile) {
      const grants = loadStandbyGrants(resolvedStandbyGrantsFile, { nowMs: now() });
      const rawLocationPaths = Array.isArray(desc.locations) && desc.locations.length > 0
        ? desc.locations.map((loc) => (typeof loc === 'string' ? loc : loc?.path))
        : [cwd];
      const canonicalLocationPaths = rawLocationPaths.map((p) => {
        const joined = resolvePermissionLocationPath(p, cwd);
        return joined ? canonicalPathForContainment(joined) : null;
      });
      if (canonicalLocationPaths.length > 0 && canonicalLocationPaths.every(Boolean)) {
        const hit = findMatchingStandbyGrant(grants, grantKey, { callPaths: canonicalLocationPaths, nowMs: now() });
        if (hit) {
          log(`standby grant admitted ${name} (${grantKey})`);
          return { allowed: true, reason: 'standby', desc, grantKey };
        }
      }
    }

    if (yolo && !funnelOn) {
      return { allowed: true, reason: 'yolo', desc };
    }

    if (funnelOn) {
      return {
        allowed: false,
        reason: 'funnel',
        text: `[No Active ACP Turn] Mutating tool "${name}" is blocked while the Tailscale funnel is active (only exact pre-approved fingerprints run over the public tunnel). Start an ACP turn in your host, or use read-only inspection tools.`,
      };
    }

    if (!grantKey) {
      return {
        allowed: false,
        reason: 'no_fingerprint',
        text: `[No Active ACP Turn] Mutating tool "${name}" has no standby authorization (only exact command fingerprints pre-approved in-turn are admitted without a turn). Start an ACP turn and choose "Allow for session" while it runs, or use read-only inspection tools.`,
      };
    }

    if (!resolvedStandbyGrantsFile) {
      return {
        allowed: false,
        reason: 'no_store',
        text: `[No Active ACP Turn] Mutating tool "${name}" has no standby grant store configured; turnless mutations stay blocked. Start an ACP turn in your host for live approval.`,
      };
    }

    return {
      allowed: false,
      reason: 'no_match',
      text: `[No Active ACP Turn] No standby authorization matches "${name}" (${grantKey}). Approve it once inside an ACP turn with "Allow for session" to store the fingerprint, or use read-only inspection tools.`,
    };
  }

  async function buildAdmittedToolsForContext(turn) {
    const cwd = turn?.cwd || process.cwd();
    const signal = turn?.signal;
    let wcTools = [];
    let useBuiltin = false;
    let projectTargets = [];

    if (webcodex) {
      try {
        projectTargets = typeof webcodex.resolveTargets === 'function'
          ? await webcodex.resolveTargets({ cwd, signal })
          : [];
        if (projectTargets.length <= 1) {
          const ctx = await webcodex.resolveContext({ cwd, signal, allowAutoStart: Boolean(turn) });
          if (Array.isArray(ctx?.tools)) wcTools = ctx.tools;
        }
      } catch {}
    }

    if (wcTools.length === 0 && builtinToolsEnabled) {
      useBuiltin = true;
      wcTools = [...BUILTIN_WORKSPACE_TOOL_SCHEMAS];
    }

    const hostTools = (turn?.sessionId && sessionMcp)
      ? await sessionMcp.listTools(turn.sessionId, { signal }).catch(() => [])
      : [];

    const interactive = [];
    if (!turn || turn.clientCapabilities?.planUpdates !== false) {
      interactive.push(UPDATE_PLAN_TOOL_SCHEMA);
    }
    if (turn?.clientCapabilities?.elicitationForm === true) {
      interactive.push(ASK_USER_TOOL_SCHEMA);
    }

    return {
      tools: [...wcTools, ...interactive, ...hostTools],
      useBuiltin,
      projectTargets,
    };
  }

  async function executeMcpToolCall(name, rawArgs, { localBridge = false } = {}) {
    const callArgs = isPlainObject(rawArgs) ? rawArgs : {};
    // Trusted local stdio mcp-bridge requests operate on their own local MCP host
    // plane and must not bind to, be blocked by, or emit events into an unrelated
    // active ACP turn running in another window.
    const { turn, reason } = localBridge
      ? { turn: null, reason: null }
      : selectActiveTurn(callArgs);
    if (!turn && reason === 'ambiguous_concurrent_turns') {
      const availableWorkspaces = [...new Set([...activeTurns.values()].flatMap((t) => [
        ...(typeof t.cwd === 'string' ? [t.cwd] : []),
        ...(Array.isArray(t.roots) ? t.roots : []),
      ]).filter((workspace) => typeof workspace === 'string' && workspace.trim()))];
      const availableNote = availableWorkspaces.length > 0
        ? ` Active workspaces: ${availableWorkspaces.join(', ')}.`
        : '';
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[Ambiguous concurrent sessions] Multiple ACP turns are active concurrently; pass \`"project":"<workspace cwd>"\` to disambiguate.${availableNote}`,
        }],
      };
    }

    const sessionId = turn?.sessionId || null;
    const taskId = turn?.taskId || null;
    const taskCwd = turn?.cwd || process.cwd();
    const taskRoots = turn?.roots || [taskCwd];
    const mode = turn?.mode || 'plan';
    const approvalMode = turn?.approvalMode || null;
    const signal = turn?.signal;
    const callId = `nmcp_${randomUUID().slice(0, 8)}`;

    const mcpMeta = (sessionId && sessionMcp && typeof sessionMcp.describeTool === 'function')
      ? sessionMcp.describeTool(sessionId, name)
      : null;
    const readOnly = mcpMeta ? mcpMeta.readOnlyHint === true : isReadOnlyWebCodexTool(name);

    if (turn && mode === 'plan' && !readOnly) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[Plan Mode Read-Only Gate] Tool "${name}" is blocked in plan mode. Use read-only inspection tools only.`,
        }],
      };
    }

    const { useBuiltin, projectTargets } = await buildAdmittedToolsForContext(turn);
    let callCwd = taskCwd;
    if (!mcpMeta && projectTargets.length > 1) {
      const explicitProject = typeof callArgs.project === 'string' ? callArgs.project.trim() : '';
      const picked = explicitProject
        ? selectWebCodexTarget(projectTargets, explicitProject)
        : selectProjectTargetFromCallArgs(callArgs, taskCwd, projectTargets);
      if (!picked.target) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[Project target ${picked.reason}] Name one worktree with "project". Available: ${projectTargets.map((t) => t.gitRoot).join(', ')}`,
          }],
        };
      }
      callCwd = picked.target.gitRoot;
    }

    const desc = describeToolCall({
      name,
      args: callArgs,
      cwd: callCwd,
      mcpServer: mcpMeta?.server || null,
      mcpTool: mcpMeta?.tool || null,
      readOnly,
      openWorldHint: mcpMeta?.openWorldHint === true,
    });

    // Turnless mutating calls: local stdio mcp-bridge requests (direct loopback +
    // local gatewaySecret + no proxy headers) are isolated from active ACP turns
    // and owned by the local MCP host's own confirmation UI. All other turnless
    // calls still require standby authorization or the funnel-gated yolo killswitch.
    let turnlessStandby = false;
    if (!turn && !readOnly && !localBridge) {
      const admission = await admitTurnlessMutation({
        name,
        args: callArgs,
        cwd: callCwd,
        roots: taskRoots,
        mcpMeta,
        desc,
      });
      if (!admission.allowed) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: admission.text,
          }],
        };
      }
      turnlessStandby = true;
    }

    const turnlessAdmitted = (!turn && localBridge) || turnlessStandby;

    if (taskId) {
      onToolEvent(taskId, {
        type: 'tool_start',
        source: mcpMeta ? 'host_mcp' : 'native_mcp',
        callId,
        name,
        args: callArgs,
        kind: desc.kind,
        title: desc.title,
        ...(desc.locations ? { locations: desc.locations } : {}),
        ...(desc._meta ? { _meta: desc._meta } : {}),
      });
    }

    let execRes;
    try {
      if (name === 'update_plan') {
        const entries = normalizeAcpPlanEntries(callArgs.entries);
        if (entries.length === 0) {
          execRes = { isError: true, output: 'update_plan requires a non-empty `entries` array.' };
        } else {
          if (taskId) onToolEvent(taskId, { type: 'plan_update', entries });
          execRes = { isError: false, output: `Updated session plan (${entries.length} step(s)).` };
        }
      } else if (name === 'ask_user') {
        if (!taskId || turn?.clientCapabilities?.elicitationForm !== true || typeof requestUserElicitation !== 'function') {
          execRes = { isError: true, output: 'ACP form elicitation is not available on this turn; ask in plain text.' };
        } else {
          const ans = await requestUserElicitation(taskId, { callId, sessionId: sessionId || taskId, args: callArgs, signal });
          execRes = ans.action === 'accept'
            ? { isError: false, output: JSON.stringify({ action: 'accept', answers: ans.content || {} }) }
            : { isError: false, output: `User ${ans.action}ed the input form.` };
        }
      } else {
        if (!readOnly && !turnlessAdmitted) {
          if (!approvalMode || !taskId || typeof requestToolPermission !== 'function') {
            execRes = {
              isError: true,
              output: `[Permission denied] Mutating tool "${name}" requires an active ACP approval channel.`,
            };
          } else {
            const forceOpenWorldHitl = Boolean(mcpMeta?.openWorldHint === true && openWorldHitl);
            const canAutoApproveEdit = strictPermissionGrants
              ? (
                  desc.kind === 'edit' &&
                  !hasNonEditMutationOp(callArgs) &&
                  areLocationsWithinRoots(desc.locations, { cwd: callCwd, roots: taskRoots })
                )
              : ['edit', 'delete', 'move'].includes(desc.kind);
            const needsApproval = mcpMeta
              ? (approvalMode !== 'yolo' || forceOpenWorldHitl)
              : (approvalMode === 'default' || (approvalMode === 'auto-edit' && !canAutoApproveEdit));
            if (needsApproval) {
              const allowed = await requestToolPermission(taskId, {
                callId,
                name,
                args: callArgs,
                kind: desc.kind,
                title: desc.title,
                locations: desc.locations,
                _meta: desc._meta,
                source: mcpMeta ? 'host_mcp' : 'native_mcp',
                signal,
              });
              if (!allowed) {
                execRes = {
                  isError: true,
                  output: `[Permission denied] The host did not approve "${name}". The tool did not run.`,
                };
              }
            }
          }
        }

        if (!execRes) {
          if (mcpMeta) {
            execRes = await sessionMcp.callTool(sessionId, name, callArgs, { signal });
          } else if (useBuiltin && BUILTIN_WORKSPACE_TOOL_NAMES.has(name)) {
            execRes = await executeBuiltinWorkspaceTool(name, callArgs, { cwd: callCwd, roots: taskRoots, signal });
          } else if (webcodex) {
            execRes = await webcodex.callTool(name, callArgs, { cwd: callCwd, signal });
          } else {
            execRes = { isError: true, output: `Tool "${name}" is unavailable.` };
          }
        }
      }
    } catch (err) {
      execRes = { isError: true, output: `Tool execution failed: ${err?.message || String(err)}` };
    }

    const rawText = String(execRes?.output ?? '');
    if (taskId) {
      onToolEvent(taskId, {
        type: 'tool_end',
        source: mcpMeta ? 'host_mcp' : 'native_mcp',
        callId,
        name,
        isError: Boolean(execRes?.isError),
        summary: rawText.slice(0, 600),
      });
    }

    let finalOutput = rawText;
    if (turn && autoBootstrap) {
      const boot = prependAutoBootstrapIfClaimed({
        tracker: autoBootstrap,
        enabled: autoBootstrapEnabled,
        sessionId: sessionId || taskId,
        cwd: callCwd,
        roots: taskRoots,
        projectTargets,
        generation: turn.generation || '0:r0',
        formattedBatch: rawText,
      });
      finalOutput = boot.output;
    }

    const content = [{ type: 'text', text: turnlessStandby ? `[Standby Grant admitted, no live ACP turn]\n${finalOutput}` : finalOutput }];
    if (Array.isArray(execRes?.images)) {
      for (const img of execRes.images.slice(0, 4)) {
        if (img?.dataBase64 && img?.mimeType) {
          content.push({ type: 'image', data: img.dataBase64, mimeType: img.mimeType });
        }
      }
    }
    return {
      isError: Boolean(execRes?.isError),
      content,
    };
  }

  async function handleMcpRpcMessage(msg, mcpSessionId, { localBridge = false } = {}) {
    if (!isPlainObject(msg) || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 message' } };
    }
    if (msg.id === undefined) return null; // notification

    const { id, method, params = {} } = msg;
    if (method === 'initialize') {
      const requestedVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const negotiatedVer = requestedVer === LEGACY_MCP_PROTOCOL_VERSION
        ? LEGACY_MCP_PROTOCOL_VERSION
        : NATIVE_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVer,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: `${PACKAGE_NAME}-native-mcp`, version: PACKAGE_VERSION },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      const { turn } = selectActiveTurn({});
      const { tools } = await buildAdmittedToolsForContext(turn);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description || '',
            inputSchema: isPlainObject(t.inputSchema) ? t.inputSchema : { type: 'object', properties: {} },
            ...(isPlainObject(t.annotations) ? { annotations: t.annotations } : {}),
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires a tool name.' } };
      }
      if (mcpSessionId && mcpSessions.has(mcpSessionId)) {
        mcpSessions.get(mcpSessionId).lastSeenAt = now();
      }
      const result = await executeMcpToolCall(toolName, params?.arguments, { localBridge });
      return { jsonrpc: '2.0', id, result };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port || 80}`);
    const { pathname, searchParams } = url;
    const issuer = resolvePublicIssuer(req, url, publicBaseUrl);

    try {
      // Hard isolation guarantee: this gateway physically has zero /internal/* routes!
      if (pathname.startsWith('/internal/') || pathname === '/ws/extension') {
        sendJson(res, 404, { ok: false, code: 'ERR_NOT_FOUND', detail: 'Not found.' });
        return;
      }

      if (pathname === '/healthz' && req.method === 'GET') {
        pruneExpiredAuth();
        pruneMcpSessions();
        sendJson(res, 200, {
          ok: true,
          service: `${PACKAGE_NAME}-native-mcp`,
          version: PACKAGE_VERSION,
          mcpSessions: mcpSessions.size,
          authorizedTokens: accessTokens.size,
          activeTurns: activeTurns.size,
        });
        return;
      }

      if (
        (pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp')
        && req.method === 'GET'
      ) {
        sendJson(res, 200, {
          resource: `${issuer}/mcp`,
          authorization_servers: [issuer],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      if (pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
        sendJson(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          registration_endpoint: `${issuer}/oauth/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      if (pathname === '/oauth/register' && req.method === 'POST') {
        pruneExpiredAuth();
        const ts = now();
        const rlKey = rateLimitKey(req);
        const recent = (dcrRegisterTimestamps.get(rlKey) || []).filter((t) => ts - t < DCR_RATE_WINDOW_MS);
        if (recent.length >= DCR_RATE_MAX_REQUESTS) {
          const retryAfterSec = Math.max(1, Math.ceil((recent[0] + DCR_RATE_WINDOW_MS - ts) / 1000));
          sendJson(
            res,
            429,
            { error: 'too_many_requests', error_description: 'Too many client registration requests. Try again later.' },
            { 'Retry-After': String(retryAfterSec) },
          );
          return;
        }
        recent.push(ts);
        dcrRegisterTimestamps.set(rlKey, recent);

        const input = JSON.parse((await readRawBody(req)) || '{}');
        const redirectUris = Array.isArray(input?.redirect_uris)
          ? input.redirect_uris.filter((u) => isAllowedRedirectUri(u))
          : [];
        if (redirectUris.length === 0) {
          sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one HTTPS or loopback redirect_uri is required.' });
          return;
        }
        if (dcrClients.size >= MAX_DCR_CLIENTS) {
          let evicted = false;
          for (const cid of dcrClients.keys()) {
            if (!hasActiveTokensForClient(cid)) {
              dcrClients.delete(cid);
              evicted = true;
              break;
            }
          }
          if (!evicted && dcrClients.size >= MAX_DCR_CLIENTS) {
            sendJson(res, 429, { error: 'too_many_clients', error_description: `Maximum of ${MAX_DCR_CLIENTS} registered OAuth clients reached.` });
            return;
          }
        }
        const tokenEndpointAuthMethod = typeof input.token_endpoint_auth_method === 'string' && input.token_endpoint_auth_method.trim()
          ? input.token_endpoint_auth_method.trim()
          : 'none';
        const clientId = `gwa_client_${randomUUID().replaceAll('-', '')}`;
        const clientSecret = tokenEndpointAuthMethod !== 'none'
          ? randomBytes(24).toString('base64url')
          : null;
        const clientName = typeof input.client_name === 'string' ? input.client_name.slice(0, 120) : 'Gemini Web Custom App';
        dcrClients.set(clientId, {
          clientId,
          clientSecretHash: clientSecret ? hashToken(clientSecret) : null,
          tokenEndpointAuthMethod,
          redirectUris,
          clientName,
        });
        savePersistedOAuthState();
        sendJson(res, 201, {
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: tokenEndpointAuthMethod,
        });
        return;
      }

      if (pathname === '/oauth/authorize' && (req.method === 'GET' || req.method === 'POST')) {
        pruneExpiredAuth();
        const params = req.method === 'POST'
          ? parseFormOrJsonBody(await readRawBody(req), req.headers['content-type'] || '')
          : Object.fromEntries(searchParams.entries());
        const clientId = String(params.client_id || '').trim();
        const redirectUri = String(params.redirect_uri || '').trim();
        const state = String(params.state || '');
        const codeChallenge = String(params.code_challenge || '').trim();
        const challengeMethod = String(params.code_challenge_method || 'S256').trim();

        if (!clientId || !isAllowedRedirectUri(redirectUri) || !codeChallenge || challengeMethod !== 'S256') {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'client_id, HTTPS/loopback redirect_uri, and S256 code_challenge are required.',
          });
          return;
        }
        const registered = dcrClients.get(clientId);
        if (registered && !registered.redirectUris.includes(redirectUri)) {
          sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uri does not match registered client.' });
          return;
        }

        if (req.method === 'GET') {
          while (authorizeNonces.size >= MAX_AUTHORIZE_NONCES) {
            const oldestKey = authorizeNonces.keys().next().value;
            if (oldestKey === undefined) break;
            authorizeNonces.delete(oldestKey);
          }
          const csrfToken = randomBytes(24).toString('base64url');
          authorizeNonces.set(csrfToken, {
            clientId,
            redirectUri,
            codeChallenge,
            expiresAt: now() + AUTHORIZE_NONCE_TTL_MS,
          });
          const html = [
            '<!doctype html><html><head><meta charset="utf-8"><title>Authorize Gemini Web ACP</title></head>',
            '<body style="font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:0 16px">',
            `<h2>Authorize ${escapeHtml(PACKAGE_NAME)} Native MCP</h2>`,
            '<p>Enter your local Native MCP passcode (stored in <code>native-mcp-secret.txt</code>) to authorize this Custom App:</p>',
            '<form method="POST" action="/oauth/authorize">',
            `<input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">`,
            `<input type="hidden" name="client_id" value="${escapeHtml(clientId)}">`,
            `<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">`,
            `<input type="hidden" name="state" value="${escapeHtml(state)}">`,
            `<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">`,
            '<input type="hidden" name="code_challenge_method" value="S256">',
            '<input type="password" name="passcode" placeholder="Local MCP passcode" required style="width:100%;padding:8px;margin-bottom:12px">',
            '<button type="submit" style="padding:8px 16px">Approve</button>',
            '</form></body></html>',
          ].join('');
          sendHtml(res, 200, html);
          return;
        }

        const ts = now();
        const rlKey = rateLimitKey(req);
        const failRec = authFailures.get(rlKey);
        if (failRec?.lockedUntil && ts < failRec.lockedUntil) {
          const retryAfterSec = Math.max(1, Math.ceil((failRec.lockedUntil - ts) / 1000));
          res.writeHead(429, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'Retry-After': String(retryAfterSec),
          });
          res.end('<!doctype html><html><body><h3>Too many failed attempts. Try again later.</h3></body></html>');
          return;
        }

        const csrfToken = String(params.csrf_token || '').trim();
        const nonceRec = csrfToken ? authorizeNonces.get(csrfToken) : null;
        if (csrfToken) authorizeNonces.delete(csrfToken);
        if (
          !nonceRec
          || ts >= nonceRec.expiresAt
          || nonceRec.clientId !== clientId
          || nonceRec.redirectUri !== redirectUri
          || nonceRec.codeChallenge !== codeChallenge
        ) {
          sendHtml(res, 403, '<!doctype html><html><body><h3>Invalid or expired authorization session.</h3></body></html>');
          return;
        }

        const passcode = String(params.passcode || '').trim();
        if (!safeTimingEqual(passcode, secret)) {
          const current = (!failRec || ts - failRec.windowStart >= AUTH_FAIL_WINDOW_MS)
            ? { count: 0, windowStart: ts, lockedUntil: 0 }
            : failRec;
          current.count += 1;
          if (current.count >= AUTH_FAIL_MAX_ATTEMPTS) {
            current.lockedUntil = ts + AUTH_FAIL_LOCKOUT_MS;
            authFailures.set(rlKey, current);
            const retryAfterSec = Math.max(1, Math.ceil(AUTH_FAIL_LOCKOUT_MS / 1000));
            res.writeHead(429, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Frame-Options': 'DENY',
              'Retry-After': String(retryAfterSec),
            });
            res.end('<!doctype html><html><body><h3>Too many failed attempts. Try again later.</h3></body></html>');
            return;
          }
          authFailures.set(rlKey, current);
          sendHtml(res, 403, '<!doctype html><html><body><h3>Invalid passcode.</h3></body></html>');
          return;
        }
        authFailures.delete(rlKey);

        const code = randomBytes(32).toString('base64url');
        authCodes.set(code, {
          clientId,
          redirectUri,
          codeChallenge,
          expiresAt: ts + AUTH_CODE_TTL_MS,
        });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (pathname === '/oauth/token' && req.method === 'POST') {
        pruneExpiredAuth();
        const params = parseFormOrJsonBody(await readRawBody(req), req.headers['content-type'] || '');
        const grantType = String(params.grant_type || '').trim();

        if (grantType === 'authorization_code') {
          const code = String(params.code || '').trim();
          const verifier = String(params.code_verifier || '').trim();
          const redirectUri = String(params.redirect_uri || '').trim();
          const record = authCodes.get(code);
          authCodes.delete(code); // strictly single-use
          if (!record || now() >= record.expiresAt) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' });
            return;
          }
          const clientCheck = verifyTokenClient(req, params, record.clientId, { allowMissingClientId: true });
          if (!clientCheck.ok) {
            sendJson(res, 401, { error: clientCheck.error, error_description: clientCheck.error_description });
            return;
          }
          if (!redirectUri || redirectUri !== record.redirectUri) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch.' });
            return;
          }
          if (!verifier || !safeTimingEqual(base64UrlSha256(verifier), record.codeChallenge)) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed.' });
            return;
          }
          const ts = now();
          const accessToken = `gwa_at_${randomBytes(32).toString('base64url')}`;
          const refreshToken = `gwa_rt_${randomBytes(32).toString('base64url')}`;
          accessTokens.set(hashToken(accessToken), { clientId: record.clientId, expiresAt: ts + ACCESS_TOKEN_TTL_MS });
          refreshTokens.set(hashToken(refreshToken), {
            clientId: record.clientId,
            createdAt: ts,
            expiresAt: ts + REFRESH_TOKEN_TTL_MS,
          });
          savePersistedOAuthState();
          sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
            refresh_token: refreshToken,
            scope: 'mcp:tools',
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const ts = now();
          const rt = String(params.refresh_token || '').trim();
          const oldHash = hashToken(rt);
          const rec = rt ? refreshTokens.get(oldHash) : null;
          const effectiveExpiry = rec && Number.isFinite(rec.graceUntil)
            ? Math.min(rec.expiresAt, rec.graceUntil)
            : rec?.expiresAt;
          if (!rec || !Number.isFinite(effectiveExpiry) || ts >= effectiveExpiry) {
            if (rt) refreshTokens.delete(oldHash);
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Unknown or expired refresh_token.' });
            return;
          }
          const clientCheck = verifyTokenClient(req, params, rec.clientId, { allowMissingClientId: true });
          if (!clientCheck.ok) {
            sendJson(res, 401, { error: clientCheck.error, error_description: clientCheck.error_description });
            return;
          }
          // Smooth rotation: keep the previous token hash valid only until its
          // original graceUntil (zero plaintext persisted, never extended).
          const nextGraceUntil = Number.isFinite(rec.graceUntil)
            ? rec.graceUntil
            : Math.min(rec.expiresAt, ts + REFRESH_TOKEN_GRACE_MS);
          refreshTokens.set(oldHash, {
            clientId: rec.clientId,
            createdAt: rec.createdAt,
            expiresAt: rec.expiresAt,
            graceUntil: nextGraceUntil,
          });
          const accessToken = `gwa_at_${randomBytes(32).toString('base64url')}`;
          const nextRefreshToken = `gwa_rt_${randomBytes(32).toString('base64url')}`;
          accessTokens.set(hashToken(accessToken), { clientId: rec.clientId, expiresAt: ts + ACCESS_TOKEN_TTL_MS });
          refreshTokens.set(hashToken(nextRefreshToken), {
            clientId: rec.clientId,
            createdAt: ts,
            expiresAt: ts + REFRESH_TOKEN_TTL_MS,
          });
          savePersistedOAuthState();
          sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
            refresh_token: nextRefreshToken,
            scope: 'mcp:tools',
          });
          return;
        }

        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      if (pathname === '/mcp') {
        const authKind = authorizeBearer(req);
        if (!authKind) {
          sendJson(
            res,
            401,
            { error: 'unauthorized', error_description: 'Valid OAuth 2.1 or Bearer token required.' },
            { 'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` },
          );
          return;
        }
        const localBridge = isTrustedLocalBridgeRequest(req, authKind);

        const headerSid = String(req.headers['mcp-session-id'] || '').trim();

        if (req.method === 'DELETE') {
          if (headerSid && mcpSessions.has(headerSid)) {
            const sess = mcpSessions.get(headerSid);
            for (const sseRes of sess.sseClients) {
              if (!sseRes.writableEnded) sseRes.end();
            }
            mcpSessions.delete(headerSid);
          }
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === 'GET') {
          const sid = headerSid || randomUUID();
          if (!mcpSessions.has(sid)) {
            pruneMcpSessions({ reserveSlots: 1 });
            mcpSessions.set(sid, { createdAt: now(), lastSeenAt: now(), sseClients: new Set() });
          } else {
            mcpSessions.get(sid).lastSeenAt = now();
          }
          const sess = mcpSessions.get(sid);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'Mcp-Session-Id': sid,
          });
          res.write(': connected\n\n');
          sess.sseClients.add(res);
          req.on('close', () => { sess.sseClients.delete(res); });
          return;
        }

        if (req.method === 'POST') {
          const parsed = JSON.parse((await readRawBody(req)) || '{}');
          const isBatch = Array.isArray(parsed);
          const messages = isBatch ? parsed : [parsed];
          const isInit = messages.some((m) => isPlainObject(m) && m.method === 'initialize');
          if (isInit && !bearerClientBound && accessTokens.size === 0) {
            bearerClientBound = true;
            savePersistedOAuthState();
          }
          let sid = headerSid;
          if (isInit && !sid) {
            sid = randomUUID();
            pruneMcpSessions({ reserveSlots: 1 });
            mcpSessions.set(sid, { createdAt: now(), lastSeenAt: now(), sseClients: new Set() });
          } else if (sid && !mcpSessions.has(sid)) {
            pruneMcpSessions({ reserveSlots: 1 });
            mcpSessions.set(sid, { createdAt: now(), lastSeenAt: now(), sseClients: new Set() });
          } else if (sid && mcpSessions.has(sid)) {
            mcpSessions.get(sid).lastSeenAt = now();
          }
          const responses = [];
          for (const msg of messages) {
            const out = await handleMcpRpcMessage(msg, sid, { localBridge });
            if (out !== null) responses.push(out);
          }
          const extraHeaders = sid ? { 'Mcp-Session-Id': sid } : {};
          if (responses.length === 0) {
            res.writeHead(202, extraHeaders);
            res.end();
            return;
          }
          sendJson(res, 200, isBatch ? responses : responses[0], extraHeaders);
          return;
        }

        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      sendJson(res, 404, { ok: false, code: 'ERR_NOT_FOUND', detail: 'Not found.' });
    } catch (error) {
      log({ event: 'native_mcp_http_error', pathname, detail: String(error?.message || error) });
      const status = error instanceof SyntaxError ? 400 : (error instanceof WebAcpError ? error.status : 500);
      sendJson(res, status, { ok: false, detail: String(error?.message || error) });
    }
  });

  async function inProcessFetch(input, init = {}) {
    const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const parsed = new URL(target, `http://${host}:${port || 18770}`);
    const method = (init.method || 'GET').toUpperCase();
    const rawHeaders = {};
    if (init.headers) {
      const entries = init.headers instanceof Headers
        ? init.headers.entries()
        : (Array.isArray(init.headers) ? init.headers : Object.entries(init.headers));
      for (const [k, v] of entries) rawHeaders[String(k).toLowerCase()] = String(v);
    }
    if (!rawHeaders.host) rawHeaders.host = parsed.host;

    const reqStream = new PassThrough();
    reqStream.method = method;
    reqStream.url = `${parsed.pathname}${parsed.search}`;
    reqStream.headers = rawHeaders;
    reqStream.socket = init.socket ?? { remoteAddress: '127.0.0.1' };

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
    fetch: inProcessFetch,
    registerActiveTurn,
    unregisterActiveTurn,
    broadcastToolsChanged,
    hasAuthorizedClients() {
      pruneExpiredAuth();
      pruneMcpSessions();
      return accessTokens.size > 0 || refreshTokens.size > 0 || mcpSessions.size > 0 || bearerClientBound;
    },
    status() {
      pruneExpiredAuth();
      pruneMcpSessions();
      const addr = server.listening ? server.address() : null;
      return {
        listening: Boolean(server.listening),
        port: typeof addr === 'object' && addr ? addr.port : port,
        mcpSessions: mcpSessions.size,
        authorizedTokens: accessTokens.size,
        refreshTokens: refreshTokens.size,
        bearerClientBound,
        activeTurns: activeTurns.size,
      };
    },
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, resolveListen);
      });
      return { server, port: server.address().port };
    },
    async close() {
      for (const sess of mcpSessions.values()) {
        for (const sseRes of sess.sseClients) {
          try { sseRes.end(); } catch {}
        }
      }
      mcpSessions.clear();
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolveClose) => server.close(resolveClose));
      }
    },
  };
}
