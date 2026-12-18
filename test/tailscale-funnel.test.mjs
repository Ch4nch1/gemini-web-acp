import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCliInvocation } from '../src/cli.mjs';
import {
  disableTailscaleFunnel,
  enableTailscaleFunnel,
  formatTunnelSetupGuide,
  getTunnelStatus,
  getTunnelStatusAsync,
  isFunnelForwardingToPort,
  locateTailscaleCli,
  normalizeExplicitPublicMcpUrl,
  parseTailscaleDnsName,
  parseTailscaleLoginName,
  sanitizeTailscaleEnv,
} from '../src/tailscale-funnel.mjs';

const makeUrl = (proto, host, path = '') => `${[proto, '', host].join('/')}${path}`;

test('locateTailscaleCli honors explicit env override, PATH lookup, and macOS app bundle fallback', () => {
  const fromEnv = locateTailscaleCli(
    { GEMINI_WEB_ACP_TAILSCALE_BIN: '/opt/custom/tailscale' },
    {
      platform: 'darwin',
      existsSyncImpl: (p) => p === '/opt/custom/tailscale',
      spawnSyncImpl: () => ({ status: 1, stdout: '' }),
    },
  );
  assert.equal(fromEnv, '/opt/custom/tailscale');

  const fromMacApp = locateTailscaleCli(
    {},
    {
      platform: 'darwin',
      existsSyncImpl: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      spawnSyncImpl: () => ({ status: 1, stdout: '' }),
    },
  );
  assert.equal(fromMacApp, '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
});

test('parseTailscaleDnsName and isFunnelForwardingToPort detect active port-18770 Funnel accurately', () => {
  const dns = parseTailscaleDnsName({
    BackendState: 'Running',
    Self: { DNSName: 'devbox.tail9999.ts.net.' },
  });
  assert.equal(dns, 'devbox.tail9999.ts.net');

  const loopbackTarget = makeUrl('http:', '127.0.0.1:18770');
  const funnelPayload = {
    AllowFunnel: { 'devbox.tail9999.ts.net:443': true },
    Web: {
      'devbox.tail9999.ts.net:443': {
        Handlers: {
          '/': { Proxy: loopbackTarget },
        },
      },
    },
  };
  assert.equal(isFunnelForwardingToPort(funnelPayload, 18770), true);
  assert.equal(isFunnelForwardingToPort(funnelPayload, 18769), false);
  assert.equal(
    isFunnelForwardingToPort({ ...funnelPayload, AllowFunnel: { 'devbox.tail9999.ts.net:443': false } }, 18770),
    false,
  );
});

test('getTunnelStatus, enableTailscaleFunnel, and disableTailscaleFunnel handle flag fallbacks and custom URLs', () => {
  const customHost = 'mcp-relay.internal';
  const customUrl = makeUrl('https:', customHost, '/');
  assert.equal(normalizeExplicitPublicMcpUrl(customUrl), makeUrl('https:', customHost, '/mcp'));
  assert.equal(normalizeExplicitPublicMcpUrl(makeUrl('http:', customHost, '/mcp')), null);

  const customOnly = getTunnelStatus({
    gatewayPort: 18770,
    env: { GEMINI_WEB_ACP_PUBLIC_MCP_URL: makeUrl('https:', customHost) },
    existsSyncImpl: () => false,
    spawnSyncImpl: () => ({ status: 1, stdout: '' }),
  });
  assert.equal(customOnly.funnelActive, true);
  assert.equal(customOnly.provider, 'custom');
  assert.equal(customOnly.publicMcpUrl, makeUrl('https:', customHost, '/mcp'));

  const loopbackTarget = makeUrl('http:', '127.0.0.1:18770');
  let funnelEnabled = false;
  const mockSpawn = (_bin, args) => {
    if (args[0] === 'funnel' && args.includes('--yes')) {
      return { status: 2, stdout: '', stderr: 'flag provided but not defined: -yes' };
    }
    if (args[0] === 'funnel' && args.includes('--bg')) {
      funnelEnabled = true;
      return { status: 0, stdout: 'Funnel started in background', stderr: '' };
    }
    if (args[0] === 'funnel' && args.includes('--https=443')) {
      return { status: 1, stdout: '', stderr: 'unknown subcommand' };
    }
    if (args[0] === 'funnel' && args[1] === 'reset') {
      funnelEnabled = false;
      return { status: 0, stdout: 'Funnel reset', stderr: '' };
    }
    if (args[0] === 'status') {
      return {
        status: 0,
        stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'devbox.tail9999.ts.net.' } }),
      };
    }
    if (args[0] === 'funnel' && args[1] === 'status') {
      return {
        status: 0,
        stdout: JSON.stringify(
          funnelEnabled
            ? {
                AllowFunnel: { 'devbox.tail9999.ts.net:443': true },
                Web: { 'devbox.tail9999.ts.net:443': { Handlers: { '/': { Proxy: loopbackTarget } } } },
              }
            : {},
        ),
      };
    }
    return { status: 1, stdout: '' };
  };

  const enabled = enableTailscaleFunnel({
    gatewayPort: 18770,
    platform: 'darwin',
    existsSyncImpl: (p) => p === '/opt/homebrew/bin/tailscale',
    spawnSyncImpl: mockSpawn,
  });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.status.funnelActive, true);
  assert.equal(enabled.status.publicMcpUrl, makeUrl('https:', 'devbox.tail9999.ts.net', '/mcp'));

  const guide = formatTunnelSetupGuide({
    status: { ...enabled.status, loginName: 'alice@example.org' },
    gatewayPort: 18770,
    secretFile: '/tmp/state/native-mcp-secret.txt',
    copiedSecret: true,
  });
  assert.match(guide, /127\.0\.0\.1:18770/);
  assert.match(guide, /ACTIVE/);
  assert.match(guide, /account=alice@example\.org/);
  assert.match(guide, /\[copied to clipboard\]/);
  assert.match(guide, /Cloud MCP/);
  assert.match(guide, /Gemini Web Acp Native Mcp/);
  assert.match(guide, /\/transport auto/);

  assert.equal(
    parseTailscaleLoginName({
      Self: { UserID: 42 },
      User: { '42': { LoginName: 'alice@example.org' } },
    }),
    'alice@example.org',
  );

  const notEnabled = enableTailscaleFunnel({
    gatewayPort: 18770,
    platform: 'darwin',
    existsSyncImpl: (p) => p === '/opt/homebrew/bin/tailscale',
    spawnSyncImpl: (_bin, args) => {
      if (args[0] === 'status') {
        return {
          status: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { UserID: 42, DNSName: 'devbox.tail9999.ts.net.' },
            User: { '42': { LoginName: 'alice@example.org' } },
          }),
        };
      }
      return {
        status: 1,
        stdout: '',
        stderr: `Funnel is not enabled on your tailnet.\nTo enable, visit: ${makeUrl('https:', 'login.tailscale.com', '/f/funnel?node=nExample123')}`,
      };
    },
  });
  assert.equal(notEnabled.ok, false);
  assert.match(notEnabled.detail, /alice@example\.org/);
  assert.match(notEnabled.detail, /404 node not found/);

  const disabled = disableTailscaleFunnel({
    gatewayPort: 18770,
    platform: 'darwin',
    existsSyncImpl: (p) => p === '/opt/homebrew/bin/tailscale',
    spawnSyncImpl: mockSpawn,
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.status.funnelActive, false);
  assert.deepEqual(classifyCliInvocation(['tunnel', 'status', '--json']), {
    mode: 'tunnel',
    args: ['status', '--json'],
  });
});

test('getTunnelStatus and getTunnelStatusAsync strip launchd XPC env vars before invoking Tailscale CLI', async () => {
  const dirtyEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/home',
    XPC_SERVICE_NAME: 'com.gemini-web-acp.daemon',
    XPC_FLAGS: '0x0',
    LAUNCH_JOB_LABEL: 'com.gemini-web-acp.daemon',
    __CFBundleIdentifier: 'com.example.host',
  };
  const cleaned = sanitizeTailscaleEnv(dirtyEnv);
  assert.equal(cleaned.XPC_SERVICE_NAME, undefined);
  assert.equal(cleaned.XPC_FLAGS, undefined);
  assert.equal(cleaned.LAUNCH_JOB_LABEL, undefined);
  assert.equal(cleaned.__CFBundleIdentifier, undefined);
  assert.equal(cleaned.HOME, '/tmp/home');
  assert.equal(cleaned.TERM, 'xterm-256color');

  const statusJson = JSON.stringify({
    BackendState: 'Running',
    Self: { UserID: 1, DNSName: 'macbook.tail1234.ts.net.' },
    User: { '1': { LoginName: 'dev@example.org' } },
  });
  const funnelJson = JSON.stringify({
    AllowFunnel: { 'macbook.tail1234.ts.net:443': true },
    Web: { 'macbook.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18770' } } } },
  });

  const syncEnvs = [];
  const syncStatus = getTunnelStatus({
    gatewayPort: 18770,
    env: dirtyEnv,
    platform: 'darwin',
    existsSyncImpl: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    spawnSyncImpl: (bin, args, opts) => {
      if (bin === 'which') return { status: 1, stdout: '' };
      syncEnvs.push(opts?.env);
      if (args[0] === 'status') return { status: 0, stdout: statusJson };
      if (args[0] === 'funnel') return { status: 0, stdout: funnelJson };
      return { status: 1, stdout: '' };
    },
  });
  assert.equal(syncStatus.funnelActive, true);
  assert.equal(syncStatus.dnsName, 'macbook.tail1234.ts.net');
  assert.equal(syncEnvs.length, 2);
  for (const e of syncEnvs) {
    assert.equal(e.XPC_SERVICE_NAME, undefined);
    assert.equal(e.TERM, 'xterm-256color');
  }

  const asyncEnvs = [];
  const asyncStatus = await getTunnelStatusAsync({
    gatewayPort: 18770,
    env: dirtyEnv,
    platform: 'darwin',
    existsSyncImpl: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    execFileImpl: (bin, args, opts, cb) => {
      if (bin === 'which') return cb(new Error('not found'), '', '');
      asyncEnvs.push(opts?.env);
      if (args[0] === 'status') return cb(null, statusJson, '');
      if (args[0] === 'funnel') return cb(null, funnelJson, '');
      return cb(new Error('unexpected'), '', '');
    },
  });
  assert.equal(asyncStatus.funnelActive, true);
  assert.equal(asyncStatus.dnsName, 'macbook.tail1234.ts.net');
  assert.equal(asyncEnvs.length, 2);
  for (const e of asyncEnvs) {
    assert.equal(e.XPC_SERVICE_NAME, undefined);
    assert.equal(e.TERM, 'xterm-256color');
  }
});
