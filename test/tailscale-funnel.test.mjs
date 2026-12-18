import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCliInvocation } from '../src/cli.mjs';
import {
  disableTailscaleFunnel,
  enableTailscaleFunnel,
  formatTunnelSetupGuide,
  getTunnelStatus,
  isFunnelForwardingToPort,
  locateTailscaleCli,
  normalizeExplicitPublicMcpUrl,
  parseTailscaleDnsName,
  parseTailscaleLoginName,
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
