import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { resolveMcpBridgeUrl, startMcpBridge } from '../src/mcp-bridge.mjs';

function collectOutput() {
  const chunks = [];
  return {
    stream: new Writable({
      write(chunk, _enc, cb) { chunks.push(chunk); cb(); },
    }),
    text: () => chunks.join('').trim(),
    lines: () => chunks.join('').trim().split('\n').filter(Boolean),
  };
}

function makeGateway({ secret, sessionSeed }) {
  const sseWaiters = [];
  const server = createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${secret}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body);
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sessionSeed });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } } } }));
        } else if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sessionSeed });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'read_tool_manifest' }, { name: 'run_shell' }] } }));
        } else if (msg.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sessionSeed });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'bridge-ok' }] } }));
        } else {
          res.writeHead(202);
          res.end();
        }
      });
      return;
    }
    if (req.method === 'GET' && String(req.headers.accept || '').includes('text/event-stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(':ok\n\n');
      sseWaiters.push(res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    server,
    sseWaiters,
    pushEvent(evt) {
      for (const res of sseWaiters) res.write(`data: ${JSON.stringify(evt)}\n\n`);
    },
  };
}

test('resolveMcpBridgeUrl overrides the daemon port with the gateway port', () => {
  assert.equal(
    resolveMcpBridgeUrl({ GEMINI_WEB_ACP_URL: 'http://127.0.0.1:18769', GEMINI_WEB_ACP_NATIVE_MCP_PORT: '18770' }),
    'http://127.0.0.1:18770/mcp',
  );
  assert.equal(
    resolveMcpBridgeUrl({ GEMINI_WEB_ACP_BRIDGE_URL: 'https://example.ts.net/mcp' }),
    'https://example.ts.net/mcp',
  );
});

test('mcp-bridge forwards stdio JSON-RPC to the gateway with bearer auth, session header, and SSE notifications', async () => {
  const secret = 'nmcp_bridge_fixture_secret_0123456789abcdef';
  const sessionSeed = 'bridge-session-1';
  const gw = makeGateway({ secret, sessionSeed });
  await new Promise((resolve) => { gw.server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${gw.server.address().port}/mcp`;

  const stateDir = mkdtempSync(join(tmpdir(), 'gwa-mcp-bridge-'));
  writeFileSync(join(stateDir, 'native-mcp-secret.txt'), `${secret}\n`, { mode: 0o600 });
  const env = { GEMINI_WEB_ACP_DIR: stateDir };

  const out = collectOutput();
  const fakeStdin = new Readable({ read() {} });
  const rl = startMcpBridge({
    input: fakeStdin,
    output: out.stream,
    env,
    url,
    healthUrl: url.replace(/\/mcp$/, '/internal/health'),
  });

  try {
    fakeStdin.push(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0' } } })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    fakeStdin.push(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    fakeStdin.push(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    fakeStdin.push(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_tool_manifest', arguments: {} } })}\n`);
    await new Promise((r) => setTimeout(r, 60));

    const lines = out.lines().map((l) => JSON.parse(l));
    const init = lines.find((m) => m.id === 1);
    assert.equal(init?.result?.protocolVersion, '2025-06-18');
    const list = lines.find((m) => m.id === 2);
    assert.deepEqual(list?.result?.tools?.map((t) => t.name), ['read_tool_manifest', 'run_shell']);
    const call = lines.find((m) => m.id === 3);
    assert.equal(call?.result?.content?.[0]?.text, 'bridge-ok');

    // SSE notification passthrough
    gw.pushEvent({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    await new Promise((r) => setTimeout(r, 60));
    const notify = out.lines().map((l) => JSON.parse(l)).find((m) => m.method === 'notifications/tools/list_changed');
    assert.ok(notify, 'SSE tools/list_changed must be forwarded to stdout');

    // garbage line must not crash the bridge
    fakeStdin.push('not-json\n');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(out.lines().filter((l) => l === 'not-json').length, 0, 'non-JSON stdin lines are dropped silently');
  } finally {
    fakeStdin.push(null);
    rl.close();
    await new Promise((r) => setTimeout(r, 40)); // let stdin-close DELETE + SSE abort settle
    for (const res of gw.sseWaiters.splice(0)) res.destroy(); // SSE connections never end on their own
    await new Promise((r) => gw.server.close(r));
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('mcp-bridge surfaces the gateway 401 instead of swallowing it', async () => {
  const gw = makeGateway({ secret: 'nmcp_expected_secret_0123456789abcdef', sessionSeed: 's' });
  await new Promise((resolve) => { gw.server.listen(0, '127.0.0.1', resolve); });
  const port = gw.server.address().port;
  const stateDir = mkdtempSync(join(tmpdir(), 'gwa-mcp-bridge-401-'));
  writeFileSync(join(stateDir, 'native-mcp-secret.txt'), 'nmcp_wrong_secret_0123456789abcdef\n', { mode: 0o600 });
  const env = { GEMINI_WEB_ACP_DIR: stateDir };

  const out = collectOutput();
  const fakeStdin = new Readable({ read() {} });
  const rl = startMcpBridge({
    input: fakeStdin,
    output: out.stream,
    env,
    url: `http://127.0.0.1:${port}/mcp`,
    enableSseNotifications: false,
  });

  try {
    fakeStdin.push(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0' } } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    // The gateway answers 401 with a JSON body; the bridge forwards it verbatim so
    // the host sees the exact rejection instead of a silent hang.
    const bodies = out.lines().map((l) => JSON.parse(l));
    const rejected = bodies.find((m) => m?.error === 'unauthorized');
    assert.ok(rejected, 'gateway 401 body must be forwarded verbatim to the host');
  } finally {
    fakeStdin.push(null);
    rl.close();
    await new Promise((r) => gw.server.close(r));
    rmSync(stateDir, { recursive: true, force: true });
  }
});
