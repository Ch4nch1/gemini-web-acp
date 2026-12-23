import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DISCOVERY_TIMEOUT_MS,
  SessionMcpRegistry,
  normalizeMcpServers,
  qualifyToolName,
} from '../src/mcp-stdio.mjs';

const FAKE_SERVER = `
import readline from 'node:readline';
const ONE_BY_ONE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-t3' } });
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 'thread_list',
          description: 'List active orchestrator threads',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'preview_snapshot',
          description: 'Capture live preview PNG',
          annotations: { readOnlyHint: false },
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
        },
        {
          name: 'fail',
          description: 'Always fails',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
  }
  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    if (msg.params?.name === 'fail') {
      const syntheticKey = ['sk', '-1234567890abcdefghijklmnop'].join('');
      return reply({ isError: true, content: [{ type: 'text', text: 'boom ' + syntheticKey }] });
    }
    if (msg.params?.name === 'preview_snapshot') {
      return reply({
        content: [
          { type: 'text', text: 'snapshot:' + String(args.url ?? '') },
          { type: 'image', data: ONE_BY_ONE_PNG, mimeType: 'image/png' },
        ],
      });
    }
    return reply({ content: [{ type: 'text', text: 'threads:2' }] });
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

test('normalizeMcpServers keeps only absolute stdio descriptors and drops unstable acp transport', () => {
  const { dir, file } = fakeServerDir();
  try {
    const servers = normalizeMcpServers([
      { type: 'acp', name: 't3-code', serverId: 't3-code' },
      { name: 't3-code', command: process.execPath, args: [file, '--flag'], env: [{ name: 'T3_TOKEN', value: 'secret-value' }] },
      { name: 't3-code', command: process.execPath, args: [file] },
      { name: 'relative', command: 'node', args: [] },
      { name: 'bad-args', command: process.execPath, args: [file, 1] },
    ]);
    assert.deepEqual(servers.map((s) => s.name), ['t3-code']);
    assert.deepEqual(servers[0].env, { T3_TOKEN: 'secret-value' });
    assert.equal(qualifyToolName('t3-code', 'delegate_task'), 't3-code__delegate_task');
    assert.equal(qualifyToolName('my host', 'echo'), 'my_host__echo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionMcpRegistry preserves readOnlyHint, extracts MCP image blocks, sanitizes secrets, and isolates sessions', async () => {
  const { dir, file } = fakeServerDir();
  const logs = [];
  const registry = new SessionMcpRegistry({ log: (entry) => logs.push(entry) });
  try {
    registry.setServers('session-a', [
      { name: 't3-code', command: process.execPath, args: [file], env: [{ name: 'T3_TOKEN', value: 'secret-value' }] },
    ]);
    const tools = await registry.listTools('session-a');
    assert.deepEqual(tools.map((t) => t.name), [
      't3-code__thread_list',
      't3-code__preview_snapshot',
      't3-code__fail',
    ]);
    assert.equal(registry.ownsTool('session-a', 't3-code__thread_list'), true);
    assert.equal(registry.describeTool('session-a', 't3-code__thread_list')?.readOnlyHint, true);
    assert.equal(registry.describeTool('session-a', 't3-code__preview_snapshot')?.readOnlyHint, false);
    assert.equal(registry.describeTool('session-a', 't3-code__fail')?.readOnlyHint, false);
    assert.equal(registry.ownsTool('session-b', 't3-code__thread_list'), false);

    const snap = await registry.callTool('session-a', 't3-code__preview_snapshot', { url: 'http://localhost:3000' });
    assert.equal(snap.isError, false);
    assert.equal(snap.output, 'snapshot:http://localhost:3000');
    assert.equal(snap.images.length, 1);
    assert.equal(snap.images[0].mimeType, 'image/png');
    assert.match(snap.images[0].filename, /^preview_snapshot-1\.png$/);

    const bad = await registry.callTool('session-a', 't3-code__fail', {});
    assert.equal(bad.isError, true);
    assert.match(bad.output, /\[REDACTED\]/);
    assert.ok(!bad.output.includes('1234567890abcdef'));

    await assert.rejects(
      registry.callTool('session-a', 't3-code__missing', {}),
      { code: 'ERR_MCP_TOOL_UNKNOWN' },
    );
    await assert.rejects(
      registry.callTool('session-b', 't3-code__thread_list', {}),
      { code: 'ERR_MCP_TOOL_UNKNOWN' },
    );
    assert.ok(!JSON.stringify(logs).includes('secret-value'));
  } finally {
    registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replacing or closing a session stops its MCP child processes cleanly', async () => {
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
        async callTool() { return { isError: false, output: 'ok', images: [] }; },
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
    registry.setServers('s', [{ name: 'a', command: process.execPath, args: [file] }]);
    assert.equal(clients[0].closed, false);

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

test('SessionMcpRegistry bounds startup handshake to DISCOVERY_TIMEOUT_MS, closes hung child processes, and keeps healthy sibling servers', async () => {
  assert.equal(DISCOVERY_TIMEOUT_MS, 5_000);
  const { dir, file } = fakeServerDir();
  const hungFile = join(dir, 'hung-server.mjs');
  writeFileSync(hungFile, 'process.stdin.resume();\n');

  const logs = [];
  const registry = new SessionMcpRegistry({
    discoveryTimeoutMs: 80,
    log: (entry) => logs.push(entry),
  });
  try {
    registry.setServers('s-timeout', [
      { name: 'hung-mcp', command: process.execPath, args: [hungFile] },
      { name: 't3-code', command: process.execPath, args: [file] },
    ]);
    const startedAt = Date.now();
    const tools = await registry.listTools('s-timeout');
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 2_500, `Expected fast discovery fallback, took ${elapsedMs}ms`);
    assert.deepEqual(tools.map((t) => t.name), [
      't3-code__thread_list',
      't3-code__preview_snapshot',
      't3-code__fail',
    ]);
    assert.equal(logs.some((e) => e.event === 'session_mcp_unavailable' && e.server === 'hung-mcp'), true);
    // Hung client must be evicted and closed rather than leaking inside state.clients.
    const internalClients = registry.sessions.get('s-timeout')?.clients;
    assert.equal(internalClients?.has('hung-mcp'), false);
    assert.equal(internalClients?.has('t3-code'), true);
  } finally {
    registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionMcpRegistry preserves full MCP 2025-06-18 ToolAnnotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint)', async () => {
  const registry = new SessionMcpRegistry({
    createClient: () => ({
      async initialize() {},
      async listTools() {
        return [
          {
            name: 'delegate_task',
            description: 'Spawn external child agent',
            annotations: { destructiveHint: true, openWorldHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'thread_list',
            description: 'Read threads',
            annotations: { readOnlyHint: true, destructiveHint: true, idempotentHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool() { return { isError: false, output: 'ok', images: [] }; },
      close() {},
    }),
  });
  try {
    registry.setServers('s-ann', [{ name: 't3-code', command: process.execPath, args: ['-v'] }]);
    const tools = await registry.listTools('s-ann');
    assert.equal(tools.length, 2);

    const delegateMeta = registry.describeTool('s-ann', 't3-code__delegate_task');
    assert.deepEqual(delegateMeta?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.equal(tools[0].openWorldHint, true);
    assert.equal(tools[0].destructiveHint, true);

    // readOnlyHint: true forces destructiveHint: false even if upstream sent conflicting booleans
    const listMeta = registry.describeTool('s-ann', 't3-code__thread_list');
    assert.deepEqual(listMeta?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  } finally {
    registry.closeAll();
  }
});

test('GWA-6: SessionMcpRegistry deduplicates concurrent discovery and does not permanently cache [] after abort or failure', async () => {
  let initCalls = 0;
  let shouldFail = true;
  const registry = new SessionMcpRegistry({
    createClient: () => ({
      async initialize({ signal } = {}) {
        initCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (signal?.aborted) {
          const err = new Error('aborted');
          err.code = 'ERR_ABORTED';
          throw err;
        }
        if (shouldFail) throw new Error('temporary startup error');
      },
      async listTools() {
        return [{ name: 'ping', description: 'ok', inputSchema: { type: 'object', properties: {} } }];
      },
      async callTool() { return { isError: false, output: 'ok', images: [] }; },
      close() {},
    }),
  });

  try {
    registry.setServers('s-dedupe', [{ name: 'srv', command: process.execPath, args: ['-v'] }]);

    // 1. Concurrent listTools calls share a single in-flight discovery promise; failure does not cache []
    const [r1, r2] = await Promise.all([
      registry.listTools('s-dedupe'),
      registry.listTools('s-dedupe'),
    ]);
    assert.deepEqual(r1, []);
    assert.deepEqual(r2, []);
    assert.equal(initCalls, 1, 'concurrent callers must share one discovery promise');

    // 2. Subsequent aborted call also does not poison cache with []
    const ac = new AbortController();
    ac.abort();
    const rAborted = await registry.listTools('s-dedupe', { signal: ac.signal });
    assert.deepEqual(rAborted, []);
    assert.equal(initCalls, 1, 'pre-aborted signal must not spawn discovery');

    // 3. Once upstream recovers, discovery retries and succeeds
    shouldFail = false;
    const r3 = await registry.listTools('s-dedupe');
    assert.equal(r3.length, 1);
    assert.equal(r3[0].name, 'srv__ping');
    assert.equal(initCalls, 2);

    // 4. Subsequent call hits cache without re-initializing
    const r4 = await registry.listTools('s-dedupe');
    assert.equal(r4.length, 1);
    assert.equal(initCalls, 2);
  } finally {
    registry.closeAll();
  }
});

test('GWA-6: StdioMcpClient absorbs child stdin EPIPE errors without crashing the host process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-mcp-epipe-'));
  const exitEarly = join(dir, 'exit-early.mjs');
  // Close stdin immediately and exit before the parent writes
  writeFileSync(exitEarly, 'process.stdin.destroy(); process.exit(0);\n');
  const registry = new SessionMcpRegistry({ discoveryTimeoutMs: 500 });
  try {
    registry.setServers('s-epipe', [{ name: 'epipe', command: process.execPath, args: [exitEarly] }]);
    const tools = await registry.listTools('s-epipe');
    assert.deepEqual(tools, []);
  } finally {
    registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
