import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SessionMcpRegistry,
  normalizeMcpServers,
  qualifyToolName,
} from '../src/mcp-stdio.mjs';

const FAKE_SERVER = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } });
  if (msg.method === 'tools/list') return reply({ tools: [
    { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  ] });
  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    if (msg.params?.name === 'fail') return reply({ isError: true, content: [{ type: 'text', text: 'boom' }] });
    return reply({ content: [{ type: 'text', text: 'echo:' + String(args.text ?? '') }] });
  }
  reply({});
});
`;

function fakeServerDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-mcp-'));
  const file = join(dir, 'server.mjs');
  writeFileSync(file, FAKE_SERVER);
  return { dir, file };
}

test('normalizeMcpServers keeps only absolute stdio descriptors and drops the unstable acp transport', () => {
  const { dir, file } = fakeServerDir();
  try {
    const servers = normalizeMcpServers([
      { type: 'acp', name: 't3-code', serverId: 't3-code' },
      { name: 'host', command: process.execPath, args: [file, '--flag'], env: [{ name: 'TOKEN', value: 'secret-value' }] },
      { name: 'host', command: process.execPath, args: [file] },
      { name: 'relative', command: 'node', args: [] },
      { name: 'bad-args', command: process.execPath, args: [file, 1] },
    ]);
    assert.deepEqual(servers.map((s) => s.name), ['host']);
    assert.deepEqual(servers[0].env, { TOKEN: 'secret-value' });
    assert.equal(qualifyToolName('my host', 'echo'), 'my_host__echo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session registry lists, routes, and isolates host MCP tools per session', async () => {
  const { dir, file } = fakeServerDir();
  const logs = [];
  const registry = new SessionMcpRegistry({ log: (entry) => logs.push(entry) });
  try {
    registry.setServers('session-a', [{ name: 'host', command: process.execPath, args: [file] }]);
    const tools = await registry.listTools('session-a');
    assert.deepEqual(tools.map((t) => t.name), ['host__echo', 'host__fail']);
    assert.equal(registry.ownsTool('session-a', 'host__echo'), true);
    assert.equal(registry.ownsTool('session-b', 'host__echo'), false);

    const ok = await registry.callTool('session-a', 'host__echo', { text: 'hi' });
    assert.equal(ok.isError, false);
    assert.equal(ok.output, 'echo:hi');

    const bad = await registry.callTool('session-a', 'host__fail', {});
    assert.equal(bad.isError, true);
    assert.equal(bad.output, 'boom');

    await assert.rejects(
      registry.callTool('session-a', 'host__missing', {}),
      { code: 'ERR_MCP_TOOL_UNKNOWN' },
    );
    await assert.rejects(
      registry.callTool('session-b', 'host__echo', { text: 'x' }),
      { code: 'ERR_MCP_TOOL_UNKNOWN' },
    );
    assert.ok(!JSON.stringify(logs).includes('secret-value'));
  } finally {
    registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replacing or closing a session stops its MCP child processes', async () => {
  const { dir, file } = fakeServerDir();
  const clients = [];
  const registry = new SessionMcpRegistry({
    createClient: () => {
      const client = {
        closed: false,
        async initialize() {},
        async listTools() {
          return [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }];
        },
        async callTool() { return { isError: false, output: 'ok' }; },
        close() { this.closed = true; },
      };
      clients.push(client);
      return client;
    },
  });
  try {
    registry.setServers('s', [{ name: 'a', command: process.execPath, args: [file] }]);
    await registry.listTools('s');
    assert.equal(clients.length, 1);
    registry.setServers('s', [{ name: 'b', command: process.execPath, args: [file] }]);
    assert.equal(clients[0].closed, true);
    await registry.listTools('s');
    assert.equal(clients.length, 2);
    registry.closeSession('s');
    assert.equal(clients[1].closed, true);
  } finally {
    registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
