import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isPlainObject } from './constants.mjs';
import { computeSessionPermissionGrantKey } from './harness.mjs';

// Turnless (standby) mutation authorization for the native MCP gateway.
//
// Threat model: with no active ACP turn there is no live host approval channel, so a
// mutating tool call can only be admitted by prior, explicit human consent. Grants are
// derived from the exact session-scope fingerprints a human already approved in-turn
// ("Allow for session"), persisted with an expiry, and honored only while the Tailscale
// funnel is OFF (a leaked remote OAuth token must never replay mutating commands).
// A separate explicit env killswitch (standbyYoloMode) admits any confined mutation for
// purely local setups; it is documented as trading the prompt-injection surface for UX.

export const STANDBY_GRANTS_SCHEMA_VERSION = 1;
export const DEFAULT_STANDBY_GRANT_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_STANDBY_GRANTS = 128;

export function standbyGrantsPath(env = process.env) {
  return (typeof env?.GEMINI_WEB_ACP_STANDBY_GRANTS_FILE === 'string' && env.GEMINI_WEB_ACP_STANDBY_GRANTS_FILE.trim())
    ? env.GEMINI_WEB_ACP_STANDBY_GRANTS_FILE.trim()
    : '';
}

// Explicit env killswitch: admits ANY workspace-confined mutating tool call without a
// turn and without a stored grant. Opt-in only (values: 'yolo'). Everything else is off.
export function standbyYoloMode(env = process.env) {
  const raw = String(env?.GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS || '').trim().toLowerCase();
  return raw === 'yolo';
}

function normalizeRootList(rawRoots) {
  if (!Array.isArray(rawRoots)) return [];
  const out = [];
  for (const root of rawRoots) {
    if (typeof root !== 'string' || !root.trim() || !isAbsolute(root.trim())) continue;
    const real = resolve(root.trim());
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

function rootCoversPath(root, targetPath) {
  const normalized = root.endsWith('/') ? root.slice(0, -1) : root;
  return targetPath === normalized || targetPath.startsWith(`${normalized}/`);
}

export function isPathWithinStandbyRoots(roots, targetPath) {
  if (!Array.isArray(roots) || roots.length === 0 || typeof targetPath !== 'string' || !targetPath) return false;
  const target = resolve(targetPath);
  return roots.some((root) => rootCoversPath(root, target));
}

// Persistence format (0600 file inside the runtime state dir):
// { schemaVersion, grants: [{ grantKey, roots: [abs], grantedAt, expiresAt }] }
export function loadStandbyGrants(file, { nowMs = Date.now() } = {}) {
  if (typeof file !== 'string' || !file.trim() || !existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || parsed.schemaVersion !== STANDBY_GRANTS_SCHEMA_VERSION) return [];
    if (!Array.isArray(parsed.grants)) return [];
    return parsed.grants
      .filter((g) => isPlainObject(g)
        && typeof g.grantKey === 'string' && g.grantKey.trim()
        && Array.isArray(g.roots) && g.roots.length > 0
        && Number.isFinite(g.expiresAt) && g.expiresAt > nowMs)
      .map((g) => ({ grantKey: g.grantKey, roots: normalizeRootList(g.roots), expiresAt: g.expiresAt }))
      .filter((g) => g.roots.length > 0);
  } catch {
    return [];
  }
}

export function saveStandbyGrants(file, grants, { nowMs = Date.now() } = {}) {
  if (typeof file !== 'string' || !file.trim()) return false;
  const live = Array.isArray(grants) ? grants : [];
  const payload = {
    schemaVersion: STANDBY_GRANTS_SCHEMA_VERSION,
    grants: live
      .filter((g) => isPlainObject(g)
        && typeof g.grantKey === 'string' && g.grantKey.trim()
        && Array.isArray(g.roots) && g.roots.length > 0
        && Number.isFinite(g.expiresAt) && g.expiresAt > nowMs)
      .slice(-MAX_STANDBY_GRANTS),
  };
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

export function pruneExpiredStandbyGrants(grants, { nowMs = Date.now() } = {}) {
  return (Array.isArray(grants) ? grants : []).filter((g) => Number.isFinite(g?.expiresAt) && g.expiresAt > nowMs);
}

// Derive the same fingerprint the in-turn "Allow for session" flow stores. Returns null
// whenever the event is not a safely fingerprintable session-scope grant (dangerous
// binaries, chained shell text, open-world tools, deletes -> all rejected upstream).
export function computeStandbyGrantKey(evt, { cwd = null, roots = [], strict = true } = {}) {
  return computeSessionPermissionGrantKey(evt, { cwd, roots, strict });
}

export function findMatchingStandbyGrant(grants, grantKey, { callPath = null, nowMs = Date.now() } = {}) {
  if (typeof grantKey !== 'string' || !grantKey.trim()) return null;
  const live = pruneExpiredStandbyGrants(grants, { nowMs });
  for (const grant of live) {
    if (grant.grantKey !== grantKey) continue;
    if (callPath && !isPathWithinStandbyRoots(grant.roots, callPath)) continue;
    return grant;
  }
  return null;
}
