import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { classifyCliInvocation, ensureCliExecutable, isCliEntryPoint } from '../../src/cli.mjs';
import { defaultBridgeConfigPath, extensionDir, syncExtensionBootstrapFile } from '../../src/constants.mjs';
import {
  ManagedBrowserController,
  buildChromiumLaunchArgs,
  detectChromiumTarget,
  isExtensionInstalledInProfile,
  readProfileSingletonLockPid,
} from '../../src/browser.mjs';

const CLI_SOURCE = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const CFT_SUFFIX = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

test('symlinked launch resolves to the CLI entry point', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-entry-'));
  const link = join(dir, 'gemini-web-acp');
  try {
    symlinkSync(CLI_SOURCE, link);
    assert.equal(isCliEntryPoint(link), true);
    assert.equal(isCliEntryPoint('/bin/sh'), false);
    assert.equal(isCliEntryPoint(''), false);
    assert.equal(isCliEntryPoint(undefined), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyCliInvocation recognizes stop-daemon and restart-daemon', () => {
  assert.equal(classifyCliInvocation(['stop-daemon']).mode, 'stop-daemon');
  assert.equal(classifyCliInvocation(['restart-daemon']).mode, 'restart-daemon');
});

test('syncExtensionBootstrapFile isolates bridge-config.json inside custom GEMINI_WEB_ACP_DIR', () => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-bcfg-'));
  const repoBridgePath = join(extensionDir(), 'bridge-config.json');
  const beforeRepoBridge = existsSync(repoBridgePath) ? readFileSync(repoBridgePath, 'utf8') : null;
  try {
    const env = { GEMINI_WEB_ACP_DIR: state, GEMINI_WEB_ACP_PORT: '19991' };
    assert.equal(defaultBridgeConfigPath(env), join(state, 'bridge-config.json'));
    const written = syncExtensionBootstrapFile({ env, token: 't'.repeat(64) });
    assert.equal(written, join(state, 'bridge-config.json'));
    const parsed = JSON.parse(readFileSync(written, 'utf8'));
    assert.equal(parsed.wsUrl, 'ws://127.0.0.1:19991/ws/extension');

    const afterRepoBridge = existsSync(repoBridgePath) ? readFileSync(repoBridgePath, 'utf8') : null;
    assert.equal(afterRepoBridge, beforeRepoBridge);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('stop-daemon and restart-daemon refuse to touch a port owned by a non-gemini-web-acp process', async (t) => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-stop-guard-'));
  const foreignServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'unrelated-local-service' }));
  });
  try {
    try {
      await new Promise((resolveListen, rejectListen) => {
        foreignServer.once('error', rejectListen);
        foreignServer.listen(0, '127.0.0.1', resolveListen);
      });
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip('TCP loopback listen blocked by sandbox');
        return;
      }
      throw err;
    }

    const { port } = foreignServer.address();
    writeFileSync(join(state, 'loopback-id.txt'), `${'a'.repeat(64)}\n`);

    for (const subcommand of ['stop-daemon', 'restart-daemon']) {
      const child = spawn(process.execPath, ['--no-warnings', CLI_SOURCE, subcommand], {
        env: {
          ...process.env,
          GEMINI_WEB_ACP_DIR: state,
          GEMINI_WEB_ACP_PORT: String(port),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stderr = '';
      child.stderr.on('data', (c) => { stderr += String(c); });
      const exitCode = await new Promise((resolveExit) => child.on('close', resolveExit));

      assert.equal(exitCode, 1);
      assert.match(stderr, /not a gemini-web-acp daemon/);
      assert.match(stderr, /did not stop it/);
      assert.equal(foreignServer.listening, true);
    }
  } finally {
    if (foreignServer.listening) {
      await new Promise((r) => foreignServer.close(r));
    }
    rmSync(state, { recursive: true, force: true });
  }
});

test('ensureCliExecutable adds the execute bit that T3 requires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-exec-'));
  const copy = join(dir, 'cli.mjs');
  try {
    copyFileSync(CLI_SOURCE, copy);
    chmodSync(copy, 0o644);
    const result = ensureCliExecutable(copy);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.notEqual(statSync(copy).mode & 0o111, 0);

    const again = ensureCliExecutable(copy);
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser discovery prefers an unpacked-capable build over branded Chrome', () => {
  const target = detectChromiumTarget();
  if (target === null) return;
  // Branded Chrome ignores --load-extension, so it is only the last resort.
  assert.notEqual(target.appName, 'Google Chrome');

  const forced = detectChromiumTarget({ ...process.env, GEMINI_WEB_ACP_BROWSER: 'chrome' });
  assert.equal(forced?.appName, 'Google Chrome');
  assert.equal(forced.executable.endsWith('Google Chrome'), true);
});

test('browser discovery reports Chrome for Testing distinctly from branded Chrome', () => {
  const target = detectChromiumTarget();
  if (target?.appName === 'Google Chrome for Testing') {
    assert.equal(target.executable.endsWith(CFT_SUFFIX), true);
  }
});

test('SingletonLock and extensionless branded Chrome upgrade flag are detected cleanly', () => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-bstate-'));
  try {
    const profileDir = join(state, 'browser-slots', 'default');
    mkdirSync(join(profileDir, 'Default'), { recursive: true });
    symlinkSync(`mac.local-${process.pid}`, join(profileDir, 'SingletonLock'));

    assert.equal(readProfileSingletonLockPid(profileDir), process.pid);
    assert.equal(isExtensionInstalledInProfile(profileDir), false);

    writeFileSync(
      join(state, 'browser-slots', 'default.proc.json'),
      JSON.stringify({
        pid: process.pid,
        profileDir,
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      }),
    );

    const fakeCft = join(state, 'fake-cft');
    writeFileSync(fakeCft, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const ctrl = new ManagedBrowserController({
      env: {
        GEMINI_WEB_ACP_DIR: state,
        GEMINI_WEB_ACP_BROWSER_BIN: fakeCft,
      },
    });
    const st = ctrl.status();
    assert.equal(st.running, true);
    assert.equal(st.shouldReplaceWithUnpacked, true);

    writeFileSync(join(profileDir, 'Default', 'Preferences'), '{"name":"Gemini Web ACP Bridge"}');
    assert.equal(isExtensionInstalledInProfile(profileDir), true);
    assert.equal(ctrl.status().shouldReplaceWithUnpacked, false);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('buildChromiumLaunchArgs always bypasses system proxies for loopback WebSocket traffic', () => {
  const unpackedArgs = buildChromiumLaunchArgs({
    profileDir: '/tmp/gwa-p',
    extDir: '/tmp/gwa-ext',
    supportsUnpackedExtension: true,
  });
  assert.ok(unpackedArgs.includes('--proxy-bypass-list=127.0.0.1;localhost;<-loopback>'));
  assert.ok(unpackedArgs.includes('--disable-extensions-except=/tmp/gwa-ext'));

  const brandedArgs = buildChromiumLaunchArgs({
    profileDir: '/tmp/gwa-p',
    extDir: '/tmp/gwa-ext',
    supportsUnpackedExtension: false,
  });
  assert.ok(brandedArgs.includes('--proxy-bypass-list=127.0.0.1;localhost;<-loopback>'));
  assert.ok(!brandedArgs.some((a) => a.startsWith('--disable-extensions-except=')));
});
