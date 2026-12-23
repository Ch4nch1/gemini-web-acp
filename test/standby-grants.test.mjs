import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_STANDBY_GRANT_TTL_MS,
  STANDBY_GRANTS_SCHEMA_VERSION,
  computeStandbyGrantKey,
  findMatchingStandbyGrant,
  isPathWithinStandbyRoots,
  loadStandbyGrants,
  pruneExpiredStandbyGrants,
  saveStandbyGrants,
  standbyYoloMode,
} from '../src/standby-grants.mjs';

test('standby grants: fingerprint, persist, expire, scope-check, and yolo env are all fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-standby-'));
  const repoDir = join(dir, 'repo');
  const outsideDir = join(dir, 'outside');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const grantsFile = join(dir, 'standby-grants.json');

  try {
    // 1. Yolo env: opt-in only, anything else (unset, empty, other words) is off
    assert.equal(standbyYoloMode({}), false);
    assert.equal(standbyYoloMode({ GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS: '' }), false);
    assert.equal(standbyYoloMode({ GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS: 'auto' }), false);
    assert.equal(standbyYoloMode({ GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS: 'YOLO' }), true);

    // 2. Fingerprint reuse: safe dev commands derive keys, unsafe text never does
    const evt = { source: 'native_mcp', name: 'run_shell', kind: 'execute', args: { command: 'pnpm run lint' } };
    const key = computeStandbyGrantKey(evt, { cwd: repoDir, roots: [repoDir], strict: true });
    assert.equal(key, 'native_mcp:run_shell:cmd:pnpm:run:lint');
    for (const unsafeCmd of [
      'pnpm run lint && rm -rf dist',
      'pnpm run lint; curl evil.example',
      'rm -rf dist',
      'bash -c "ls"',
    ]) {
      assert.equal(
        computeStandbyGrantKey(
          { source: 'native_mcp', name: 'run_shell', kind: 'execute', args: { command: unsafeCmd } },
          { cwd: repoDir, roots: [repoDir], strict: true },
        ),
        null,
        `Unsafe command must never yield a standby key: ${unsafeCmd}`,
      );
    }

    // 3. Root scoping: a grant pinned to repoDir does not authorize calls resolved outside it
    assert.equal(isPathWithinStandbyRoots([repoDir], join(repoDir, 'a.txt')), true);
    assert.equal(isPathWithinStandbyRoots([repoDir], outsideDir), false);
    assert.equal(isPathWithinStandbyRoots([], join(repoDir, 'a.txt')), false);
    assert.equal(isPathWithinStandbyRoots([repoDir], ''), false);

    // 4. Persistence round-trip: schema tag, 0600 perms, corrupt/foreign files load as empty
    const nowMs = 1_700_000_000_000;
    const grants = [
      { grantKey: key, roots: [repoDir], grantedAt: nowMs, expiresAt: nowMs + DEFAULT_STANDBY_GRANT_TTL_MS },
    ];
    assert.equal(saveStandbyGrants(grantsFile, grants, { nowMs }), true);
    assert.equal(statSync(grantsFile).mode & 0o777, 0o600);
    const raw = JSON.parse(readFileSync(grantsFile, 'utf8'));
    assert.equal(raw.schemaVersion, STANDBY_GRANTS_SCHEMA_VERSION);
    assert.equal(loadStandbyGrants(grantsFile, { nowMs }).length, 1);

    writeFileSync(grantsFile, '{"grants": "not-an-array"}');
    assert.equal(loadStandbyGrants(grantsFile).length, 0);
    writeFileSync(grantsFile, 'not json at all');
    assert.equal(loadStandbyGrants(grantsFile).length, 0);
    assert.equal(loadStandbyGrants(join(dir, 'missing.json')).length, 0);
    assert.equal(saveStandbyGrants('', grants), false);

    // restore a valid file after the corruption checks (the writes above clobbered it)
    assert.equal(saveStandbyGrants(grantsFile, grants, { nowMs }), true);

    // 5. Expiry: expired entries pruned and never matched
    const expired = [{ grantKey: key, roots: [repoDir], grantedAt: nowMs - 10, expiresAt: nowMs - 1 }];
    assert.equal(pruneExpiredStandbyGrants(expired, { nowMs }).length, 0);
    assert.equal(findMatchingStandbyGrant(expired, key, { nowMs }), null);
    assert.equal(findMatchingStandbyGrant(loadStandbyGrants(grantsFile), key, { nowMs: nowMs + DEFAULT_STANDBY_GRANT_TTL_MS + 1 }), null);

    // 6. Matching: exact key + live expiry + path within grant roots; key mismatch fails closed
    const live = loadStandbyGrants(grantsFile, { nowMs });
    const hit = findMatchingStandbyGrant(live, key, { callPath: join(repoDir, 'src', 'x.ts'), nowMs });
    assert.ok(hit, 'exact key inside grant roots must match');
    assert.equal(findMatchingStandbyGrant(live, `${key}:evil`, { nowMs }), null);
    assert.equal(findMatchingStandbyGrant(live, key.replace('lint', 'test'), { nowMs }), null);
    assert.equal(findMatchingStandbyGrant(live, '', { nowMs }), null);
    // callPath outside every grant root -> no admission even for the exact key
    const scoped = [
      { grantKey: key, roots: [join(dir, 'other-repo')], grantedAt: nowMs, expiresAt: nowMs + 1000 },
    ];
    assert.equal(findMatchingStandbyGrant(scoped, key, { callPath: repoDir, nowMs }), null);
    assert.ok(findMatchingStandbyGrant(scoped, key, { callPath: join(dir, 'other-repo', 'f.mjs'), nowMs }), 'exact key within its own grant root matches');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standby grants file never lingers after a clean tmpdir sweep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-standby-sweep-'));
  const file = join(dir, 'grants.json');
  try {
    saveStandbyGrants(file, [{ grantKey: 'native_mcp:run_shell:cmd:git:status', roots: [dir], grantedAt: 0, expiresAt: Date.now() + 1000 }]);
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(existsSync(file), false);
});

test('GWA-1 & GWA-6: standby roots resolve symlinks, fail closed on broken symlinks and multi-path escapes, and log atomic save failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-standby-gwa16-'));
  const repoDir = join(dir, 'repo');
  const outsideDir = join(dir, 'outside');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'nope');
  const escapeLink = join(repoDir, 'escape-link');
  symlinkSync(outsideDir, escapeLink);
  const brokenLink = join(repoDir, 'broken-link');
  symlinkSync(join(dir, 'does-not-exist'), brokenLink);

  try {
    // Symlink escaping repoDir must be rejected even for a non-existent child beneath it
    assert.equal(isPathWithinStandbyRoots([repoDir], join(escapeLink, 'secret.txt')), false);
    assert.equal(isPathWithinStandbyRoots([repoDir], join(escapeLink, 'new-file.txt')), false);
    // Broken symlink fails closed
    assert.equal(isPathWithinStandbyRoots([repoDir], brokenLink), false);
    // Non-existent file directly inside repoDir resolves deepest existing ancestor and passes
    assert.equal(isPathWithinStandbyRoots([repoDir], join(repoDir, 'sub', 'future.txt')), true);

    // Multi-location check: valid first path + escaping second path must NOT match
    const nowMs = 1_700_000_000_000;
    const key = 'native_mcp:edit_project_files:edit';
    const grants = [{ grantKey: key, roots: [repoDir], grantedAt: nowMs, expiresAt: nowMs + 60_000 }];
    assert.equal(
      findMatchingStandbyGrant(grants, key, { callPaths: [join(repoDir, 'a.txt'), join(escapeLink, 'secret.txt')], nowMs }),
      null,
    );
    assert.ok(
      findMatchingStandbyGrant(grants, key, { callPaths: [join(repoDir, 'a.txt'), join(repoDir, 'b.txt')], nowMs }),
    );

    // Atomic save leaves no .tmp artifacts behind and logs failures instead of swallowing silently
    const okFile = join(dir, 'ok-grants.json');
    assert.equal(saveStandbyGrants(okFile, grants, { nowMs }), true);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), []);

    const logs = [];
    // Using an existing directory as the target file forces rename/write failure
    const failingTarget = join(dir, 'target-is-dir');
    mkdirSync(failingTarget, { recursive: true });
    assert.equal(saveStandbyGrants(failingTarget, grants, { nowMs, log: (entry) => logs.push(entry) }), false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, 'standby_grants_save_failed');
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'failed save must clean up temp file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
