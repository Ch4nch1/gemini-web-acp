#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ORCA_COMPAT_CLI_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  baseUrl,
  ensureNativeMcpSecret,
  ensureStateDir,
  ensureToken,
  launchdLabel,
  nativeMcpChipName,
  nativeMcpPort,
  nativeMcpSecretPath,
  port,
  readUpstreamsLock,
  resolveDaemonHostingMode,
  stateDir,
  realUserHomeDir,
  syncExtensionBootstrapFile,
  tokenPath,
} from './constants.mjs';
import { ManagedBrowserController } from './browser.mjs';
import {
  checkNodeVersion,
  copyTextToClipboard,
  formatDaemonOfflineMessage,
  formatDoctorReport,
  installChromeForTesting,
  managedLauncherPath,
  promptYesNo,
  runDoctor,
  writeNodePinnedLauncher,
} from './onboarding.mjs';

const CLI_PATH = fileURLToPath(import.meta.url);
const T3_PROVIDER_ID = 'gemini-web-acp';
// Legacy provider id left behind by v0.4.0's optional macOS Gemini.app slice
// (removed in v0.4.1). setup --apply cleans it out of T3 settings on sight.
const T3_LEGACY_MAC_PROVIDER_ID = 'gemini-mac-app';

function safeRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

const CLI_REAL_PATH = safeRealpath(CLI_PATH);

// npm bin shims and manual symlinks make argv[1] differ from import.meta.url.
// Compare real paths so a symlinked launch still reaches the CLI dispatcher.
export function isCliEntryPoint(argv1) {
  if (typeof argv1 !== 'string' || !argv1) return false;
  return safeRealpath(argv1) === CLI_REAL_PATH;
}

// Hosts such as T3 Code spawn the CLI file directly and require the execute bit
// (accessSync with X_OK). Setup repairs the bit so a fresh clone registers.
export function ensureCliExecutable(filePath = CLI_PATH) {
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o111) !== 0) {
      return { ok: true, changed: false, mode: mode.toString(8) };
    }
    const next = mode | 0o755;
    chmodSync(filePath, next);
    return { ok: true, changed: true, mode: next.toString(8) };
  } catch (error) {
    return { ok: false, changed: false, error: String(error?.message || error) };
  }
}

const ORCA_VALUE_FLAGS = new Set(['--approval-mode', '--model', '-m', '--policy', '--admin-policy', '-e', '--extensions']);
const ORCA_BOOL_FLAGS = new Set(['--yolo', '-y', '--sandbox', '-s', '--skip-trust', '--debug', '-d']);

export function resolveAcpApprovalMode(passthrough = []) {
  if (!Array.isArray(passthrough)) return 'default';
  let mode = 'default';
  for (let i = 0; i < passthrough.length; i += 1) {
    const tok = String(passthrough[i] || '').trim();
    if (tok === '--yolo' || tok === '-y') return 'yolo';
    let rawVal = '';
    if (tok.startsWith('--approval-mode=')) {
      rawVal = tok.slice('--approval-mode='.length).trim().toLowerCase();
    } else if (tok === '--approval-mode' && i + 1 < passthrough.length) {
      rawVal = String(passthrough[i + 1] || '').trim().toLowerCase();
      i += 1;
    }
    if (rawVal === 'yolo') return 'yolo';
    if (rawVal === 'auto_edit' || rawVal === 'auto-edit') mode = 'auto-edit';
  }
  return mode;
}

export function classifyCliInvocation(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { mode: 'help' };
  if (argv.includes('--version') || argv.includes('-v')) {
    return { mode: 'version', json: argv.includes('--json') };
  }

  const first = argv[0];
  if (first === 'daemon') return { mode: 'daemon', args: argv.slice(1) };
  if (first === 'stop-daemon') return { mode: 'stop-daemon', args: argv.slice(1) };
  if (first === 'restart-daemon') return { mode: 'restart-daemon', args: argv.slice(1) };
  if (first === 'host-mcp') return { mode: 'host-mcp', args: argv.slice(1) };
  if (first === 'mcp-bridge') return { mode: 'mcp-bridge', args: argv.slice(1) };
  if (first === 'launch-browser') return { mode: 'launch-browser', args: argv.slice(1) };
  if (first === 'open-extensions') return { mode: 'open-extensions', args: argv.slice(1) };
  if (first === 'stop-browser') return { mode: 'stop-browser', args: argv.slice(1) };
  if (first === 'setup') return { mode: 'setup', args: argv.slice(1) };
  if (first === 'doctor') return { mode: 'doctor', args: argv.slice(1) };
  if (first === 'init') return { mode: 'init', args: argv.slice(1) };
  if (first === 'install-browser') return { mode: 'install-browser', args: argv.slice(1) };
  if (first === 'status') return { mode: 'status', args: argv.slice(1) };
  if (first === 'quota') return { mode: 'quota', args: argv.slice(1) };
  if (first === 'usage') return { mode: 'usage', args: argv.slice(1) };
  if (first === 'models') return { mode: 'models', args: argv.slice(1) };
  if (first === 'tunnel') return { mode: 'tunnel', args: argv.slice(1) };
  if (first === 'acp') {
    const passthrough = argv.slice(1);
    return { mode: 'acp', hostHint: 't3code', passthrough, approvalMode: resolveAcpApprovalMode(passthrough) };
  }

  let hasAcpFlag = false;
  const passthrough = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--acp' || token === '--experimental-acp') {
      hasAcpFlag = true;
      continue;
    }
    if (ORCA_BOOL_FLAGS.has(token) || token.startsWith('--approval-mode=') || token.startsWith('--model=')) {
      passthrough.push(token);
      continue;
    }
    if (ORCA_VALUE_FLAGS.has(token)) {
      passthrough.push(token);
      if (i + 1 < argv.length) {
        passthrough.push(argv[i + 1]);
        i += 1;
      }
      continue;
    }
    return { mode: 'unknown', unknownArg: token };
  }

  if (hasAcpFlag) {
    return { mode: 'acp', hostHint: 'orca', passthrough, approvalMode: resolveAcpApprovalMode(passthrough) };
  }
  return { mode: 'help' };
}

export function buildT3ProviderEntry({ commandPath = CLI_PATH } = {}) {
  return {
    driver: 'acpRegistry',
    enabled: true,
    displayName: 'Gemini Web (Multi-Tab + WebCodex)',
    config: {
      source: 'local',
      commandPath,
      commandArgs: ['acp'],
      authMethodId: '',
      distribution: 'auto',
      customModels: [],
    },
  };
}

export function configureT3Settings({
  t3BaseDir,
  commandPath = CLI_PATH,
  apply = false,
  remove = false,
  backupRoot = join(stateDir(), 'backups'),
} = {}) {
  const settingsFile = join(resolve(t3BaseDir), 'userdata', 'settings.json');
  if (!existsSync(settingsFile)) {
    return { ok: false, skipped: true, reason: `T3 settings not found at ${settingsFile}` };
  }
  if (!statSync(settingsFile).isFile()) {
    throw new Error(`Not a regular file: ${settingsFile}`);
  }
  const original = readFileSync(settingsFile, 'utf8');
  const parsed = JSON.parse(original);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('T3 settings.json must contain a JSON object.');
  }
  parsed.providerInstances ??= {};
  const current = parsed.providerInstances[T3_PROVIDER_ID];
  const legacyMac = parsed.providerInstances[T3_LEGACY_MAC_PROVIDER_ID];
  let changed = false;

  if (remove) {
    if (current) {
      delete parsed.providerInstances[T3_PROVIDER_ID];
      changed = true;
    }
  } else {
    const desired = buildT3ProviderEntry({ commandPath });
    if (!current || JSON.stringify(current) !== JSON.stringify(desired)) {
      parsed.providerInstances[T3_PROVIDER_ID] = desired;
      changed = true;
    }
    if (legacyMac) {
      delete parsed.providerInstances[T3_LEGACY_MAC_PROVIDER_ID];
      changed = true;
    }
  }

  if (!changed) {
    return { ok: true, changed: false, applied: true, providerId: T3_PROVIDER_ID, file: settingsFile };
  }
  if (!apply) {
    return {
      ok: true,
      changed: true,
      applied: false,
      providerId: T3_PROVIDER_ID,
      file: settingsFile,
      entry: parsed.providerInstances[T3_PROVIDER_ID] ?? null,
    };
  }

  mkdirSync(backupRoot, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const backupDir = mkdtempSync(join(backupRoot, `t3-${stamp}-`));
  const backupFile = join(backupDir, 'settings.json');
  writeFileSync(backupFile, original, { flag: 'wx' });

  const tempFile = join(dirname(settingsFile), `.settings.json.${process.pid}.tmp`);
  writeFileSync(tempFile, `${JSON.stringify(parsed, null, 2)}\n`, { flag: 'wx' });
  renameSync(tempFile, settingsFile);

  return {
    ok: true,
    changed: true,
    applied: true,
    removed: Boolean(remove),
    providerId: T3_PROVIDER_ID,
    file: settingsFile,
    backup: backupFile,
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });
}

function probeTcp(portNumber, timeoutMs = 400) {
  return new Promise((resolveProbe) => {
    const socket = net.connect({ host: '127.0.0.1', port: portNumber });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolveProbe(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function readOwnedDaemonHealth({ timeoutMs = 8_000 } = {}) {
  try {
    const payload = await queryDaemonEndpoint('/internal/health', {
      timeoutMs,
      headers: { 'X-Gwa-Fast-Health': '1' },
    });
    return payload?.service === PACKAGE_NAME ? payload : null;
  } catch {
    return null;
  }
}

async function readPublicDaemonHealth({ timeoutMs = 2_500 } = {}) {
  try {
    const response = await fetch(`${baseUrl()}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(150);
  }
  return Boolean(await check());
}

export function probeLoadedLaunchdAgent({
  env = process.env,
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  spawnSyncImpl = spawnSync,
} = {}) {
  const label = launchdLabel(env);
  const target = Number.isInteger(uid) ? `gui/${uid}/${label}` : label;
  if (platform !== 'darwin' || !Number.isInteger(uid)) {
    return { loaded: false, label, target };
  }
  try {
    const res = spawnSyncImpl('launchctl', ['print', target], { encoding: 'utf8' });
    return { loaded: res?.status === 0, label, target };
  } catch {
    return { loaded: false, label, target };
  }
}

async function queryDaemonEndpoint(pathname, { method = 'GET', body, headers = {}, timeoutMs = 8_000 } = {}) {
  const tok = readFileSync(tokenPath(), 'utf8').trim();
  const response = await fetch(`${baseUrl()}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${tok}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json();
  if (!response.ok) {
    const err = new Error(payload?.detail || `HTTP ${response.status}`);
    err.payload = payload;
    throw err;
  }
  return payload;
}

function printHelp() {
  console.log(`${PACKAGE_NAME} v${PACKAGE_VERSION} (Orca CLI compat ${ORCA_COMPAT_CLI_VERSION})

Zero-AX Multi-Tab Gemini Web Bridge + 127.0.0.1 WebCodex MCP ReAct Engine + Unified ACP v1:
  ${PACKAGE_NAME} daemon                 Start foreground local HTTP/SSE + /ws/extension daemon on 127.0.0.1:${port()}
  ${PACKAGE_NAME} restart-daemon [--standalone] Restart daemon (delegates to launchd if LaunchAgent is loaded)
  ${PACKAGE_NAME} stop-daemon            Gracefully stop the running local daemon
  ${PACKAGE_NAME} init [--yes]           Interactive first-time onboarding (Node check, CfT install, T3 setup, login)
  ${PACKAGE_NAME} doctor [--json]        Diagnose Node 24, browser, T3 Code registration, daemon, and WS status
  ${PACKAGE_NAME} install-browser        Download official Chrome for Testing (supports auto --load-extension)
  ${PACKAGE_NAME} launch-browser [--show] [--restart] Launch isolated Chromium profile in background
  ${PACKAGE_NAME} stop-browser           Stop the isolated managed Chromium process
  ${PACKAGE_NAME} acp                    Standard ACP v1 stdio server (auto-spawns daemon if offline)
  ${PACKAGE_NAME} --acp [--yolo ...]     Standard ACP v1 stdio server (Orca Gemini slot override)
  ${PACKAGE_NAME} host-mcp [--full]      Read-only status stdio MCP (--full for legacy submit)
  ${PACKAGE_NAME} mcp-bridge             Stdio-to-HTTP MCP bridge to the native gateway (full tool surface for stdio-only hosts)
  ${PACKAGE_NAME} setup [--t3-dir PATH] [--apply]
                                         Generate tokens, Node-pinned launcher, & T3 Code provider entry
  ${PACKAGE_NAME} status                 Query Web daemon hostingMode, extension WS, browser, & Native MCP status
  ${PACKAGE_NAME} tunnel [status|up|down] [--copy-secret]
                                         Manage Tailscale Funnel HTTPS tunnel to isolated Native MCP port (${nativeMcpPort()})
  ${PACKAGE_NAME} models [--mode task]   List unlocked Gemini Web models
  ${PACKAGE_NAME} quota                  Read Gemini Web 5-hour & weekly usage quota
  ${PACKAGE_NAME} usage                  Read local task-derived usage ledger (turns, chars, steps)
  ${PACKAGE_NAME} --version [--json]     Report Orca-compatible version (${ORCA_COMPAT_CLI_VERSION})
`);
}

function getFlagValue(args, flagName) {
  if (!Array.isArray(args)) return null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flagName && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${flagName}=`)) return args[i].slice(flagName.length + 1);
  }
  return null;
}

if (isCliEntryPoint(process.argv[1])) {
  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.ok) {
    console.error(nodeCheck.hint);
    process.exit(1);
  }
  const parsed = classifyCliInvocation(process.argv.slice(2));
  if (parsed.mode === 'version') {
    if (parsed.json) {
      console.log(JSON.stringify({
        name: PACKAGE_NAME,
        version: PACKAGE_VERSION,
        orcaCompatVersion: ORCA_COMPAT_CLI_VERSION,
        node: process.version,
        upstreams: readUpstreamsLock(),
      }, null, 2));
    } else {
      console.log(ORCA_COMPAT_CLI_VERSION);
    }
  } else if (parsed.mode === 'acp') {
    const { serveAcp } = await import('./acp.mjs');
    await serveAcp({ approvalMode: parsed.approvalMode });
  } else if (parsed.mode === 'host-mcp') {
    const { serveHostMcp } = await import('./host-mcp.mjs');
    const full = Array.isArray(parsed.args) && parsed.args.includes('--full');
    serveHostMcp(full ? { mode: 'full' } : {});
  } else if (parsed.mode === 'mcp-bridge') {
    const { startMcpBridge } = await import('./mcp-bridge.mjs');
    startMcpBridge();
  } else if (parsed.mode === 'daemon') {
    if (!process.env.GEMINI_WEB_ACP_HOSTING_MODE && resolveDaemonHostingMode(process.env) === 'standalone') {
      process.env.GEMINI_WEB_ACP_HOSTING_MODE = 'cli-foreground';
    }
    const { startDaemon } = await import('./daemon.mjs');
    await startDaemon();
  } else if (parsed.mode === 'stop-daemon' || parsed.mode === 'restart-daemon') {
    const dir = ensureStateDir();
    const portNumber = port();
    const launchdInfo = probeLoadedLaunchdAgent();
    const forceStandalone = Array.isArray(parsed.args) && parsed.args.includes('--standalone');
    const current = await readOwnedDaemonHealth();
    const listening = await probeTcp(portNumber);
    if (!current && listening) {
      const publicHealth = await readPublicDaemonHealth();
      if (publicHealth?.service === PACKAGE_NAME) {
        console.error(
          `Port ${portNumber} is running a ${PACKAGE_NAME} daemon (v${publicHealth.version || 'unknown'}) initialized with a different state directory or token (expected ${tokenPath()}). Align GEMINI_WEB_ACP_DIR or restart ${launchdInfo.loaded ? launchdInfo.target : 'that daemon instance'}. This command did not stop it.`,
        );
      } else {
        console.error(`Port ${portNumber} is in use by a process that is not a ${PACKAGE_NAME} daemon. This command did not stop it.`);
      }
      process.exitCode = 1;
    } else {
      if (current) {
        try {
          await queryDaemonEndpoint('/internal/shutdown', { method: 'POST' });
        } catch (error) {
          console.error(`Shutdown request failed: ${String(error?.message || error)}`);
        }
        const closed = await waitFor(async () => !(await probeTcp(portNumber)), 6000);
        if (!closed && !(parsed.mode === 'restart-daemon' && launchdInfo.loaded && !forceStandalone)) {
          console.error(`Port ${portNumber} is still in use. This command did not kill the process.`);
          process.exitCode = 1;
        }
      }
      if (process.exitCode !== 1) {
        if (parsed.mode === 'stop-daemon') {
          console.log(JSON.stringify({
            ok: true,
            wasRunning: Boolean(current),
            stoppedPort: portNumber,
            ...(launchdInfo.loaded
              ? {
                  launchdLoaded: true,
                  launchdTarget: launchdInfo.target,
                  note: `LaunchAgent ${launchdInfo.label} remains registered in launchd; run 'launchctl bootout ${launchdInfo.target}' to unload persistent supervision.`,
                }
              : {}),
          }, null, 2));
        } else if (launchdInfo.loaded && !forceStandalone) {
          const token = ensureToken();
          syncExtensionBootstrapFile({ wsUrl: `ws://127.0.0.1:${portNumber}/ws/extension`, token });
          const kick = spawnSync('launchctl', ['kickstart', '-k', launchdInfo.target], { encoding: 'utf8' });
          if (kick.status !== 0) {
            console.error(`launchctl kickstart -k ${launchdInfo.target} failed: ${(kick.stderr || kick.stdout || '').trim() || kick.status}`);
            process.exitCode = 1;
          } else {
            const up = await waitFor(async () => Boolean(await readOwnedDaemonHealth()), 10_000);
            if (!up) {
              console.error(`The launchd-supervised daemon (${launchdInfo.target}) did not answer on port ${portNumber}. Inspect 'launchctl print ${launchdInfo.target}'.`);
              process.exitCode = 1;
            } else {
              const status = await readOwnedDaemonHealth();
              console.log(JSON.stringify({
                ok: true,
                hostingMode: 'launchd',
                delegatedTo: launchdInfo.target,
                restartedPid: status?.pid ?? null,
                status,
              }, null, 2));
            }
          }
        } else {
          const token = ensureToken();
          syncExtensionBootstrapFile({ wsUrl: `ws://127.0.0.1:${portNumber}/ws/extension`, token });
          const logFd = openSync(join(dir, 'daemon.log'), 'a');
          const child = spawn(process.execPath, ['--no-warnings', CLI_PATH, 'daemon'], {
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env: { ...process.env, GEMINI_WEB_ACP_HOSTING_MODE: 'cli-detached' },
          });
          child.unref();
          const up = await waitFor(async () => Boolean(await readOwnedDaemonHealth()), 10_000);
          if (!up) {
            console.error(`The daemon did not answer on port ${portNumber}. Read ${join(dir, 'daemon.log')} for details.`);
            process.exitCode = 1;
          } else {
            const status = await readOwnedDaemonHealth();
            console.log(JSON.stringify({
              ok: true,
              hostingMode: 'cli-detached',
              restartedPid: child.pid,
              status,
            }, null, 2));
          }
        }
      }
    }
  } else if (parsed.mode === 'launch-browser') {
    const dir = ensureStateDir();
    const token = ensureToken();
    const bootstrap = syncExtensionBootstrapFile({
      wsUrl: `ws://127.0.0.1:${port()}/ws/extension`,
      token,
    });
    const hidden = !parsed.args.includes('--show');
    const restart = parsed.args.includes('--restart');
    const controller = new ManagedBrowserController();
    const launched = controller.launch({ hidden, restart });
    console.log(JSON.stringify({ ok: true, stateDir: dir, bootstrap, browser: launched }, null, 2));
  } else if (parsed.mode === 'open-extensions') {
    const token = ensureToken();
    syncExtensionBootstrapFile({ wsUrl: `ws://127.0.0.1:${port()}/ws/extension`, token });
    const controller = new ManagedBrowserController();
    const focused = controller.focusManagedWindow();
    const copied = spawnSync('pbcopy', [], { input: controller.extDir, encoding: 'utf8' }).status === 0;
    console.log(JSON.stringify({ ...focused, copiedExtensionPathToClipboard: copied, nextStep: 'Open chrome://extensions -> Developer mode -> Load unpacked -> Cmd+Shift+G -> Cmd+V -> Select' }, null, 2));
  } else if (parsed.mode === 'stop-browser') {
    const controller = new ManagedBrowserController();
    console.log(JSON.stringify(controller.stop(), null, 2));
  } else if (parsed.mode === 'setup') {
    const dir = ensureStateDir();
    const executable = ensureCliExecutable();
    const token = ensureToken();
    const bootstrap = syncExtensionBootstrapFile({
      wsUrl: `ws://127.0.0.1:${port()}/ws/extension`,
      token,
    });
    const noPinNode = parsed.args.includes('--no-pin-node');
    const launcher = noPinNode ? null : writeNodePinnedLauncher({ cliPath: CLI_PATH });
    const commandEntryPath = launcher ? launcher.launcherPath : CLI_PATH;
    const t3Dir = getFlagValue(parsed.args, '--t3-dir');
    const t3Result = t3Dir
      ? configureT3Settings({
          t3BaseDir: t3Dir,
          commandPath: commandEntryPath,
          apply: parsed.args.includes('--apply'),
        })
      : null;
    console.log(JSON.stringify({ ok: true, stateDir: dir, executable, launcher, bootstrap, t3code: t3Result }, null, 2));
  } else if (parsed.mode === 'install-browser') {
    const channel = getFlagValue(parsed.args, '--channel') || 'Stable';
    const force = parsed.args.includes('--force');
    const jsonMode = parsed.args.includes('--json');
    try {
      const result = await installChromeForTesting({
        channel,
        force,
        onProgress: jsonMode ? null : (msg) => console.error(msg),
      });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(String(error?.detail || error?.message || error));
      process.exitCode = 1;
    }
  } else if (parsed.mode === 'doctor') {
    const jsonMode = parsed.args.includes('--json');
    const t3Dir = getFlagValue(parsed.args, '--t3-dir');
    const controller = new ManagedBrowserController();
    const defaultLauncher = existsSync(managedLauncherPath()) ? managedLauncherPath() : CLI_PATH;
    const report = await runDoctor({
      t3BaseDir: t3Dir || undefined,
      installDir: dirname(CLI_PATH),
      browserStatus: controller.status(),
      queryDaemonHealth: () => queryDaemonEndpoint('/internal/health', { timeoutMs: 8000 }),
    });
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (!report.ok) process.exitCode = 1;
  } else if (parsed.mode === 'init') {
    const assumeYes = parsed.args.includes('--yes') || parsed.args.includes('-y') || !process.stdin.isTTY;
    const skipBrowserInstall = parsed.args.includes('--skip-browser-install');
    const noLaunch = parsed.args.includes('--no-launch');
    const noPinNode = parsed.args.includes('--no-pin-node');
    const t3Dir = getFlagValue(parsed.args, '--t3-dir') || join(realUserHomeDir(), '.t3');

    ensureStateDir();
    ensureCliExecutable();
    const token = ensureToken();
    syncExtensionBootstrapFile({ wsUrl: `ws://127.0.0.1:${port()}/ws/extension`, token });
    const launcher = noPinNode ? null : writeNodePinnedLauncher({ cliPath: CLI_PATH });
    const commandEntryPath = launcher ? launcher.launcherPath : CLI_PATH;
    console.log(`[1/4] State initialized & Node 24 launcher ready: ${commandEntryPath}`);

    const controller = new ManagedBrowserController();
    let bStatus = controller.status();
    if (!skipBrowserInstall && (!bStatus.executable || (bStatus.supportsUnpackedExtension === false && !bStatus.extensionInstalledInProfile))) {
      const reason = !bStatus.executable
        ? 'No Chromium browser found.'
        : 'Only branded Google Chrome found (requires manual Load Unpacked).';
      const shouldInstall = assumeYes || await promptYesNo(`${reason} Download official Chrome for Testing for automatic extension loading?`, { defaultYes: true });
      if (shouldInstall) {
        const cft = await installChromeForTesting({ onProgress: (msg) => console.log(`      ${msg}`) });
        console.log(`[2/4] Chrome for Testing v${cft.version} ready (${cft.executable})`);
        bStatus = controller.status();
      } else {
        console.log('[2/4] Skipped Chrome for Testing download.');
      }
    } else {
      console.log(`[2/4] Browser ready: ${bStatus.appName || 'Chromium'} (${bStatus.executable})`);
    }

    const t3SettingsFile = join(resolve(t3Dir), 'userdata', 'settings.json');
    if (existsSync(t3SettingsFile)) {
      const t3Res = configureT3Settings({
        t3BaseDir: t3Dir,
        commandPath: commandEntryPath,
        apply: true,
      });
      console.log(`[3/4] T3 Code registered (${t3Res.file})`);
    } else {
      console.log(`[3/4] T3 Code settings not found at ${t3SettingsFile} (skipped; run '${PACKAGE_NAME} setup --t3-dir <path> --apply' later if needed).`);
    }

    if (!noLaunch) {
      const health = await readOwnedDaemonHealth();
      if (!health) {
        const logFd = openSync(join(stateDir(), 'daemon.log'), 'a');
        const child = spawn(process.execPath, ['--no-warnings', CLI_PATH, 'daemon'], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: { ...process.env, GEMINI_WEB_ACP_HOSTING_MODE: 'cli-detached' },
        });
        child.unref();
        await waitFor(async () => Boolean(await readOwnedDaemonHealth()), 10_000);
      }
      controller.launch({ hidden: false });
      console.log('[4/4] Managed browser opened. Sign in to your Google account in that window if not already signed in.');
    } else {
      console.log('[4/4] Skipped launching daemon/browser (--no-launch).');
    }

    const report = await runDoctor({
      t3BaseDir: t3Dir,
      installDir: dirname(CLI_PATH),
      browserStatus: controller.status(),
      queryDaemonHealth: () => queryDaemonEndpoint('/internal/health', { timeoutMs: 8000 }),
    });
    console.log('');
    console.log(formatDoctorReport(report));
  } else if (parsed.mode === 'status') {
    try {
      const payload = await queryDaemonEndpoint('/internal/health');
      console.log(JSON.stringify(payload, null, 2));
    } catch (error) {
      console.error(formatDaemonOfflineMessage('status', error));
      process.exitCode = 1;
    }
  } else if (parsed.mode === 'models') {
    const mode = getFlagValue(parsed.args, '--mode') === 'chat' ? 'chat' : 'task';
    try {
      console.log(JSON.stringify(await queryDaemonEndpoint(`/internal/models?mode=${mode}`, { timeoutMs: 60_000 }), null, 2));
    } catch (error) {
      console.error(formatDaemonOfflineMessage('models', error));
      process.exitCode = 1;
    }
  } else if (parsed.mode === 'quota') {
    try {
      console.log(JSON.stringify(await queryDaemonEndpoint('/internal/quota', { timeoutMs: 60_000 }), null, 2));
    } catch (error) {
      console.error(formatDaemonOfflineMessage('quota', error));
      process.exitCode = 1;
    }
  } else if (parsed.mode === 'usage') {
    try {
      console.log(JSON.stringify(await queryDaemonEndpoint('/internal/usage', { timeoutMs: 60_000 }), null, 2));
    } catch (error) {
      console.error(formatDaemonOfflineMessage('usage', error));
      process.exitCode = 1;
    }
  } else if (parsed.mode === 'tunnel') {
    const { disableTailscaleFunnel, enableTailscaleFunnel, formatTunnelSetupGuide, getTunnelStatus } = await import('./tailscale-funnel.mjs');
    const jsonMode = Array.isArray(parsed.args) && parsed.args.includes('--json');
    const wantCopySecret = Array.isArray(parsed.args) && parsed.args.includes('--copy-secret');
    const action = (Array.isArray(parsed.args) ? parsed.args.find((a) => !a.startsWith('-')) : '') || 'status';
    ensureStateDir();
    const secretFile = nativeMcpSecretPath();
    const secretValue = ensureNativeMcpSecret(secretFile);
    const copiedSecret = wantCopySecret ? copyTextToClipboard(secretValue).copied : false;
    const gwPort = nativeMcpPort();
    const chipAppName = nativeMcpChipName();
    if (action === 'up' || action === 'enable') {
      const res = enableTailscaleFunnel({ gatewayPort: gwPort });
      if (!res.ok) {
        if (jsonMode) console.log(JSON.stringify(res, null, 2));
        else console.error(`[${res.code}] ${res.detail}`);
        process.exitCode = 1;
      } else if (jsonMode) {
        console.log(JSON.stringify({ ...res, secretFile, copiedSecret }, null, 2));
      } else {
        console.log(formatTunnelSetupGuide({ status: res.status, gatewayPort: gwPort, chipAppName, secretFile, copiedSecret }));
      }
    } else if (action === 'down' || action === 'off' || action === 'disable') {
      const res = disableTailscaleFunnel({ gatewayPort: gwPort });
      if (!res.ok) {
        if (jsonMode) console.log(JSON.stringify(res, null, 2));
        else console.error(`[${res.code}] ${res.detail}`);
        process.exitCode = 1;
      } else if (jsonMode) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Tailscale Funnel disabled for 127.0.0.1:${gwPort}.`);
      }
    } else if (action === 'status') {
      const st = getTunnelStatus({ gatewayPort: gwPort });
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, status: st, secretFile, copiedSecret }, null, 2));
      } else {
        console.log(formatTunnelSetupGuide({ status: st, gatewayPort: gwPort, chipAppName, secretFile, copiedSecret }));
      }
    } else {
      console.error(`Unknown tunnel subcommand: ${action} (expected status, up, or down)`);
      process.exitCode = 2;
    }
  } else if (parsed.mode === 'unknown') {
    console.error(`Unknown argument: ${parsed.unknownArg}`);
    printHelp();
    process.exitCode = 2;
  } else {
    printHelp();
  }
}
