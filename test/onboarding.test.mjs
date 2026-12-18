import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildReleaseBundle } from '../scripts/build-release.mjs';
import { detectChromiumTarget } from '../src/browser.mjs';
import { classifyCliInvocation, resolveIncludeMacApp } from '../src/cli.mjs';
import {
  checkNodeVersion,
  copyTextToClipboard,
  findInstalledManagedCft,
  formatDaemonOfflineMessage,
  formatDoctorReport,
  formatMacMcpShimCommand,
  installChromeForTesting,
  isInsideMacTccFolder,
  managedCftRootDir,
  relativeCftExecutable,
  resolveCftPlatform,
  runDoctor,
  writeNodePinnedLauncher,
} from '../src/onboarding.mjs';

test('checkNodeVersion enforces Node.js >= 24 with actionable upgrade hint', () => {
  const pass = checkNodeVersion('24.22.1');
  assert.equal(pass.ok, true);
  assert.equal(pass.major, 24);
  assert.equal(pass.hint, null);

  const fail = checkNodeVersion('v22.14.0');
  assert.equal(fail.ok, false);
  assert.equal(fail.major, 22);
  assert.match(fail.hint, /Node\.js >= 24/);
  assert.match(fail.hint, /brew install node@24/);
});

test('classifyCliInvocation recognizes init, doctor, and install-browser subcommands', () => {
  assert.deepEqual(classifyCliInvocation(['doctor', '--json']), { mode: 'doctor', args: ['--json'] });
  assert.deepEqual(classifyCliInvocation(['init', '--yes']), { mode: 'init', args: ['--yes'] });
  assert.deepEqual(classifyCliInvocation(['install-browser', '--force']), { mode: 'install-browser', args: ['--force'] });
});

test('writeNodePinnedLauncher creates an executable wrapper pinning Node 24 for GUI hosts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-launcher-'));
  try {
    const cliPath = resolve('src/cli.mjs');
    const res = writeNodePinnedLauncher({
      env: { GEMINI_WEB_ACP_DIR: dir },
      nodePath: process.execPath,
      cliPath,
    });
    assert.equal(res.ok, true);
    assert.equal(existsSync(res.launcherPath), true);
    assert.equal((statSync(res.launcherPath).mode & 0o111) !== 0, true);

    const content = readFileSync(res.launcherPath, 'utf8');
    assert.ok(content.includes('#!/bin/sh'));
    assert.ok(content.includes(process.execPath));
    assert.ok(content.includes(cliPath));

    const out = spawnSync(res.launcherPath, ['--version'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout.trim(), '0.68.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installChromeForTesting downloads via official JSON API and detectChromiumTarget prefers it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-cft-'));
  try {
    const env = { GEMINI_WEB_ACP_DIR: dir };
    const platform = process.platform === 'linux' ? 'linux' : 'darwin';
    const arch = platform === 'linux' ? 'x64' : process.arch;
    const cftPlatform = resolveCftPlatform(platform, arch);
    assert.ok(cftPlatform);

    const mockFetch = async (url) => {
      if (String(url).includes('last-known-good-versions-with-downloads.json')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              channels: {
                Stable: {
                  version: '135.0.7049.42',
                  downloads: {
                    chrome: [
                      { platform: cftPlatform, url: `https://example.invalid/chrome-${cftPlatform}.zip` },
                    ],
                  },
                },
              },
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return Buffer.from('mock-zip-bytes');
        },
      };
    };

    const mockExtract = (_zipPath, destDir) => {
      const binPath = join(destDir, relativeCftExecutable(cftPlatform));
      mkdirSync(join(binPath, '..'), { recursive: true });
      writeFileSync(binPath, '#!/bin/sh\necho mock-cft\n', { mode: 0o755 });
      chmodSync(binPath, 0o755);
      return { ok: true, tool: 'mock' };
    };

    const installed = await installChromeForTesting({
      env,
      platform,
      arch,
      fetchImpl: mockFetch,
      extractImpl: mockExtract,
      spawnSyncImpl: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.alreadyInstalled, false);
    assert.equal(installed.version, '135.0.7049.42');
    assert.equal(existsSync(installed.executable), true);

    const second = await installChromeForTesting({
      env,
      platform,
      arch,
      fetchImpl: mockFetch,
      extractImpl: mockExtract,
    });
    assert.equal(second.alreadyInstalled, true);

    const found = findInstalledManagedCft({ env, platform, arch, cftRoot: managedCftRootDir(env) });
    assert.equal(found?.executable, installed.executable);

    const detected = detectChromiumTarget(env, { platform });
    assert.equal(detected?.executable, installed.executable);
    assert.equal(detected?.supportsUnpackedExtension, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDoctor reports actionable warnings for branded Chrome, nvm T3 path, TCC folder, and offline daemon', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gwa-doctor-'));
  try {
    const t3Dir = join(tmp, '.t3');
    mkdirSync(join(t3Dir, 'userdata'), { recursive: true });
    writeFileSync(join(t3Dir, 'userdata', 'settings.json'), JSON.stringify({
      providerInstances: {
        'gemini-web-acp': {
          enabled: true,
          config: { commandPath: '/opt/gemini-web-acp/src/cli.mjs', commandArgs: ['acp'] },
        },
      },
    }));

    assert.equal(isInsideMacTccFolder('/Users/example/Desktop/gemini-web-acp', {
      platform: 'darwin',
      homeDir: '/Users/example',
    }), true);

    const report = await runDoctor({
      env: { GEMINI_WEB_ACP_DIR: tmp },
      platform: 'darwin',
      nodeVersion: '24.22.1',
      nodePath: '/Users/example/.nvm/versions/node/v24.22.1/bin/node',
      installDir: '/opt/gemini-web-acp',
      t3BaseDir: t3Dir,
      browserStatus: {
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        appName: 'Google Chrome',
        supportsUnpackedExtension: false,
        extensionInstalledInProfile: false,
      },
      daemonHealth: null,
      daemonProbeError: new Error('ECONNREFUSED'),
    });

    assert.equal(report.ok, true);
    assert.equal(report.ready, false);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'pass');
    assert.equal(byId.browser.status, 'warn');
    assert.match(byId.browser.fix, /install-browser/);
    assert.equal(byId.t3code.status, 'warn');
    assert.match(byId.t3code.fix, /launcher wrapper/);
    assert.equal(byId.daemon.status, 'warn');

    const text = formatDoctorReport(report);
    assert.match(text, /\[PASS\] node:/);
    assert.match(text, /\[WARN\] browser:/);
    assert.match(formatDaemonOfflineMessage('status', new Error('fetch failed')), /restart-daemon/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/install.sh installs cleanly from a local release tarball with SHA-256 verification', () => {
  const work = mkdtempSync(join(tmpdir(), 'gwa-install-sh-'));
  try {
    const distDir = join(work, 'dist');
    const prefix = join(work, 'install-root');
    const binDir = join(work, 'bin');
    const bundle = buildReleaseBundle({ outDir: distDir, checkAuthor: false, requireZip: false });

    const res = spawnSync(
      'sh',
      [
        resolve('scripts/install.sh'),
        '--from-tarball', bundle.tarball.path,
        '--checksums', bundle.checksumsPath,
        '--prefix', prefix,
        '--bin-dir', binDir,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GEMINI_WEB_ACP_NODE_BIN: process.execPath },
      },
    );
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Verified SHA-256 checksum/);
    assert.equal(existsSync(join(prefix, 'src', 'cli.mjs')), true);
    assert.equal(existsSync(join(binDir, 'gemini-web-acp')), true);

    const ver = spawnSync(join(binDir, 'gemini-web-acp'), ['--version'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), '0.68.0');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('resolveIncludeMacApp, formatMacMcpShimCommand, copyTextToClipboard, and runDoctor cover macOS Gemini.app & Native MCP auto-discovery', async () => {
  assert.equal(
    resolveIncludeMacApp([], {}, { platform: 'darwin', detectMacApp: () => ({ installed: true, appPath: '/Applications/Gemini.app' }) }),
    true,
  );
  assert.equal(
    resolveIncludeMacApp(['--without-mac-app'], {}, { platform: 'darwin', detectMacApp: () => ({ installed: true, appPath: '/Applications/Gemini.app' }) }),
    false,
  );
  assert.equal(
    resolveIncludeMacApp([], {}, { platform: 'linux', detectMacApp: () => ({ installed: false, appPath: null }) }),
    false,
  );

  const shimCmd = formatMacMcpShimCommand('/Users/example/.local/share/gemini-web-acp/bin/gemini-web-acp');
  assert.equal(shimCmd, '/Users/example/.local/share/gemini-web-acp/bin/gemini-web-acp mcp-shim');
  assert.equal(shimCmd.includes('~/'), false);

  const clip = copyTextToClipboard('nmcp_secret_123', {
    platform: 'darwin',
    spawnSyncImpl: (cmd, _args, opts) => {
      assert.equal(cmd, 'pbcopy');
      assert.equal(opts.input, 'nmcp_secret_123');
      return { status: 0 };
    },
  });
  assert.deepEqual(clip, { copied: true, tool: 'pbcopy' });

  const tmp = mkdtempSync(join(tmpdir(), 'gwa-doctor-v04-'));
  try {
    const t3Dir = join(tmp, '.t3');
    mkdirSync(join(t3Dir, 'userdata'), { recursive: true });
    const launcherPath = '/Users/example/.local/share/gemini-web-acp/bin/gemini-web-acp';
    writeFileSync(join(t3Dir, 'userdata', 'settings.json'), JSON.stringify({
      providerInstances: {
        'gemini-web-acp': { enabled: true, config: { commandPath: launcherPath, commandArgs: ['acp'] } },
        'gemini-mac-app': { enabled: true, config: { commandPath: launcherPath, commandArgs: ['mac-acp'] } },
      },
    }));

    const tunnelUrl = `${['https:', '', 'devbox.tail9999.ts.net'].join('/')}/mcp`;
    const pendingBindReport = await runDoctor({
      env: { GEMINI_WEB_ACP_DIR: tmp },
      platform: 'darwin',
      nodeVersion: '24.22.1',
      nodePath: '/Users/example/.nvm/versions/node/v24.22.1/bin/node',
      installDir: '/Users/example/.local/share/gemini-web-acp',
      t3BaseDir: t3Dir,
      browserStatus: {
        executable: '/Users/example/.local/share/gemini-web-acp/cft/chrome',
        appName: 'Chrome for Testing',
        supportsUnpackedExtension: true,
      },
      macAppStatus: {
        installed: true,
        appPath: '/Applications/Gemini.app',
        axBuilt: true,
        launcherPath,
      },
      daemonHealth: {
        service: 'gemini-web-acp',
        pid: 1234,
        hostingMode: 'cli-detached',
        ws: { online: true },
        nativeMcp: {
          enabled: true,
          listening: true,
          port: 18770,
          clientBound: false,
          readyForAuto: false,
          tunnel: { funnelActive: true, publicMcpUrl: tunnelUrl },
        },
      },
    });
    const byId = Object.fromEntries(pendingBindReport.checks.map((c) => [c.id, c]));
    assert.equal(byId.mac_app.status, 'pass');
    assert.match(byId.mac_app.summary, /mcp-shim/);
    assert.equal(byId.native_mcp.status, 'warn');
    assert.match(byId.native_mcp.fix, /--copy-secret/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
