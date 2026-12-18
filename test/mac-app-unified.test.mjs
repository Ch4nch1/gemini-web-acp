import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { classifyCliInvocation, configureT3Settings } from '../src/cli.mjs';
import { repoRoot } from '../src/constants.mjs';
import { createMacDaemonBackend, serveMacAcp } from '../src/mac-app/acp.mjs';
import { T3_MAC_PROVIDER_ID, detectInstalledGeminiMacApp, swiftDir } from '../src/mac-app/config.mjs';
import { MacTaskCoordinator, SilentApprover } from '../src/mac-app/coordinator.mjs';
import { CuaMcpBridge } from '../src/mac-app/cua-proxy.mjs';
import { createMacDaemonServer, listenMacWithSandboxFallback } from '../src/mac-app/daemon.mjs';
import { startMcpShim } from '../src/mac-app/mcp-shim.mjs';
import { MacTaskStore } from '../src/mac-app/store.mjs';

function createRpcPeer(inputStream, outputStream) {
  const rl = readline.createInterface({ input: outputStream, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined && msg.method) {
      notifications.push(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let nextId = 1;
  return {
    notifications,
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        inputStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      inputStream.end();
      rl.close();
    },
  };
}

test('CLI routes all unified mac-app subcommands and configureT3Settings registers dual Web + Mac providers when includeMacApp=true', () => {
  for (const sub of [
    'mac-acp',
    'mac-daemon',
    'stop-mac-daemon',
    'restart-mac-daemon',
    'mcp-shim',
    'build-ax',
    'authorize-ax',
    'install-cua',
    'mac-status',
  ]) {
    assert.deepEqual(classifyCliInvocation([sub, '--force']), {
      mode: sub,
      args: ['--force'],
    });
  }

  const tmp = mkdtempSync(join(tmpdir(), 'gwa-dual-t3-'));
  try {
    mkdirSync(join(tmp, 'userdata'), { recursive: true });
    const settingsPath = join(tmp, 'userdata', 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ providerInstances: {} }, null, 2));

    const res = configureT3Settings({
      t3BaseDir: tmp,
      commandPath: '/Users/test/.local/bin/gemini-web-acp',
      apply: true,
      includeMacApp: true,
      backupRoot: join(tmp, 'backups'),
    });
    assert.equal(res.applied, true);
    assert.equal(res.macProviderId, T3_MAC_PROVIDER_ID);

    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(parsed.providerInstances['gemini-web-acp'].config.commandArgs, ['acp']);
    assert.deepEqual(parsed.providerInstances[T3_MAC_PROVIDER_ID].config.commandArgs, ['mac-acp']);

    const removed = configureT3Settings({
      t3BaseDir: tmp,
      apply: true,
      remove: true,
      includeMacApp: true,
      backupRoot: join(tmp, 'backups'),
    });
    assert.equal(removed.removed, true);
    const afterRemove = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterRemove.providerInstances['gemini-web-acp'], undefined);
    assert.equal(afterRemove.providerInstances[T3_MAC_PROVIDER_ID], undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mac-acp satisfies T3 Code side-effect-free discovery probe contract', async () => {
  const calls = [];
  const backend = new Proxy({}, {
    get: (_t, prop) => (...args) => { calls.push({ prop, args }); },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveMacAcp({ input, output, backend });
  const peer = createRpcPeer(input, output);

  try {
    const init = await peer.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 't3-code-provider-test', version: '0.0.0' },
    });
    assert.equal(init.result.protocolVersion, 1);

    const sess = await peer.call('session/new', {
      cwd: '/tmp/mac-probe',
      mcpServers: [{
        name: 't3-code',
        command: '/test/t3',
        args: ['bridge'],
        env: [{ name: 'T3_ACP_MCP_AUTHORIZATION', value: 'probe-secret' }],
      }],
    });
    assert.ok(sess.result.sessionId);
    assert.ok(!JSON.stringify(sess).includes('probe-secret'));
    assert.deepEqual(calls, []);
  } finally {
    peer.close();
    await serving;
  }
});

test('Unified mac-daemon /mcp + mcp-shim dynamically aggregates CUA + T3 SessionMcpRegistry tools, emits tools/list_changed over SSE, and slims Turn-1 envelope', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'gwa-mac-mcp-'));
  // Write a tiny real Node stdio MCP server representing T3 Code's host orchestration MCP
  const mockMcpScript = join(wsDir, 'mock-t3-mcp.mjs');
  writeFileSync(mockMcpScript, [
    "import readline from 'node:readline';",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    "  if (msg.id === undefined) return;",
    "  if (msg.method === 'initialize') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 't3host', version: '1.0.0' } } }) + '\\n');",
    "  } else if (msg.method === 'tools/list') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'worktree_status', description: 'Read T3 worktree status', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { branch: { type: 'string' } } } }] } }) + '\\n');",
    "  } else if (msg.method === 'tools/call' && msg.params?.name === 'worktree_status') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'clean worktree on ' + (msg.params.arguments?.branch || 'main') }] } }) + '\\n');",
    "  }",
    "});",
  ].join('\n'));

  const store = new MacTaskStore({ dbPath: ':memory:' });
  const token = 'm'.repeat(64);
  const sentAxPrompts = [];
  let releaseTurnRead = false;

  const fakeAx = {
    health: async () => ({ ok: true, accessibility: true, keyboard_events: true, gemini_running: true, app_version: '1.24.0', window_present: true, window_title: 'Gemini' }),
    approveOnce: async () => ({ ok: true, approved: false }),
    sendPrompt: async (req) => {
      sentAxPrompts.push(req);
      return { ok: true, sent: true, window_title: 'Gemini - Unified Mac Bridge', external_turns: [] };
    },
    readTurn: async () => {
      if (!releaseTurnRead) {
        return { ok: true, status: 'running', running: true, stop_present: true, partial_reply: 'Checking host MCP...' };
      }
      return { ok: true, status: 'completed', running: false, stop_present: false, reply: 'Checking host MCP... All clean!' };
    },
    stopTurn: async () => ({ ok: true, stopped: true }),
  };

  const cua = new CuaMcpBridge({ resolveScript: () => null });
  let coordinator;
  const approver = new SilentApprover({ ax: fakeAx, shouldSkip: () => Boolean(coordinator?.currentTaskId) });
  coordinator = new MacTaskCoordinator({
    store,
    ax: fakeAx,
    pollIntervalMs: 25,
    mcpSettleGraceMs: 20,
    onActivity: () => approver.touch(),
  });
  const daemon = createMacDaemonServer({ token, store, coordinator, approver, ax: fakeAx, cua });
  const endpoint = await listenMacWithSandboxFallback(daemon);

  // Start mcp-shim (representing Gemini.app's stdio MCP connection)
  const shimIn = new PassThrough();
  const shimOut = new PassThrough();
  const shimRl = startMcpShim({
    input: shimIn,
    output: shimOut,
    url: `${endpoint.url}/mcp`,
    token,
    fetchImpl: endpoint.fetchImpl,
    enableSseNotifications: true,
  });
  const shimPeer = createRpcPeer(shimIn, shimOut);

  // Start mac-acp (representing T3 Code's stdio ACP connection)
  const acpIn = new PassThrough();
  const acpOut = new PassThrough();
  const acpServing = serveMacAcp({
    input: acpIn,
    output: acpOut,
    backend: createMacDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl, autoSpawn: false }),
  });
  const acpPeer = createRpcPeer(acpIn, acpOut);

  try {
    // 1. Gemini.app initializes mcp-shim before any T3 session exists -> sees fallback CUA tool & listChanged: true
    const mcpInit = await shimPeer.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(mcpInit.result.capabilities.tools.listChanged, true);
    const initialTools = await shimPeer.call('tools/list', {});
    assert.deepEqual(initialTools.result.tools.map((t) => t.name), ['computer_use_status']);

    // 2. T3 Code opens a session with stdio `mcpServers` and submits a turn wrapped in T3 XML envelope
    await acpPeer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = await acpPeer.call('session/new', {
      cwd: wsDir,
      mcpServers: [{
        name: 't3host',
        command: process.execPath,
        args: ['--no-warnings', mockMcpScript],
      }],
    });
    const sid = created.result.sessionId;

    const promptPromise = acpPeer.call('session/prompt', {
      sessionId: sid,
      prompt: [{
        type: 'text',
        text: [
          '<t3_code_instructions>',
          'Long static T3 boilerplate '.repeat(80),
          '</t3_code_instructions>',
          '<user_request>',
          'Check T3 worktree status via MCP.',
          '</user_request>',
        ].join('\n'),
      }],
    });

    // Wait briefly for task submission & SSE `notifications/tools/list_changed`
    for (let i = 0; i < 30 && sentAxPrompts.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sentAxPrompts.length, 1);
    assert.equal(sentAxPrompts[0].directory, wsDir, 'Turn 1 must mount session cwd natively in Gemini.app');
    assert.doesNotMatch(sentAxPrompts[0].text, /<t3_code_instructions>/, 'Turn 1 must slim static T3 instructions');
    assert.match(sentAxPrompts[0].text, /Check T3 worktree status via MCP\./);

    for (let i = 0; i < 20 && !shimPeer.notifications.some((n) => n.method === 'notifications/tools/list_changed'); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      shimPeer.notifications.some((n) => n.method === 'notifications/tools/list_changed'),
      'mcp-shim must receive SSE notifications/tools/list_changed when T3 registers session mcpServers',
    );

    // 3. Gemini.app re-queries tools/list via mcp-shim -> sees BOTH computer_use_status AND t3host__worktree_status (no duplicate file tools!)
    const aggregatedTools = await shimPeer.call('tools/list', {});
    const aggNames = aggregatedTools.result.tools.map((t) => t.name);
    assert.deepEqual(aggNames, ['computer_use_status', 't3host__worktree_status']);

    // 4. Gemini.app calls `t3host__worktree_status` through mcp-shim -> executes on T3's stdio MCP and emits tool card to T3 Code!
    const callRes = await shimPeer.call('tools/call', {
      name: 't3host__worktree_status',
      arguments: { branch: 'feat/unified' },
    });
    assert.equal(callRes.result.isError, false);
    assert.equal(callRes.result.content[0].text, 'clean worktree on feat/unified');

    releaseTurnRead = true;
    const promptDone = await promptPromise;
    assert.equal(promptDone.result.stopReason, 'end_turn');

    const hostToolCard = acpPeer.notifications.find(
      (n) => n.params?.update?.sessionUpdate === 'tool_call' && String(n.params?.update?.title || '').includes('Host MCP: t3host__worktree_status'),
    );
    assert.ok(hostToolCard, 'T3 Code must receive live Host MCP tool_call card when Gemini.app invokes session MCP tool');
  } finally {
    shimRl.close();
    shimPeer.close();
    acpPeer.close();
    await acpServing;
    await endpoint.close();
    store.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('mac-acp /pull discovers, imports by title/current, replays on session/load, supports pre-marker /sync, and continues in-place', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'gwa-mac-pull-'));
  const store = new MacTaskStore({ dbPath: ':memory:' });
  const token = 'p'.repeat(64);

  const guiTurns = [
    { prompt: 'Compare Connected Folders vs MCP', reply: 'Keep Connected Folders for native file I/O.' },
    { prompt: 'How should T3 MCP tools enter Gemini.app?', reply: 'Aggregate them dynamically through mcp-shim.' },
  ];
  const sentPrompts = [];

  const fakeAx = {
    health: async () => ({ ok: true, accessibility: true, keyboard_events: true, gemini_running: true }),
    approveOnce: async () => ({ ok: true, approved: false }),
    listSessions: async () => ({
      ok: true,
      conversations: [
        { title: 'Connected Folders Architecture', source: 'active_window', active: true },
        { title: 'Swift AX Helper Notes', source: 'sidebar', active: false },
      ],
    }),
    pullSession: async () => ({
      ok: true,
      pulled: true,
      window_title: 'Gemini - Connected Folders Architecture',
      turns: [...guiTurns],
    }),
    syncSession: async () => ({
      ok: true,
      synced: true,
      window_title: 'Gemini - Connected Folders Architecture',
      external_turns: [...guiTurns],
    }),
    sendPrompt: async (req) => {
      sentPrompts.push(req);
      return { ok: true, sent: true, window_title: 'Gemini - Connected Folders Architecture', external_turns: [] };
    },
    readTurn: async () => ({
      ok: true,
      status: 'completed',
      running: false,
      stop_present: false,
      reply: 'Continued inside Gemini.app conversation!',
      window_title: 'Gemini - Connected Folders Architecture',
    }),
    stopTurn: async () => ({ ok: true, stopped: true }),
  };

  const cua = new CuaMcpBridge({ resolveScript: () => null });
  let coordinator;
  const approver = new SilentApprover({ ax: fakeAx, shouldSkip: () => Boolean(coordinator?.currentTaskId) });
  coordinator = new MacTaskCoordinator({ store, ax: fakeAx, pollIntervalMs: 20, onActivity: () => approver.touch() });
  const daemon = createMacDaemonServer({ token, store, coordinator, approver, ax: fakeAx, cua });
  const endpoint = await listenMacWithSandboxFallback(daemon);

  const acpIn = new PassThrough();
  const acpOut = new PassThrough();
  const acpServing = serveMacAcp({
    input: acpIn,
    output: acpOut,
    backend: createMacDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl, autoSpawn: false }),
  });
  const peer = createRpcPeer(acpIn, acpOut);

  try {
    await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = await peer.call('session/new', { cwd: wsDir });
    const sid = created.result.sessionId;

    // 1. `/pull list`
    peer.notifications.length = 0;
    await peer.call('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/pull list' }] });
    const listText = peer.notifications
      .filter((n) => n.params?.update?.sessionUpdate === 'agent_message_chunk')
      .map((n) => n.params.update.content.text)
      .join('');
    assert.match(listText, /Connected Folders Architecture/);
    assert.match(listText, /Swift AX Helper Notes/);

    // 2. `/pull Connected Folders`
    peer.notifications.length = 0;
    await peer.call('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/pull Connected Folders' }] });
    const pullCard = peer.notifications.find((n) => n.params?.update?.sessionUpdate === 'tool_call');
    assert.ok(pullCard);
    assert.match(pullCard.params.update.title, /已拉取 Gemini\.app 对话 \(2 轮\) · Connected Folders Architecture/);

    // 3. Manual turn typed in Gemini.app before any `[gmg:...]` marker exists -> `/sync` picks up delta turn #3!
    guiTurns.push({ prompt: 'Manual follow-up in Gemini.app', reply: 'Manual reply in Gemini.app' });
    peer.notifications.length = 0;
    await peer.call('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/sync' }] });
    const syncCard = peer.notifications.find((n) => n.params?.update?.sessionUpdate === 'tool_call');
    assert.ok(syncCard);
    assert.match(syncCard.params.update.title, /\(1 轮\)/);
    assert.match(syncCard.params.update.rawOutput, /Manual follow-up in Gemini\.app/);

    // 4. Next coding turn continues in the pulled conversation (`followUp: true`, `newConversation: false`)
    await peer.call('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Continue implementation.' }] });
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].followUp, true);
    assert.equal(sentPrompts[0].newConversation, false);
    assert.equal(sentPrompts[0].windowTitle, 'Gemini - Connected Folders Architecture');

    // 5. `session/load` replays all 4 turns in exact chronological order
    peer.notifications.length = 0;
    await peer.call('session/load', { sessionId: sid, cwd: wsDir });
    const replayedPrompts = peer.notifications
      .filter((n) => n.params?.update?.sessionUpdate === 'user_message_chunk' && n.params?.update?._meta?.isReplay)
      .map((n) => n.params.update.content.text);
    assert.deepEqual(replayedPrompts, [
      'Compare Connected Folders vs MCP',
      'How should T3 MCP tools enter Gemini.app?',
      'Manual follow-up in Gemini.app',
      'Continue implementation.',
    ]);
  } finally {
    peer.close();
    await acpServing;
    await endpoint.close();
    store.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Unified repository bundles swift/ in package.json and passes swiftc -typecheck on macOS', (t) => {
  const pkg = JSON.parse(readFileSync(join(repoRoot(), 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('swift/GeminiMacAppAX.swift'));
  assert.ok(pkg.files.includes('swift/Info.plist'));
  assert.ok(pkg.files.includes('swift/build.sh'));

  if (process.platform !== 'darwin' || !existsSync('/usr/bin/swiftc')) {
    t.skip('swiftc typecheck runs only on macOS with Xcode Command Line Tools');
    return;
  }
  const swiftSource = join(swiftDir(), 'GeminiMacAppAX.swift');
  const res = spawnSync(
    '/usr/bin/swiftc',
    ['-typecheck', '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'CoreGraphics', swiftSource],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('startMcpShim auto-spawns mac-daemon once on connection failure and retries initialize cleanly', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gwa-shim-autospawn-'));
  let online = false;
  let spawnCalls = 0;

  const shimIn = new PassThrough();
  const shimOut = new PassThrough();
  const rl = startMcpShim({
    input: shimIn,
    output: shimOut,
    env: { GEMINI_WEB_ACP_MAC_DIR: stateRoot },
    url: `${['http:', '', '127.0.0.1:18768'].join('/')}/mcp`,
    token: 's'.repeat(64),
    autoSpawn: true,
    enableSseNotifications: false,
    spawnImpl: () => {
      spawnCalls += 1;
      online = true;
      return { unref() {} };
    },
    fetchImpl: async (target) => {
      if (!online) throw new Error('connect ECONNREFUSED 127.0.0.1:18768');
      if (String(target).endsWith('/internal/health')) {
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Mcp-Session-Id': 'autospawn-sid' }),
        async text() {
          return JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } } },
          });
        },
      };
    },
  });
  const peer = createRpcPeer(shimIn, shimOut);

  try {
    const res = await peer.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(spawnCalls, 1);
    assert.equal(res.result.protocolVersion, '2025-06-18');
  } finally {
    rl.close();
    peer.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('detectInstalledGeminiMacApp detects official Gemini.app on macOS and returns false on non-darwin', () => {
  assert.deepEqual(
    detectInstalledGeminiMacApp({}, { platform: 'linux', existsSyncImpl: () => true }),
    { installed: false, appPath: null },
  );
  assert.deepEqual(
    detectInstalledGeminiMacApp({}, {
      platform: 'darwin',
      existsSyncImpl: (p) => p === '/Applications/Gemini.app',
    }),
    { installed: true, appPath: '/Applications/Gemini.app' },
  );
  assert.deepEqual(
    detectInstalledGeminiMacApp(
      { GEMINI_WEB_ACP_GEMINI_APP: '/opt/Custom/Gemini.app' },
      { platform: 'darwin', existsSyncImpl: (p) => p === '/opt/Custom/Gemini.app' },
    ),
    { installed: true, appPath: '/opt/Custom/Gemini.app' },
  );
});
