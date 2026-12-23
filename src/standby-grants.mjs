import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { isPlainObject } from './constants.mjs';
import { canonicalPathForContainment, computeSessionPermissionGrantKey } from './harness.mjs';

// Turnless (standby) mutation authorization for the native MCP gateway.
//
// Threat model: with no active ACP turn there is no live host approval channel, so a
// mutating tool call can only be admitted by prior, explicit human consent. Grants are
// derived from the exact session-scope fingerprints a human already approved in-turn
// ("Allow for session") and persisted with an expiry. In `native-mcp-gateway.mjs`,
// exact pre-approved standby grant fingerprints remain funnel-exempt (bounded strictly
// to commands a human pre-approved), while the separate opt-in env killswitch
// (`standbyYoloMode`) is funnel-gated and only admits confined mutations when the
// Tailscale funnel is OFF (preventing a leaked remote OAuth token from gaining arbitrary
// confined execution).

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
    const real = canonicalPathForContainment(root.trim());
    if (real && !out.includes(real)) out.push(real);
  }
  return out;
}

function rootCoversPath(root, targetPath) {
  const normalized = root.endsWith('/') ? root.slice(0, -1) : root;
  return targetPath === normalized || targetPath.startsWith(`${normalized}/`);
}

export function isPathWithinStandbyRoots(roots, targetPath) {
  if (!Array.isArray(roots) || roots.length === 0 || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const target = canonicalPathForContainment(targetPath);
  if (!target) return false;
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim() || !isAbsolute(root.trim())) continue;
    const canonicalRoot = canonicalPathForContainment(root.trim());
    if (canonicalRoot && rootCoversPath(canonicalRoot, target)) return true;
  }
  return false;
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

export function saveStandbyGrants(file, grants, { nowMs = Date.now(), log = null } = {}) {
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
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
    return true;
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    const detail = String(err?.message || err);
    if (typeof log === 'function') {
      log({ event: 'standby_grants_save_failed', file, detail });
    } else {
      console.error(`[gemini-web-acp] Failed to save standby grants to ${file}: ${detail}`);
    }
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

export function findMatchingStandbyGrant(grants, grantKey, { callPath = null, callPaths = null, nowMs = Date.now() } = {}) {
  if (typeof grantKey !== 'string' || !grantKey.trim()) return null;
  const live = pruneExpiredStandbyGrants(grants, { nowMs });
  const pathsToCheck = Array.isArray(callPaths)
    ? callPaths
    : (callPath ? [callPath] : []);
  for (const grant of live) {
    if (grant.grantKey !== grantKey) continue;
    if (pathsToCheck.length > 0 && !pathsToCheck.every((p) => isPathWithinStandbyRoots(grant.roots, p))) continue;
    return grant;
  }
  return null;
}
