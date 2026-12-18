import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
import { PassThrough } from 'node:stream';
import { classifyCliInvocation, ensureCliExecutable, isCliEntryPoint } from '../../src/cli.mjs';
import { defaultBridgeConfigPath, ensureToken, extensionDir, syncExtensionBootstrapFile, tokenPath } from '../../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../../src/daemon.mjs';
import { TaskStore } from '../../src/store.mjs';
import { ExtensionWsHub } from '../../src/ws-hub.mjs';
import {
  ManagedBrowserController,
  buildChromiumLaunchArgs,
  buildMacOpenBackgroundArgs,
  detectChromiumTarget,
  isExtensionInstalledInProfile,
  matchesManagedBrowserProcessInfo,
  readProfileSingletonLockPid,
  recoverManagedBrowserProcess,
  resolveMacAppBundlePath,
  verifyManagedBrowserProcess,
} from '../../src/browser.mjs';

const CLI_SOURCE = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const CFT_SUFFIX = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

test('native approval script is removed and never injected or referenced by background worker', () => {
  const manifest = JSON.parse(readFileSync(join(extensionDir(), 'manifest.json'), 'utf8'));
  const background = readFileSync(join(extensionDir(), 'background.js'), 'utf8');
  assert.equal(existsSync(join(extensionDir(), 'auto-allow.js')), false);
  assert.ok(manifest.content_scripts.every((script) => !script.js.includes('auto-allow.js')));
  assert.ok(!background.includes("'auto-allow.js'"));
  assert.ok(!background.includes('AA_EVENT'));
});

test('a live non-browser SingletonLock PID is never treated as a managed browser', () => {
  const profile = mkdtempSync(join(tmpdir(), 'gwa-lock-owner-'));
  try {
    symlinkSync(`host-${process.pid}`, join(profile, 'SingletonLock'));
    assert.equal(verifyManagedBrowserProcess(null, profile).alive, false);
    assert.equal(verifyManagedBrowserProcess({ pid: process.pid, profileDir: `${profile}-other`, executable: process.execPath }, profile).alive, false);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('matchesManagedBrowserProcessInfo enforces executable, exact user-data-dir boundary, pgid, and main-process rules', () => {
  const exe = '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const profile = '/Users/test/runtime data/browser-slots/default';
  const meta = { pid: 4242, pgid: 4242, profileDir: profile, executable: exe };
  const mainCmd = `${exe} --user-data-dir=${profile} --no-first-run https://gemini.google.com/app`;

  assert.equal(matchesManagedBrowserProcessInfo(meta, { pid: 4242, pgid: 4242, command: mainCmd }, profile), true);
  // Prefix collision (--user-data-dir=/.../default-other) must fail closed
  assert.equal(
    matchesManagedBrowserProcessInfo(meta, {
      pid: 4242,
      pgid: 4242,
      command: `${exe} --user-data-dir=${profile}-other --no-first-run`,
    }, profile),
    false,
  );
  // Renderer / GPU helper child process with --type= must never be mistaken for main browser process
  assert.equal(
    matchesManagedBrowserProcessInfo(meta, {
      pid: 4242,
      pgid: 4242,
      command: `${mainCmd} --type=renderer`,
    }, profile),
    false,
  );
  // Mismatched PGID, executable, PID, or profileDirOverride must fail closed
  assert.equal(matchesManagedBrowserProcessInfo({ ...meta, pgid: 9999 }, { pid: 4242, pgid: 4242, command: mainCmd }, profile), false);
  assert.equal(matchesManagedBrowserProcessInfo({ ...meta, executable: `${exe}-other` }, { pid: 4242, pgid: 4242, command: mainCmd }, profile), false);
  assert.equal(matchesManagedBrowserProcessInfo(meta, { pid: 4243, pgid: 4242, command: mainCmd }, profile), false);
  assert.equal(matchesManagedBrowserProcessInfo(meta, { pid: 4242, pgid: 4242, command: mainCmd }, `${profile}-2`), false);
});

test('process identity requires the recorded executable, profile, and process group via live ps probe', async (t) => {
  const psProbe = spawnSync('ps', ['-p', String(process.pid), '-o', 'pid='], { encoding: 'utf8' });
  if (psProbe.status !== 0) {
    t.skip('/bin/ps process table inspection blocked by OS sandbox');
    return;
  }
  const profile = mkdtempSync(join(tmpdir(), 'gwa identity '));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profile}`], { stdio: 'ignore', detached: true });
  try {
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const meta = { pid: child.pid, pgid: child.pid, profileDir: profile, executable: process.execPath };
    assert.equal(verifyManagedBrowserProcess(meta, profile).alive, true);
    assert.equal(verifyManagedBrowserProcess({ ...meta, pgid: child.pid + 1 }, profile).alive, false);
    assert.equal(verifyManagedBrowserProcess({ ...meta, executable: `${process.execPath}-other` }, profile).alive, false);
    assert.equal(verifyManagedBrowserProcess({ ...meta, profileDir: `${profile}-other` }, profile).alive, false);
  } finally {
    if (child.pid) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    }
    rmSync(profile, { recursive: true, force: true });
  }
});

test('stop preserves metadata when a live profile lock has an unverified owner', () => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-stop-owner-'));
  try {
    const profile = join(state, 'browser-slots', 'default');
    mkdirSync(profile, { recursive: true });
    symlinkSync(`host-${process.pid}`, join(profile, 'SingletonLock'));
    const metaPath = join(state, 'browser-slots', 'default.proc.json');
    const metadata = JSON.stringify({ pid: process.pid, profileDir: profile, executable: '/not-a-browser' });
    writeFileSync(metaPath, metadata);
    const controller = new ManagedBrowserController({ env: { GEMINI_WEB_ACP_DIR: state } });
    assert.throws(() => controller.launch(), { code: 'ERR_BROWSER_OWNERSHIP' });
    assert.throws(() => controller.stop(), { code: 'ERR_BROWSER_OWNERSHIP' });
    assert.equal(readFileSync(metaPath, 'utf8'), metadata);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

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
  const fakeRoot = mkdtempSync(join(tmpdir(), 'gwa-mac-apps-'));
  const stateDir = join(fakeRoot, 'state');
  const appsDir = join(fakeRoot, 'Applications');
  try {
    const makeFakeApp = (relExec) => {
      const full = join(appsDir, relExec);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      return full;
    };
    const fakeEdge = makeFakeApp('Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    const fakeChrome = makeFakeApp('Google Chrome.app/Contents/MacOS/Google Chrome');

    const env = { GEMINI_WEB_ACP_DIR: stateDir };
    const target = detectChromiumTarget(env, { platform: 'darwin', appRoots: [appsDir] });
    // Branded Chrome ignores --load-extension, so it is only the last resort.
    assert.equal(target?.appName, 'Microsoft Edge');
    assert.equal(target?.supportsUnpackedExtension, true);
    assert.equal(target?.executable, fakeEdge);

    const forced = detectChromiumTarget({ ...env, GEMINI_WEB_ACP_BROWSER: 'chrome' }, { platform: 'darwin', appRoots: [appsDir] });
    assert.equal(forced?.appName, 'Google Chrome');
    assert.equal(forced?.supportsUnpackedExtension, false);
    assert.equal(forced?.executable, fakeChrome);
    assert.equal(forced.executable.endsWith('Google Chrome'), true);
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('browser discovery reports Chrome for Testing distinctly from branded Chrome', () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), 'gwa-mac-cft-'));
  const stateDir = join(fakeRoot, 'state');
  const appsDir = join(fakeRoot, 'Applications');
  try {
    const fakeCft = join(appsDir, CFT_SUFFIX);
    mkdirSync(join(fakeCft, '..'), { recursive: true });
    writeFileSync(fakeCft, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const target = detectChromiumTarget({ GEMINI_WEB_ACP_DIR: stateDir }, { platform: 'darwin', appRoots: [appsDir] });
    assert.equal(target?.appName, 'Google Chrome for Testing');
    assert.equal(target?.supportsUnpackedExtension, true);
    assert.equal(target.executable.endsWith(CFT_SUFFIX), true);
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('browser discovery on Linux prefers PATH unpacked-capable Chromium and falls back to google-chrome', () => {
  const fakeBin = mkdtempSync(join(tmpdir(), 'gwa-linux-bins-'));
  try {
    const fakeChromium = join(fakeBin, 'chromium');
    const fakeChrome = join(fakeBin, 'google-chrome');
    writeFileSync(fakeChromium, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(fakeChrome, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const autoTarget = detectChromiumTarget({ PATH: fakeBin }, { platform: 'linux' });
    assert.equal(autoTarget?.appName, 'Chromium');
    assert.equal(autoTarget?.supportsUnpackedExtension, true);
    assert.equal(autoTarget?.executable, fakeChromium);

    const forcedChrome = detectChromiumTarget(
      { PATH: fakeBin, GEMINI_WEB_ACP_BROWSER: 'chrome' },
      { platform: 'linux' },
    );
    assert.equal(forcedChrome?.appName, 'Google Chrome');
    assert.equal(forcedChrome?.supportsUnpackedExtension, false);
    assert.equal(forcedChrome?.executable, fakeChrome);

    rmSync(fakeChromium);
    const fallbackChrome = detectChromiumTarget({ PATH: fakeBin }, { platform: 'linux' });
    assert.equal(fallbackChrome?.appName, 'Google Chrome');
    assert.equal(fallbackChrome?.supportsUnpackedExtension, false);
    assert.ok(fallbackChrome?.extensionLoadWarning);
  } finally {
    rmSync(fakeBin, { recursive: true, force: true });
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
    assert.equal(st.running, false);
    assert.equal(st.shouldReplaceWithUnpacked, false);

    writeFileSync(join(profileDir, 'Default', 'Preferences'), '{"name":"Gemini Web ACP Bridge"}');
    assert.equal(isExtensionInstalledInProfile(profileDir), true);
    assert.equal(ctrl.status().shouldReplaceWithUnpacked, false);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('buildChromiumLaunchArgs always bypasses system proxies for loopback WebSocket traffic and disables C++ window occlusion throttling cleanly', () => {
  const unpackedArgs = buildChromiumLaunchArgs({
    profileDir: '/tmp/gwa-p',
    extDir: '/tmp/gwa-ext',
    supportsUnpackedExtension: true,
  });
  assert.ok(unpackedArgs.includes('--proxy-bypass-list=127.0.0.1;localhost;<-loopback>'));
  assert.ok(unpackedArgs.includes('--disable-extensions-except=/tmp/gwa-ext'));
  assert.ok(unpackedArgs.includes('--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling'));

  const brandedArgs = buildChromiumLaunchArgs({
    profileDir: '/tmp/gwa-p',
    extDir: '/tmp/gwa-ext',
    supportsUnpackedExtension: false,
  });
  assert.ok(brandedArgs.includes('--proxy-bypass-list=127.0.0.1;localhost;<-loopback>'));
  assert.ok(brandedArgs.includes('--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling'));
  assert.ok(!brandedArgs.some((a) => a.startsWith('--disable-extensions-except=')));
});

test('manifest hides bridge-config.json, token files enforce 0600 permissions, and daemon/ws reject cross-origin web pages', async () => {
  const manifest = JSON.parse(readFileSync(join(extensionDir(), 'manifest.json'), 'utf8'));
  const exposedResources = (manifest.web_accessible_resources || []).flatMap((entry) => entry.resources || []);
  assert.equal(exposedResources.includes('bridge-config.json'), false, 'bridge-config.json must never be web-accessible');

  const state = mkdtempSync(join(tmpdir(), 'gwa-sec-perms-'));
  try {
    const env = { GEMINI_WEB_ACP_DIR: state };
    const tokFile = tokenPath(env);
    const tok = ensureToken(tokFile);
    const bridgeFile = syncExtensionBootstrapFile({ env, token: tok });
    assert.equal(statSync(state).mode & 0o777, 0o700);
    assert.equal(statSync(tokFile).mode & 0o777, 0o600);
    assert.equal(statSync(bridgeFile).mode & 0o777, 0o600);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }

  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 's'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({ token, store, wsHub });
  const endpoint = await listenWithSandboxFallback(daemon);
  try {
    const authHeaders = { Authorization: `Bearer ${token}` };
    const cliOk = await endpoint.fetchImpl(`${endpoint.url}/internal/sessions`, { headers: authHeaders });
    assert.equal(cliOk.status, 200);

    const extOk = await endpoint.fetchImpl(`${endpoint.url}/internal/sessions`, {
      headers: { ...authHeaders, Origin: 'chrome-extension://foidobpepgmibjegoimcknmcjpinkkhi' },
    });
    assert.equal(extOk.status, 200);

    const evilWeb = await endpoint.fetchImpl(`${endpoint.url}/internal/sessions`, {
      headers: { ...authHeaders, Origin: 'https://evil.example' },
    });
    assert.equal(evilWeb.status, 403);

    // WebSocket /ws/extension upgrade with web page Origin must also fail closed with 403
    const sock = new PassThrough();
    let rawUpgradeResp = '';
    sock.on('data', (chunk) => { rawUpgradeResp += chunk.toString('utf8'); });
    daemon.server.emit('upgrade', {
      url: `/ws/extension?token=${token}`,
      headers: {
        origin: 'https://evil.example',
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': Buffer.from('1234567890123456').toString('base64'),
      },
    }, sock);
    assert.match(rawUpgradeResp, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await endpoint.close();
    store.close();
  }
});

test('a PID-less record is re-adopted only for the exact managed profile and executable', () => {
  const profile = mkdtempSync(join(tmpdir(), 'gwa-recover-'));
  try {
    symlinkSync(`host-${process.pid}`, join(profile, 'SingletonLock'));
    const exe = '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    const fakeInspect = (pid) => ({
      pid,
      pgid: pid,
      command: `${exe} --user-data-dir=${profile} --no-first-run`,
    });
    const meta = { pid: null, pgid: null, profileDir: profile, executable: exe };
    const recovered = recoverManagedBrowserProcess(meta, profile, { inspect: fakeInspect });
    assert.equal(recovered.alive, true);
    assert.equal(recovered.pid, process.pid);
    assert.equal(recovered.recovered, true);

    // A different executable, a different profile, a renderer helper, or a foreign lock never matches.
    assert.equal(recoverManagedBrowserProcess({ ...meta, executable: `${exe}-other` }, profile, { inspect: fakeInspect }).alive, false);
    assert.equal(recoverManagedBrowserProcess(meta, `${profile}-other`, { inspect: fakeInspect }).alive, false);
    assert.equal(recoverManagedBrowserProcess({ ...meta, profileDir: `${profile}-other` }, profile, { inspect: fakeInspect }).alive, false);
    assert.equal(
      recoverManagedBrowserProcess(meta, profile, {
        inspect: (pid) => ({ pid, pgid: pid, command: `${exe} --user-data-dir=${profile} --type=renderer` }),
      }).alive,
      false,
    );
    assert.equal(recoverManagedBrowserProcess(null, profile, { inspect: fakeInspect }).alive, false);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a second daemon exits before opening SQLite when this package already serves the port', async (t) => {
  const { createServer } = await import('node:http');
  const state = mkdtempSync(join(tmpdir(), 'gwa-single-'));
  const foreign = createServer((req, res) => {
    const ours = req.url === '/internal/health';
    res.writeHead(ours ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ours ? { ok: true, service: 'gemini-web-acp', pid: 4242 } : { ok: false }));
  });
  try {
    try {
      await new Promise((resolveListen, rejectListen) => {
        foreign.once('error', rejectListen);
        foreign.listen(0, '127.0.0.1', resolveListen);
      });
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip(`TCP loopback listen blocked: ${err.code}`);
        return;
      }
      throw err;
    }
    const { port } = foreign.address();
    writeFileSync(join(state, 'loopback-id.txt'), `${'a'.repeat(64)}\n`, { mode: 0o600 });
    const { startDaemon } = await import('../../src/daemon.mjs');
    const started = await startDaemon({
      GEMINI_WEB_ACP_DIR: state,
      GEMINI_WEB_ACP_PORT: String(port),
    });
    assert.equal(started, null);
    assert.equal(existsSync(join(state, 'tasks.sqlite3')), false);
  } finally {
    if (foreign.listening) await new Promise((resolveClose) => foreign.close(resolveClose));
    rmSync(state, { recursive: true, force: true });
  }
});

test('macOS background launch resolves .app bundle paths and builds open -g -n arguments without -j NSApp hide or focus stealing', () => {
  assert.equal(
    resolveMacAppBundlePath('/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    '/Applications/Google Chrome for Testing.app',
  );
  assert.equal(
    resolveMacAppBundlePath('/Users/test/Library/Caches/ms-playwright/chromium-1200/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    '/Users/test/Library/Caches/ms-playwright/chromium-1200/chrome-mac-arm64/Google Chrome for Testing.app',
  );
  // Non-bundle binaries (Linux/Windows or synthetic test scripts) return null so direct spawn is used.
  assert.equal(resolveMacAppBundlePath('/tmp/fake-cft'), null);
  assert.equal(resolveMacAppBundlePath(''), null);

  const args = buildMacOpenBackgroundArgs({
    appBundlePath: '/Applications/Microsoft Edge.app',
    chromiumArgs: ['--user-data-dir=/Users/test/p', '--no-first-run'],
  });
  assert.equal(args.includes('-j'), false, 'must never pass -j ([NSApp hide:] freezes Blink rAF=0)');
  assert.deepEqual(args, [
    '-g',
    '-n',
    '-a',
    '/Applications/Microsoft Edge.app',
    '--args',
    '--user-data-dir=/Users/test/p',
    '--no-first-run',
  ]);
});

test('fast /internal/health probe skips slow subprocess probes via X-Gwa-Fast-Health and ?fast=1', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'f'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  let slowProbeCalls = 0;
  const slowWebcodex = {
    async probeStatus() {
      slowProbeCalls += 1;
      await new Promise((r) => setTimeout(r, 3_200));
      return { connected: false };
    },
  };
  const daemon = createDaemonServer({ token, store, wsHub, webcodex: slowWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);
  try {
    const fastStart = Date.now();
    for (const [suffix, extraHeaders] of [
      ['', { 'X-Gwa-Fast-Health': '1' }],
      ['?fast=1', {}],
    ]) {
      const fastRes = await endpoint.fetchImpl(`${endpoint.url}/internal/health${suffix}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...extraHeaders,
        },
      });
      assert.equal(fastRes.status, 200);
      const fastBody = await fastRes.json();
      assert.equal(fastBody.service, 'gemini-web-acp');
      assert.equal(fastBody.fast, true);
    }
    assert.equal(slowProbeCalls, 0);
    assert.ok(Date.now() - fastStart < 1_000);
  } finally {
    await endpoint.close();
    store.close();
  }
});

test('stop-daemon diagnoses token-mismatched gemini-web-acp instances instead of mislabeling them foreign', async (t) => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'f'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({ token, store, wsHub });
  const endpoint = await listenWithSandboxFallback(daemon);
  const state = mkdtempSync(join(tmpdir(), 'gwa-token-mismatch-'));
  try {
    if (endpoint.transport !== 'tcp') {
      t.skip('TCP loopback listen blocked by sandbox for subprocess CLI check');
      return;
    }

    const boundPort = new URL(endpoint.url).port;
    writeFileSync(join(state, 'loopback-id.txt'), `${'0'.repeat(64)}\n`, { mode: 0o600 });
    const child = spawn(process.execPath, ['--no-warnings', CLI_SOURCE, 'stop-daemon'], {
      env: {
        ...process.env,
        GEMINI_WEB_ACP_DIR: state,
        GEMINI_WEB_ACP_PORT: String(boundPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += String(c); });
    const exitCode = await new Promise((resolveExit) => child.on('close', resolveExit));
    assert.equal(exitCode, 1);
    assert.match(stderr, /different state directory or token/);
    assert.match(stderr, /did not stop it/);
  } finally {
    await endpoint.close();
    store.close();
    rmSync(state, { recursive: true, force: true });
  }
});
