import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_NATIVE_MCP_CHIP_NAME, isPlainObject } from './constants.mjs';

const MAC_APP_TAILSCALE_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const LAUNCHD_XPC_ENV_KEYS = ['XPC_SERVICE_NAME', 'XPC_FLAGS', 'LAUNCH_JOB_LABEL', '__CFBundleIdentifier'];

// macOS Tailscale.app is a combined GUI+CLI binary:
// 1. Inherited launchd XPC_SERVICE_NAME crashes it with SIGABRT.
// 2. Without TERM (e.g. under launchd), it tries to launch the GUI app and exits 0 with no JSON.
export function sanitizeTailscaleEnv(env = process.env) {
  const clean = env && typeof env === 'object' ? { ...env } : {};
  for (const key of LAUNCHD_XPC_ENV_KEYS) {
    delete clean[key];
  }
  if (!clean.TERM) {
    clean.TERM = 'xterm-256color';
  }
  return clean;
}

function execFileAsync(file, args, options, execFileImpl = execFile) {
  return new Promise((resolveExec) => {
    try {
      execFileImpl(file, args, options, (error, stdout, stderr) => {
        resolveExec({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr || ''),
          error: error || null,
        });
      });
    } catch (error) {
      resolveExec({ status: 1, stdout: '', stderr: '', error });
    }
  });
}

export function locateTailscaleCli(env = process.env, {
  platform = process.platform,
  existsSyncImpl = existsSync,
  spawnSyncImpl = spawnSync,
} = {}) {
  const explicit = typeof env?.GEMINI_WEB_ACP_TAILSCALE_BIN === 'string'
    ? env.GEMINI_WEB_ACP_TAILSCALE_BIN.trim()
    : '';
  if (explicit && existsSyncImpl(explicit)) {
    return resolve(explicit);
  }

  const whichRes = spawnSyncImpl('which', ['tailscale'], { encoding: 'utf8', env });
  if (whichRes?.status === 0 && typeof whichRes.stdout === 'string' && whichRes.stdout.trim()) {
    const first = whichRes.stdout.trim().split(/\r?\n/)[0].trim();
    if (first) return first;
  }

  const candidates = [
    ...(platform === 'darwin' ? [MAC_APP_TAILSCALE_BIN] : []),
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
  ];
  for (const candidate of candidates) {
    if (existsSyncImpl(candidate)) return candidate;
  }
  return null;
}

export async function locateTailscaleCliAsync(env = process.env, {
  platform = process.platform,
  existsSyncImpl = existsSync,
  execFileImpl = execFile,
} = {}) {
  const explicit = typeof env?.GEMINI_WEB_ACP_TAILSCALE_BIN === 'string'
    ? env.GEMINI_WEB_ACP_TAILSCALE_BIN.trim()
    : '';
  if (explicit && existsSyncImpl(explicit)) {
    return resolve(explicit);
  }

  const whichRes = await execFileAsync('which', ['tailscale'], { encoding: 'utf8', timeout: 2_000, env }, execFileImpl);
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    const first = whichRes.stdout.trim().split(/\r?\n/)[0].trim();
    if (first) return first;
  }

  const candidates = [
    ...(platform === 'darwin' ? [MAC_APP_TAILSCALE_BIN] : []),
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
  ];
  for (const candidate of candidates) {
    if (existsSyncImpl(candidate)) return candidate;
  }
  return null;
}

export function parseTailscaleDnsName(statusPayload) {
  if (!isPlainObject(statusPayload)) return null;
  const rawDns = typeof statusPayload?.Self?.DNSName === 'string'
    ? statusPayload.Self.DNSName.trim().replace(/\.+$/, '')
    : '';
  return rawDns || null;
}

export function parseTailscaleLoginName(statusPayload) {
  if (!isPlainObject(statusPayload)) return null;
  const selfUserId = statusPayload?.Self?.UserID;
  const users = isPlainObject(statusPayload?.User) ? statusPayload.User : null;
  if (users && (typeof selfUserId === 'number' || typeof selfUserId === 'string')) {
    const rec = users[String(selfUserId)];
    if (typeof rec?.LoginName === 'string' && rec.LoginName.trim()) {
      return rec.LoginName.trim();
    }
  }
  return null;
}

export function isFunnelForwardingToPort(funnelPayload, gatewayPort) {
  if (!isPlainObject(funnelPayload)) return false;
  const portStr = String(gatewayPort);
  const allowFunnel = isPlainObject(funnelPayload.AllowFunnel) ? funnelPayload.AllowFunnel : {};
  const hasEnabledHost = Object.values(allowFunnel).some((enabled) => enabled === true);
  if (!hasEnabledHost) return false;

  const web = isPlainObject(funnelPayload.Web) ? funnelPayload.Web : {};
  for (const hostCfg of Object.values(web)) {
    const handlers = isPlainObject(hostCfg?.Handlers) ? hostCfg.Handlers : {};
    for (const handler of Object.values(handlers)) {
      const proxy = String(handler?.Proxy || '').trim();
      if (
        proxy.endsWith(`:${portStr}`) ||
        proxy.includes(`:${portStr}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function safeParseJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function normalizeExplicitPublicMcpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return null;
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/mcp';
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getTunnelStatus({
  gatewayPort,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  spawnSyncImpl = spawnSync,
} = {}) {
  const explicitPublicUrl = normalizeExplicitPublicMcpUrl(env?.GEMINI_WEB_ACP_PUBLIC_MCP_URL);
  const cliPath = locateTailscaleCli(env, { platform, existsSyncImpl, spawnSyncImpl });

  if (!cliPath) {
    return {
      installed: false,
      cliPath: null,
      backendState: explicitPublicUrl ? 'custom_url' : 'not_installed',
      dnsName: null,
      loginName: null,
      funnelActive: Boolean(explicitPublicUrl),
      provider: explicitPublicUrl ? 'custom' : 'none',
      publicBaseUrl: explicitPublicUrl ? explicitPublicUrl.replace(/\/mcp\/?$/, '') : null,
      publicMcpUrl: explicitPublicUrl,
      gatewayPort,
    };
  }

  const tsEnv = sanitizeTailscaleEnv(env);
  const stRes = spawnSyncImpl(cliPath, ['status', '--json'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: tsEnv,
  });
  const stJson = safeParseJson(stRes?.stdout);
  const backendState = typeof stJson?.BackendState === 'string'
    ? stJson.BackendState
    : (stRes?.status === 0 ? 'Running' : 'Offline');
  const dnsName = parseTailscaleDnsName(stJson);
  const loginName = parseTailscaleLoginName(stJson);

  let funnelActive = false;
  if (backendState === 'Running') {
    const fnRes = spawnSyncImpl(cliPath, ['funnel', 'status', '--json'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: tsEnv,
    });
    const fnJson = safeParseJson(fnRes?.stdout);
    funnelActive = isFunnelForwardingToPort(fnJson, gatewayPort);
  }

  const tsBaseUrl = dnsName ? ['https:', '', dnsName].join('/') : null;
  const tsMcpUrl = tsBaseUrl ? `${tsBaseUrl}/mcp` : null;
  const effectiveMcpUrl = explicitPublicUrl || tsMcpUrl;

  return {
    installed: true,
    cliPath,
    backendState,
    dnsName,
    loginName,
    funnelActive: Boolean(funnelActive || explicitPublicUrl),
    tailscaleFunnelActive: funnelActive,
    provider: explicitPublicUrl ? 'custom' : 'tailscale',
    publicBaseUrl: explicitPublicUrl
      ? explicitPublicUrl.replace(/\/mcp\/?$/, '')
      : tsBaseUrl,
    publicMcpUrl: effectiveMcpUrl,
    gatewayPort,
  };
}

export async function getTunnelStatusAsync({
  gatewayPort,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  execFileImpl = execFile,
} = {}) {
  const explicitPublicUrl = normalizeExplicitPublicMcpUrl(env?.GEMINI_WEB_ACP_PUBLIC_MCP_URL);
  const cliPath = await locateTailscaleCliAsync(env, { platform, existsSyncImpl, execFileImpl });

  if (!cliPath) {
    return {
      installed: false,
      cliPath: null,
      backendState: explicitPublicUrl ? 'custom_url' : 'not_installed',
      dnsName: null,
      loginName: null,
      funnelActive: Boolean(explicitPublicUrl),
      provider: explicitPublicUrl ? 'custom' : 'none',
      publicBaseUrl: explicitPublicUrl ? explicitPublicUrl.replace(/\/mcp\/?$/, '') : null,
      publicMcpUrl: explicitPublicUrl,
      gatewayPort,
    };
  }

  const tsEnv = sanitizeTailscaleEnv(env);
  const stRes = await execFileAsync(cliPath, ['status', '--json'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: tsEnv,
  }, execFileImpl);
  const stJson = safeParseJson(stRes?.stdout);
  const backendState = typeof stJson?.BackendState === 'string'
    ? stJson.BackendState
    : (stRes?.status === 0 ? 'Running' : 'Offline');
  const dnsName = parseTailscaleDnsName(stJson);
  const loginName = parseTailscaleLoginName(stJson);

  let funnelActive = false;
  if (backendState === 'Running') {
    const fnRes = await execFileAsync(cliPath, ['funnel', 'status', '--json'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: tsEnv,
    }, execFileImpl);
    const fnJson = safeParseJson(fnRes?.stdout);
    funnelActive = isFunnelForwardingToPort(fnJson, gatewayPort);
  }

  const tsBaseUrl = dnsName ? ['https:', '', dnsName].join('/') : null;
  const tsMcpUrl = tsBaseUrl ? `${tsBaseUrl}/mcp` : null;
  const effectiveMcpUrl = explicitPublicUrl || tsMcpUrl;

  return {
    installed: true,
    cliPath,
    backendState,
    dnsName,
    loginName,
    funnelActive: Boolean(funnelActive || explicitPublicUrl),
    tailscaleFunnelActive: funnelActive,
    provider: explicitPublicUrl ? 'custom' : 'tailscale',
    publicBaseUrl: explicitPublicUrl
      ? explicitPublicUrl.replace(/\/mcp\/?$/, '')
      : tsBaseUrl,
    publicMcpUrl: effectiveMcpUrl,
    gatewayPort,
  };
}

export function enableTailscaleFunnel({
  gatewayPort,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  spawnSyncImpl = spawnSync,
} = {}) {
  const cliPath = locateTailscaleCli(env, { platform, existsSyncImpl, spawnSyncImpl });
  if (!cliPath) {
    return {
      ok: false,
      code: 'ERR_TAILSCALE_NOT_FOUND',
      detail: 'Tailscale CLI was not found. Install Tailscale (macOS App / Homebrew / Linux package) or set GEMINI_WEB_ACP_PUBLIC_MCP_URL for a custom HTTPS tunnel.',
    };
  }

  const tsEnv = sanitizeTailscaleEnv(env);
  let runRes = spawnSyncImpl(cliPath, ['funnel', '--bg', '--yes', String(gatewayPort)], {
    encoding: 'utf8',
    timeout: 15_000,
    env: tsEnv,
  });
  if (runRes?.status !== 0 && /unknown flag|flag provided but not defined/i.test(String(runRes?.stderr || ''))) {
    runRes = spawnSyncImpl(cliPath, ['funnel', '--bg', String(gatewayPort)], {
      encoding: 'utf8',
      timeout: 15_000,
      env: tsEnv,
    });
  }

  const combinedOut = [runRes?.stdout, runRes?.stderr].filter(Boolean).join('\n').trim();
  if (runRes?.status !== 0) {
    let detail = combinedOut || `tailscale funnel exited with status ${runRes?.status ?? 'unknown'}`;
    if (/funnel.*not enabled|\bf\/funnel\?node=/i.test(detail)) {
      const stRes = spawnSyncImpl(cliPath, ['status', '--json'], { encoding: 'utf8', timeout: 4_000, env: tsEnv });
      const loginName = parseTailscaleLoginName(safeParseJson(stRes?.stdout));
      const accountHint = loginName
        ? `Tip: Sign into Tailscale Admin in your browser as "${loginName}" (matching this machine's tailnet account) — opening the activation link under a different browser account returns "404 node not found".`
        : 'Tip: Ensure your browser is signed into the exact same Tailscale account as this machine — an account mismatch returns "404 node not found".';
      detail = `${detail}\n\n${accountHint}`;
    }
    return {
      ok: false,
      code: 'ERR_TAILSCALE_FUNNEL_FAILED',
      detail,
    };
  }

  const status = getTunnelStatus({ gatewayPort, env, platform, existsSyncImpl, spawnSyncImpl });
  return {
    ok: true,
    cliPath,
    output: combinedOut,
    status,
  };
}

export function disableTailscaleFunnel({
  gatewayPort,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  spawnSyncImpl = spawnSync,
} = {}) {
  const cliPath = locateTailscaleCli(env, { platform, existsSyncImpl, spawnSyncImpl });
  if (!cliPath) {
    return {
      ok: false,
      code: 'ERR_TAILSCALE_NOT_FOUND',
      detail: 'Tailscale CLI was not found.',
    };
  }

  const tsEnv = sanitizeTailscaleEnv(env);
  let runRes = spawnSyncImpl(cliPath, ['funnel', '--https=443', 'off'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: tsEnv,
  });
  if (runRes?.status !== 0) {
    runRes = spawnSyncImpl(cliPath, ['funnel', 'reset'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: tsEnv,
    });
  }
  const combinedOut = [runRes?.stdout, runRes?.stderr].filter(Boolean).join('\n').trim();
  if (runRes?.status !== 0) {
    return {
      ok: false,
      code: 'ERR_TAILSCALE_FUNNEL_OFF_FAILED',
      detail: combinedOut || `tailscale funnel off exited with status ${runRes?.status ?? 'unknown'}`,
    };
  }
  const status = getTunnelStatus({ gatewayPort, env, platform, existsSyncImpl, spawnSyncImpl });
  return {
    ok: true,
    cliPath,
    output: combinedOut,
    status,
  };
}

export function formatTunnelSetupGuide({
  status,
  gatewayPort,
  chipAppName = DEFAULT_NATIVE_MCP_CHIP_NAME,
  secretFile = '',
  copiedSecret = false,
} = {}) {
  const mcpUrl = status?.publicMcpUrl || `<your-https-tunnel>/mcp`;
  const lines = [
    `Isolated Native MCP Gateway: 127.0.0.1:${gatewayPort} (zero /internal/* routes exposed)`,
    `Tunnel Status: ${status?.funnelActive ? 'ACTIVE' : 'INACTIVE'} (${status?.provider || 'none'}${status?.backendState ? `, state=${status.backendState}` : ''}${status?.loginName ? `, account=${status.loginName}` : ''})`,
    `Public Streamable HTTP MCP URL: ${mcpUrl}`,
    ...(secretFile
      ? [`OAuth / Bearer Passcode File: ${secretFile} (mode 0600)${copiedSecret ? ' [copied to clipboard]' : ''}`]
      : []),
    '',
    'Bind once in Gemini Custom Apps (Cloud MCP):',
    '  1. Open Gemini Settings -> Connected Apps -> Add Custom MCP -> Cloud MCP',
    `  2. Enter Server URL: ${mcpUrl} (Gemini auto-discovers app name "${chipAppName}" from serverInfo)`,
    '  3. Complete the OAuth 2.1 PKCE consent prompt using the passcode above (tip: pass --copy-secret to copy it to clipboard)',
    '  4. Default `/transport auto` switches automatically to native Cloud MCP once bound & online, and falls back to 127.0.0.1 loopback when offline.',
  ];
  return lines.join('\n');
}
