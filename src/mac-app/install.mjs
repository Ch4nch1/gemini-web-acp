import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  T3_MAC_PROVIDER_ID,
  axAppPath,
  axBinaryPath,
  cuaRuntimeDir,
  macStateDir,
  macTokenPath,
  ensureStateDir,
  ensureToken,
  resolveCuaMcpScript,
  swiftDir,
} from './config.mjs';

export { T3_MAC_PROVIDER_ID };

export function buildMacT3ProviderEntry({ commandPath } = {}) {
  return {
    driver: 'acpRegistry',
    enabled: true,
    displayName: 'Gemini App (macOS GUI + Connected Folders + CUA)',
    config: {
      source: 'local',
      commandPath,
      commandArgs: ['mac-acp'],
      authMethodId: '',
      distribution: 'auto',
      customModels: [],
    },
  };
}

export function buildMacAxHelper({
  force = false,
  outPath = null,
  env = process.env,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      ok: false,
      code: 'ERR_MACOS_ONLY',
      detail: 'Building GeminiMacAppAX.app requires macOS (darwin) with Xcode Command Line Tools (swiftc).',
    };
  }
  const script = join(swiftDir(), 'build.sh');
  if (!existsSync(script)) {
    return {
      ok: false,
      code: 'ERR_BUILD_SCRIPT_MISSING',
      detail: `Missing build script at ${script}`,
    };
  }
  const targetApp = outPath ? resolve(outPath) : axAppPath(env);
  const args = [script, ...(force ? ['--force'] : []), targetApp];
  const res = spawnSyncImpl('bash', args, { encoding: 'utf8', env });
  const output = [res?.stdout, res?.stderr].filter(Boolean).join('\n').trim();
  if (res?.status !== 0) {
    return {
      ok: false,
      code: 'ERR_AX_BUILD_FAILED',
      detail: output || `swift/build.sh exited with status ${res?.status ?? 'unknown'}`,
    };
  }
  const targetBin = outPath
    ? join(targetApp, 'Contents', 'MacOS', 'GeminiMacAppAX')
    : axBinaryPath(env);
  return {
    ok: true,
    appPath: targetApp,
    binPath: targetBin,
    built: existsSync(targetBin),
    output,
  };
}

export function installCuaRuntime({
  env = process.env,
  runtimeDir = cuaRuntimeDir(env),
  force = false,
  spawnSyncImpl = spawnSync,
} = {}) {
  ensureStateDir(macStateDir(env));
  ensureToken(macTokenPath(env));

  const existing = resolveCuaMcpScript(env);
  if (existing && !force) {
    return { ok: true, installed: true, reused: true, runtimeDir, scriptPath: existing };
  }
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const npmBin = join(dirname(process.execPath), 'npm');
  const npmCmd = existsSync(npmBin) ? npmBin : 'npm';
  const res = spawnSyncImpl(
    npmCmd,
    ['--prefix', runtimeDir, 'install', '--no-audit', '--no-fund', 'codex-computer-use-mcp'],
    {
      encoding: 'utf8',
      env: {
        ...env,
        PATH: `${dirname(process.execPath)}:${env.PATH || ''}`,
      },
    },
  );
  if (res?.status !== 0) {
    throw new Error(
      `npm install codex-computer-use-mcp failed (${res?.status}): ${(res?.stderr || res?.stdout || '').trim()}`,
    );
  }
  const scriptPath = resolveCuaMcpScript(env);
  return {
    ok: Boolean(scriptPath),
    installed: Boolean(scriptPath),
    reused: false,
    runtimeDir,
    scriptPath,
  };
}
