import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_APPROVE_TIMEOUT_MS,
  DEFAULT_MAC_TURN_TIMEOUT_MS,
  MacAppAcpError,
  PACKAGE_NAME,
  axAppPath,
  axBinaryPath,
  ensureStateDir,
  macStateDir,
  sleep,
} from './config.mjs';

const RESPONSE_POLL_INTERVAL_MS = 60;

function spawnOnce(cmd, args, timeoutMs) {
  return new Promise((resolveProc) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    timer.unref?.();

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveProc({ code: -1, stderr: String(error?.message || error), errorCode: error?.code, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveProc({ code: code ?? -1, stderr: stderr.trim(), errorCode: null, timedOut });
    });
  });
}

function scheduleCleanup(dirPath, delayMs = 0) {
  if (delayMs <= 0) {
    try { rmSync(dirPath, { recursive: true, force: true }); } catch {}
    return;
  }
  const timer = setTimeout(() => {
    try { rmSync(dirPath, { recursive: true, force: true }); } catch {}
  }, delayMs);
  timer.unref?.();
}

// Launch GeminiMacAppAX.app via LaunchServices (`open -g -n`) so macOS TCC attributes Accessibility
// to GeminiMacAppAX.app, polling atomic `response.json` directly instead of blocking on `open -W`.
async function runHelperViaBundle(appPath, binPath, payload, timeoutMs, env = process.env) {
  if (process.platform !== 'darwin') {
    throw new MacAppAcpError(
      'ERR_MACOS_ONLY',
      'The Gemini.app Accessibility engine is only supported on macOS (darwin).',
      501,
    );
  }
  if (!existsSync(binPath) && env.GEMINI_WEB_ACP_AX_AUTOBUILD !== '0' && existsSync('/usr/bin/swiftc')) {
    try {
      const { buildMacAxHelper } = await import('./install.mjs');
      buildMacAxHelper({ outPath: appPath, env });
    } catch {}
  }
  const baseDir = ensureStateDir(macStateDir(env));
  const callDir = mkdtempSync(join(baseDir, 'ax-call-'));
  const reqFile = join(callDir, 'request.json');
  const resFile = join(callDir, 'response.json');
  const armedFile = join(callDir, 'armed');
  writeFileSync(reqFile, JSON.stringify(payload), { mode: 0o600 });

  let keepDirForLateExit = false;
  try {
    const started = Date.now();
    const deadline = started + timeoutMs;
    const useBundleOpen = env.GEMINI_WEB_ACP_AX_DIRECT_SPAWN !== '1' && existsSync(appPath);

    if (useBundleOpen) {
      const launchBudget = Math.min(4000, Math.max(1000, timeoutMs));
      const launchRes = await spawnOnce('open', ['-g', '-n', appPath, '--args', '--request', reqFile], launchBudget);

      if ((launchRes.code !== 0 || launchRes.timedOut) && !existsSync(resFile)) {
        if (existsSync(binPath)) {
          const remaining = Math.max(1500, deadline - Date.now());
          const directRes = await spawnOnce(binPath, ['--request', reqFile], remaining);
          if (directRes.timedOut && !existsSync(resFile)) {
            keepDirForLateExit = true;
            const err = new MacAppAcpError('ERR_AX_TIMEOUT', `GeminiMacAppAX timed out after ${timeoutMs} ms.`, 504);
            err.mayHaveSubmitted = existsSync(armedFile);
            throw err;
          }
        } else {
          throw new MacAppAcpError(
            'ERR_AX_HELPER_LAUNCH',
            `LaunchServices failed to open ${appPath}${launchRes.stderr ? `: ${launchRes.stderr}` : ''}.`,
            503,
          );
        }
      } else {
        while (!existsSync(resFile) && Date.now() < deadline) {
          await sleep(RESPONSE_POLL_INTERVAL_MS);
        }
      }
    } else {
      if (!existsSync(binPath)) {
        throw new MacAppAcpError(
          'ERR_AX_HELPER_MISSING',
          `GeminiMacAppAX missing at ${appPath}. Run: ${PACKAGE_NAME} build-ax`,
          503,
        );
      }
      const directRes = await spawnOnce(binPath, ['--request', reqFile], timeoutMs);
      if (directRes.timedOut && !existsSync(resFile)) {
        keepDirForLateExit = true;
        const err = new MacAppAcpError('ERR_AX_TIMEOUT', `GeminiMacAppAX timed out after ${timeoutMs} ms.`, 504);
        err.mayHaveSubmitted = existsSync(armedFile);
        throw err;
      }
      if (directRes.errorCode === 'ENOENT') {
        throw new MacAppAcpError(
          'ERR_AX_HELPER_MISSING',
          `GeminiMacAppAX missing at ${binPath}. Run: ${PACKAGE_NAME} build-ax`,
          503,
        );
      }
    }

    if (!existsSync(resFile)) {
      keepDirForLateExit = true;
      const err = new MacAppAcpError('ERR_AX_TIMEOUT', `GeminiMacAppAX timed out after ${timeoutMs} ms.`, 504);
      err.mayHaveSubmitted = existsSync(armedFile);
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(resFile, 'utf8'));
    } catch {
      const err = new MacAppAcpError('ERR_AX_BAD_JSON', 'GeminiMacAppAX wrote invalid JSON response.', 502);
      err.mayHaveSubmitted = existsSync(armedFile);
      throw err;
    }
    if (parsed.ok === false) {
      const err = new MacAppAcpError(parsed.code || 'ERR_AX', parsed.detail || 'GeminiMacAppAX failed.', 409);
      err.mayHaveSubmitted = Boolean(parsed.may_have_submitted) || existsSync(armedFile);
      throw err;
    }
    return parsed;
  } finally {
    scheduleCleanup(callDir, keepDirForLateExit ? 12_000 : 0);
  }
}

export function createAxClient({
  env = process.env,
  appPath = axAppPath(env),
  binPath = axBinaryPath(env),
  helper,
  approveTimeoutMs = DEFAULT_APPROVE_TIMEOUT_MS,
  turnTimeoutMs = DEFAULT_MAC_TURN_TIMEOUT_MS,
} = {}) {
  const invoke = helper
    ? (payload, timeoutMs) => helper(binPath, payload, timeoutMs)
    : (payload, timeoutMs) => runHelperViaBundle(appPath, binPath, payload, timeoutMs, env);

  return {
    appPath,
    binPath,
    health: () => invoke({ command: 'health' }, 6000),
    promptAccessibility: () => invoke({ command: 'prompt-accessibility' }, 8000),
    approveOnce: () => invoke({ command: 'approve-once' }, approveTimeoutMs),
    listModels: ({ mode = 'task', cycleShortcut = true } = {}) =>
      invoke({ command: 'list-models', mode, cycleShortcut, timeoutSeconds: 28, waitForAuthorizationSeconds: 25 }, 60000),
    readQuota: () =>
      invoke({ command: 'read-quota', timeoutSeconds: 28, waitForAuthorizationSeconds: 25 }, 60000),
    listSessions: ({ limit = 20 } = {}) =>
      invoke({ command: 'list-sessions', limit, timeoutSeconds: 16, waitForAuthorizationSeconds: 25 }, 42000),
    pullSession: ({ useActiveWindow = false, windowTitle = null, mode = 'task' } = {}) =>
      invoke({
        command: 'pull-session',
        useActiveWindow: Boolean(useActiveWindow),
        ...(windowTitle ? { windowTitle } : {}),
        mode,
        timeoutSeconds: 22,
        waitForAuthorizationSeconds: 25,
      }, 48000),
    sendPrompt: ({
      text,
      marker,
      mode = 'task',
      model = null,
      directory = null,
      continueMarker = null,
      continueMarkers = null,
      windowTitle = null,
      followUp = false,
      newConversation = false,
      allowForegroundFallback = true,
    }) => invoke({
      command: 'send-prompt',
      text,
      marker,
      mode,
      ...(model && model !== 'default' ? { model } : {}),
      ...(directory ? { directory } : {}),
      ...(continueMarker ? { continueMarker } : {}),
      ...(Array.isArray(continueMarkers) && continueMarkers.length > 0 ? { continueMarkers } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      followUp,
      newConversation,
      allowForegroundFallback,
      timeoutSeconds: 38,
      waitForAuthorizationSeconds: 25,
    }, 68000),
    readTurn: ({
      marker,
      continueMarkers = null,
      mode = 'task',
      windowTitle = null,
      reopenIfMissing = false,
      copyMarkdown = true,
    }) => invoke({
      command: 'read-turn',
      marker,
      ...(Array.isArray(continueMarkers) && continueMarkers.length > 0 ? { continueMarkers } : {}),
      mode,
      ...(windowTitle ? { windowTitle } : {}),
      reopenIfMissing,
      copyMarkdown,
      timeoutSeconds: 14,
    }, turnTimeoutMs),
    syncSession: ({
      continueMarkers = null,
      mode = 'task',
      windowTitle = null,
    } = {}) => invoke({
      command: 'sync-session',
      ...(Array.isArray(continueMarkers) && continueMarkers.length > 0 ? { continueMarkers } : {}),
      mode,
      ...(windowTitle ? { windowTitle } : {}),
      timeoutSeconds: 20,
      waitForAuthorizationSeconds: 25,
    }, 48000),
    stopTurn: () => invoke({ command: 'stop-turn' }, 12000),
  };
}
