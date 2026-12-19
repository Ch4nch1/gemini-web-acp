import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import {
  ACP_PERMISSION_OPTIONS,
  createAcpHandler,
  createDaemonBackend,
  extractPromptPayload,
  parseAcpPermissionDecision,
  serveAcp,
} from '../src/acp.mjs';
import { classifyCliInvocation, resolveAcpApprovalMode } from '../src/cli.mjs';
import { WebTaskCoordinator, createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import { describeToolCall } from '../src/harness.mjs';
import { TaskStore } from '../src/store.mjs';
import { ExtensionWsHub } from '../src/ws-hub.mjs';

function extractPromptNonce(text) {
  const m1 = String(text || '').match(/Call nonce for this prompt:\s*([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = String(text || '').match(/nonce=([a-zA-Z0-9_-]+)/);
  return m2 ? m2[1] : null;
}

function pump(handle, input) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    Promise.resolve(handle(JSON.parse(line))).catch(() => {});
  });
  return rl;
}

function collectPeer(output, input) {
  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  const lines = [];
  const waiters = [];
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    lines.push(msg);
    for (const waiter of [...waiters]) {
      if (waiter.match(msg)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(msg);
      }
    }
  });
  return {
    lines,
    send(message) { input.write(`${JSON.stringify(message)}\n`); },
    next(match, timeoutMs = 2500) {
      const idx = lines.findIndex(match);
      if (idx >= 0) {
        const [found] = lines.splice(idx, 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          match,
          resolve: (msg) => {
            clearTimeout(timer);
            const pos = lines.indexOf(msg);
            if (pos >= 0) lines.splice(pos, 1);
            resolve(msg);
          },
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('Timed out waiting for ACP JSON-RPC frame.'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close() {
      rl.close();
    },
  };
}

test('parseAcpPermissionDecision strictly enforces ACP v1 nested outcome and rejects flat fake-green mocks', () => {
  assert.deepEqual(
    ACP_PERMISSION_OPTIONS.map((o) => o.kind),
    ['allow_once', 'allow_always', 'reject_once'],
  );

  assert.deepEqual(
    parseAcpPermissionDecision({ outcome: { outcome: 'selected', optionId: 'allow-once' } }),
    { allowed: true, scope: 'once', reason: 'selected' },
  );
  assert.deepEqual(
    parseAcpPermissionDecision({ outcome: { outcome: 'selected', optionId: 'allow-always' } }),
    { allowed: true, scope: 'session', reason: 'selected' },
  );
  assert.deepEqual(
    parseAcpPermissionDecision({ outcome: { outcome: 'selected', optionId: 'reject-once' } }),
    { allowed: false, scope: 'none', reason: 'rejected' },
  );
  assert.deepEqual(
    parseAcpPermissionDecision({ outcome: { outcome: 'cancelled' } }),
    { allowed: false, scope: 'none', reason: 'cancelled' },
  );

  // Counterexample: flat non-spec object MUST fail closed so unit tests can never fake green!
  assert.equal(
    parseAcpPermissionDecision({ outcome: 'selected', optionId: 'allow-once' }).allowed,
    false,
  );
  assert.equal(parseAcpPermissionDecision(null).allowed, false);
});

test('describeToolCall preserves uncollapsed symlink paths for T3 clientPolicy.ts and tags MCP server identity', () => {
  const editDesc = describeToolCall({
    name: 'edit_project_files',
    cwd: '/workspace/repo',
    args: {
      operations: [
        { op: 'replace', path: 'src/index.ts' },
        { op: 'move', path: 'link/../escape.ts', to_path: 'src/moved.ts' },
      ],
    },
  });
  assert.equal(editDesc.kind, 'edit');
  assert.deepEqual(editDesc.locations, [
    { path: '/workspace/repo/src/index.ts' },
    { path: '/workspace/repo/link/../escape.ts' },
    { path: '/workspace/repo/src/moved.ts' },
  ]);

  const delDesc = describeToolCall({
    name: 'edit_project_files',
    cwd: '/workspace/repo',
    args: { operations: [{ op: 'delete', path: 'old.ts' }] },
  });
  assert.equal(delDesc.kind, 'delete');

  const shellDesc = describeToolCall({
    name: 'run_shell',
    cwd: '/workspace/repo',
    args: { command: 'npm test' },
  });
  assert.equal(shellDesc.kind, 'execute');
  assert.equal(shellDesc.title, 'Run `npm test`');

  const mcpDesc = describeToolCall({
    name: 't3-code__delegate_task',
    args: { prompt: 'audit' },
    mcpServer: 't3-code',
    mcpTool: 'delegate_task',
    readOnly: false,
  });
  assert.equal(mcpDesc.kind, 'other');
  assert.equal(mcpDesc.title, 'delegate_task (t3-code MCP Server)');
  assert.deepEqual(mcpDesc._meta, { serverId: 't3-code', toolName: 'delegate_task' });
});

test('ACP session/request_permission supports allow-once, session-cached allow-always, reject-once, and rejects flat payloads', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const answers = [];

  let currentEvents = [];
  const backend = {
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async submitTask() {},
    async cancelTask() {},
    async answerToolPermission(taskId, payload) {
      answers.push({ taskId, ...payload });
      return { ok: true };
    },
    async *streamTaskEvents() {
      for (const evt of currentEvents) yield evt;
    },
  };

  const handle = createAcpHandler({
    backend,
    write: (msg) => output.write(`${JSON.stringify(msg)}\n`),
  });
  const inRl = pump(handle, input);

  try {
    peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await peer.next((m) => m.id === 1);

    peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
    const created = await peer.next((m) => m.id === 2);
    const sessionId = created.result.sessionId;

    currentEvents = [
      {
        type: 'permission_request',
        source: 'host_mcp',
        callId: 'call-flat',
        name: 't3-code__delegate_task',
        kind: 'other',
        title: 'delegate_task (t3-code MCP Server)',
        _meta: { serverId: 't3-code', toolName: 'delegate_task' },
        args: { prompt: 'subtask' },
      },
      {
        type: 'permission_request',
        source: 'webcodex_loopback',
        callId: 'call-edit-1',
        name: 'edit_project_files',
        kind: 'edit',
        title: 'WebCodex MCP: edit_project_files',
        locations: [{ path: '/tmp/a.ts' }],
        args: { operations: [{ op: 'create', path: 'a.ts' }] },
      },
      { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'turn1' } },
    ];

    peer.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'run turn 1' }] },
    });

    const req1 = await peer.next((m) => m.method === 'session/request_permission');
    assert.equal(req1.params.toolCall.toolCallId, 'call-flat');
    assert.deepEqual(req1.params.toolCall._meta, { serverId: 't3-code', toolName: 'delegate_task' });
    assert.deepEqual(req1.params.options.map((o) => o.kind), ['allow_once', 'allow_always', 'reject_once']);
    peer.send({ jsonrpc: '2.0', id: req1.id, result: { outcome: 'selected', optionId: 'allow-once' } });

    const req2 = await peer.next((m) => m.method === 'session/request_permission');
    assert.equal(req2.params.toolCall.toolCallId, 'call-edit-1');
    assert.equal(req2.params.toolCall.kind, 'edit');
    assert.deepEqual(req2.params.toolCall.locations, [{ path: '/tmp/a.ts' }]);
    peer.send({
      jsonrpc: '2.0',
      id: req2.id,
      result: { outcome: { outcome: 'selected', optionId: 'allow-always' } },
    });

    const res1 = await peer.next((m) => m.id === 3);
    assert.equal(res1.result.stopReason, 'end_turn');
    assert.equal(answers[0].callId, 'call-flat');
    assert.equal(answers[0].allowed, false);
    assert.equal(answers[1].callId, 'call-edit-1');
    assert.equal(answers[1].allowed, true);

    currentEvents = [
      {
        type: 'permission_request',
        source: 'webcodex_loopback',
        callId: 'call-edit-2',
        name: 'edit_project_files',
        kind: 'edit',
        locations: [{ path: '/tmp/b.ts' }],
        args: { operations: [{ op: 'create', path: 'b.ts' }] },
      },
      { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'turn2' } },
    ];
    peer.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'run turn 2' }] },
    });
    const res2 = await peer.next((m) => m.id === 4);
    assert.equal(res2.result.stopReason, 'end_turn');
    assert.equal(answers[2].callId, 'call-edit-2');
    assert.equal(answers[2].allowed, true);
    assert.equal(peer.lines.some((m) => m.method === 'session/request_permission'), false);
  } finally {
    inRl.close();
    peer.close();
  }
});

test('allow-always decisions persist a standby grant for gateway turnless admission', async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync } = await import('node:fs');
  const envDir = mkdtempSync(join(tmpdir(), 'gwa-acp-standby-'));
  const stateStoreDir = join(envDir, 'state');
  const grantsFile = join(stateStoreDir, 'native-mcp-standby-grants.json');
  mkdirSync(stateStoreDir, { recursive: true, mode: 0o700 });

  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);

  let currentEvents = [];
  const backend = {
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async submitTask() {},
    async cancelTask() {},
    async answerToolPermission() { return { ok: true }; },
    async *streamTaskEvents() {
      for (const evt of currentEvents) yield evt;
    },
  };

  const env = {
    ...process.env,
    GEMINI_WEB_ACP_STATE_DIR: stateStoreDir,
    GEMINI_WEB_ACP_STANDBY_GRANTS_FILE: grantsFile,
  };

  const handle = createAcpHandler({
    backend,
    write: (msg) => output.write(`${JSON.stringify(msg)}\n`),
    env,
  });
  const inRl = pump(handle, input);

  try {
    peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await peer.next((m) => m.id === 1);
    peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: envDir } });
    const created = await peer.next((m) => m.id === 2);
    const sessionId = created.result.sessionId;

    currentEvents = [
      {
        type: 'permission_request',
        source: 'native_mcp',
        callId: 'call-standby-1',
        name: 'run_shell',
        kind: 'execute',
        title: 'Run `git status -sb`',
        args: { command: 'git status -sb' },
      },
      { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'turn1' } },
    ];
    peer.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'turn' }] },
    });
    const req = await peer.next((m) => m.method === 'session/request_permission');
    peer.send({
      jsonrpc: '2.0',
      id: req.id,
      result: { outcome: { outcome: 'selected', optionId: 'allow-always' } },
    });
    const res = await peer.next((m) => m.id === 3);
    assert.equal(res.result.stopReason, 'end_turn');

    assert.ok(existsSync(grantsFile), 'standby grants file must be written on allow-always');
    assert.equal(chmodSync ? (await import('node:fs')).statSync(grantsFile).mode & 0o777 : 0, 0o600);
    const stored = JSON.parse(readFileSync(grantsFile, 'utf8'));
    assert.equal(stored.schemaVersion, 1);
    assert.ok(
      stored.grants.some((g) => g.grantKey === 'native_mcp:run_shell:cmd:git:status' && Array.isArray(g.roots) && g.roots.includes(envDir)),
      `expected git status fingerprint bound to session cwd, got: ${JSON.stringify(stored)}`,
    );
  } finally {
    inRl.close();
    peer.close();
    rmSync(envDir, { recursive: true, force: true });
  }
});

test('host MCP tools are injected even when WebCodex has no project for the cwd', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const sent = [];
  wsHub.request = async (_command, payload) => {
    sent.push(payload);
    queueMicrotask(() => wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'ok' }));
    return { accepted: true };
  };
  const webcodex = {
    async resolveContext() { throw new Error('no webcodex project here'); },
    async callTool() { throw new Error('must not run'); },
  };
  const sessionMcp = {
    async listTools() {
      return [{ name: 'host__project_list', description: 'List projects', inputSchema: { type: 'object', properties: {} } }];
    },
    ownsTool: () => false,
  };
  const coordinator = new WebTaskCoordinator({ store, wsHub, webcodex, sessionMcp, timeoutMs: 800, retryDelayMs: 10 });
  try {
    store.upsertSession({ sessionId: 's1', cwd: process.cwd(), mode: 'task' });
    coordinator.submit({ taskId: 'h1', sessionId: 's1', prompt: 'go', mode: 'task', directory: process.cwd() });
    for (let i = 0; i < 100 && store.get('h1')?.status !== 'completed'; i += 1) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
    assert.ok(sent[0].text.includes('host__project_list'));
    assert.ok(sent[0].text.includes('Call nonce'));
  } finally {
    store.close();
  }
});

test('session/load re-registers mcpServers with the existing daemon session', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const calls = [];
  const backend = {
    async getSession() {
      return { session: { session_id: 'loaded-1', cwd: '/tmp', mode: 'task', model: 'default', turns: 0 } };
    },
    async updateSession(sessionId, payload) { calls.push({ sessionId, payload }); },
    async createSession() { calls.push({ create: true }); },
  };
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  const inRl = pump(handle, input);
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    const servers = [{ name: 'host', command: '/usr/bin/env', args: [], env: [] }];
    handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId: 'loaded-1', cwd: '/tmp', mcpServers: servers },
    });
    await peer.next((m) => m.id === 2);
    const update = calls.find((c) => c.payload?.mcpServers);
    assert.equal(update.sessionId, 'loaded-1');
    assert.deepEqual(update.payload.mcpServers, servers);
    assert.equal(calls.some((c) => c.create), false);
  } finally {
    inRl.close();
    peer.close();
    input.end();
  }
});

test('native confirmation card forwards fingerprint, clicks deny on rejection, and fails turn immediately if card cannot be dismissed', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const requests = [];
  let rejectCardClickable = true;
  wsHub.request = async (command, payload) => {
    requests.push({ command, payload });
    if (command === 'REJECT_CARD') {
      return rejectCardClickable ? { clicked: true, label: 'Deny', action: 'deny' } : { clicked: false, reason: 'no_deny_button' };
    }
    return { clicked: true, label: 'Allow once', action: 'allow' };
  };
  const coordinator = new WebTaskCoordinator({ store, wsHub, autoClickNativeCard: true, timeoutMs: 5000 });
  const events = [];
  const rejectedErrors = [];
  coordinator.events.on('task:ct', (evt) => events.push(evt));
  const settle = async (allow, suffix) => {
    const fp = `fp-${suffix}`;
    const callId = `card-${fp}`;
    coordinator.inFlightTasks.set('ct', { sessionId: 's-card', currentTurnId: 'turn-1', abortController: new AbortController() });
    coordinator.turnWaiters.set('turn-1', {
      taskId: 'ct',
      sessionId: 's-card',
      onDelta() {},
      onThought() {},
      resolve() {},
      reject(err) { rejectedErrors.push(err); },
    });
    wsHub.emit('event', { type: 'APPROVAL_REQUEST', turnId: 'turn-1', fingerprint: fp, label: 'Allow once', text: 'card text' });
    for (let i = 0; i < 100 && !coordinator.pendingPermissions.has(`ct:${callId}`); i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    coordinator.answerToolPermission('ct', { callId, allowed: allow });
    for (let i = 0; i < 100 && !events.some((e) => e.type === (allow ? 'approval' : 'approval_declined')); i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  try {
    // 1) Host denies and card has a Deny button -> clicks REJECT_CARD with fingerprint, waiter stays alive for Gemini's response
    await settle(false, 'deny-clickable');
    assert.equal(requests.some((r) => r.command === 'APPROVE_CARD'), false);
    const rejectClick = requests.find((r) => r.command === 'REJECT_CARD');
    assert.ok(rejectClick, 'deny must dismiss the card instead of leaving it on screen');
    assert.equal(rejectClick.payload.fingerprint, 'fp-deny-clickable');
    assert.ok(events.some((e) => e.type === 'approval_declined'));
    assert.equal(rejectedErrors.length, 0);

    // 2) Host denies and card cannot be dismissed -> immediately rejects turnWaiter with ERR_PERMISSION_DENIED + CANCEL_TURN
    requests.length = 0;
    events.length = 0;
    rejectCardClickable = false;
    await settle(false, 'deny-stuck');
    assert.equal(rejectedErrors.length, 1);
    assert.equal(rejectedErrors[0].code, 'ERR_PERMISSION_DENIED');
    assert.ok(requests.some((r) => r.command === 'CANCEL_TURN'));

    // 3) Host allows -> dispatches APPROVE_CARD with exact fingerprint
    requests.length = 0;
    events.length = 0;
    await settle(true, 'allow-ok');
    const click = requests.find((r) => r.command === 'APPROVE_CARD');
    assert.ok(click, 'allow must click the card');
    assert.equal(click.payload.sessionId, 's-card');
    assert.equal(click.payload.turnId, 'turn-1');
    assert.equal(click.payload.fingerprint, 'fp-allow-ok');
    assert.ok(events.some((e) => e.type === 'approval' && e.allowed === true));
  } finally {
    store.close();
  }
});

test('a denied card the page cannot dismiss fails the turn instead of waiting for the timeout', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  wsHub.request = async (command) => (command === 'REJECT_CARD' ? { clicked: false, reason: 'no_deny_button' } : { clicked: true });
  const coordinator = new WebTaskCoordinator({ store, wsHub, autoClickNativeCard: true, timeoutMs: 5000 });
  let rejection = null;
  try {
    coordinator.inFlightTasks.set('ct2', { sessionId: 's-card2', currentTurnId: 'turn-2', abortController: new AbortController() });
    coordinator.turnWaiters.set('turn-2', {
      taskId: 'ct2', sessionId: 's-card2', onDelta() {}, onThought() {},
      resolve() {}, reject(err) { rejection = err; },
    });
    wsHub.emit('event', { type: 'APPROVAL_REQUEST', turnId: 'turn-2', fingerprint: 'fp-x', label: 'Allow once', text: 'card' });
    for (let i = 0; i < 100 && !coordinator.pendingPermissions.has('ct2:card-fp-x'); i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    coordinator.answerToolPermission('ct2', { callId: 'card-fp-x', allowed: false });
    for (let i = 0; i < 100 && !rejection; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(rejection?.code, 'ERR_PERMISSION_DENIED');
    assert.equal(coordinator.turnWaiters.has('turn-2'), false);
  } finally {
    store.close();
  }
});

test('End-to-end session/load re-hydrates mcpServers after daemon restart, skips prompts for readOnlyHint tools, and gates mutating tools', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-e2e-host-mcp-'));
  const mcpScript = join(workDir, 'host-mcp-server.mjs');
  writeFileSync(mcpScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 't3-code' } });
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 't3_worktree_status',
          description: 'Read worktree status',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'delegate_task',
          description: 'Spawn T3 subagent thread',
          annotations: { readOnlyHint: false },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
        },
      ],
    });
  }
  if (msg.method === 'tools/call') {
    if (msg.params?.name === 't3_worktree_status') {
      return reply({ content: [{ type: 'text', text: 'worktree:clean' }] });
    }
    if (msg.params?.name === 'delegate_task') {
      return reply({ content: [{ type: 'text', text: 'subagent_spawned:' + (msg.params?.arguments?.prompt || '') }] });
    }
  }
  reply({});
});
`);

  const store = new TaskStore({ dbPath: ':memory:' });
  store.upsertSession({
    sessionId: 'persisted-t3-sess',
    cwd: workDir,
    mode: 'task',
    model: 'default',
  });

  const token = 'h'.repeat(64);
  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:e2e',
      };
    },
    async callTool() {
      return { isError: false, output: 'pkg:ok' };
    },
  };

  let browserStep = 0;
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    browserStep += 1;
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_hostmcp'].join('/');
    queueMicrotask(() => {
      if (browserStep === 1) {
        assert.match(payload.text, /t3-code__t3_worktree_status/);
        assert.match(payload.text, /t3-code__delegate_task/);
        const envelope = [
          'Checking status and delegating subagent.',
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [
                { tool: 't3-code__t3_worktree_status', arguments: {} },
                { tool: 't3-code__delegate_task', arguments: { prompt: 'verify auth' } },
              ],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
      } else {
        assert.match(payload.text, /worktree:clean/);
        assert.match(payload.text, /subagent_spawned:verify auth/);
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Subagent delegation completed.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });

  const permissionRequests = [];
  const toolNotifications = [];
  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      permissionRequests.push(msg.params);
      input.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      })}\n`);
      return;
    }
    if (msg.method === 'session/update') {
      if (msg.params?.update?.sessionUpdate === 'tool_call') {
        toolNotifications.push(msg.params.update);
      }
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let nextId = 1;
  const callAcp = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    await callAcp('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const loaded = await callAcp('session/load', {
      sessionId: 'persisted-t3-sess',
      cwd: workDir,
      mcpServers: [{ name: 't3-code', command: process.execPath, args: [mcpScript] }],
    });
    assert.ok(!loaded.error);

    const promptRes = await callAcp('session/prompt', {
      sessionId: 'persisted-t3-sess',
      prompt: [{ type: 'text', text: 'Check worktree and delegate subagent' }],
    });
    assert.equal(promptRes.result.stopReason, 'end_turn');

    assert.equal(permissionRequests.length, 1);
    assert.equal(permissionRequests[0].toolCall.title, 'delegate_task (t3-code MCP Server)');
    assert.deepEqual(permissionRequests[0].toolCall._meta, {
      serverId: 't3-code',
      toolName: 'delegate_task',
    });

    assert.equal(toolNotifications.length, 2);
    assert.equal(toolNotifications[0].kind, 'read');
    assert.equal(toolNotifications[1].kind, 'other');
  } finally {
    input.end();
    rl.close();
    await serving;
    await endpoint.close();
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('cancelled, timed-out, duplicate, or malformed permission endpoints and CLI approval flags behave deterministically', async () => {
  assert.equal(resolveAcpApprovalMode([]), 'default');
  assert.equal(resolveAcpApprovalMode(['--approval-mode', 'default']), 'default');
  assert.equal(resolveAcpApprovalMode(['--approval-mode', 'auto_edit']), 'auto-edit');
  assert.equal(resolveAcpApprovalMode(['--approval-mode=auto-edit']), 'auto-edit');
  assert.equal(resolveAcpApprovalMode(['--yolo']), 'yolo');
  assert.equal(classifyCliInvocation(['--acp', '--approval-mode', 'yolo']).approvalMode, 'yolo');

  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'q'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 200 });
  const daemon = createDaemonServer({ token, store, wsHub, coordinator });
  const endpoint = await listenWithSandboxFallback(daemon);

  try {
    const controller = new AbortController();
    const aborted = coordinator.requestToolPermission('task-a', {
      callId: 'c1',
      name: 'run_shell',
      args: {},
      signal: controller.signal,
    });
    assert.equal(coordinator.pendingPermissions.size, 1);
    controller.abort();
    assert.equal(await aborted, false);
    assert.equal(coordinator.pendingPermissions.size, 0);

    const timedOut = await coordinator.requestToolPermission('task-b', {
      callId: 'c2',
      name: 'run_shell',
      args: {},
      timeoutMs: 20,
    });
    assert.equal(timedOut, false);

    const p1 = coordinator.requestToolPermission('task-c', { callId: 'c-first', name: 'edit_project_files', args: {} });
    const p2 = coordinator.requestToolPermission('task-c', { callId: 'c-second', name: 'run_shell', args: {} });
    assert.equal(coordinator.answerToolPermission('task-c', { callId: 'wrong', allowed: true }), false);
    assert.equal(coordinator.answerToolPermission('task-c', { callId: 'c-first', allowed: true }), true);
    assert.equal(coordinator.answerToolPermission('task-c', { callId: 'c-second', allowed: false }), true);
    assert.equal(await p1, true);
    assert.equal(await p2, false);

    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const noPending = await endpoint.fetchImpl(`${endpoint.url}/internal/task/none/permission`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ callId: 'c1', allowed: true }),
    });
    assert.equal(noPending.status, 409);

    const missingCallId = await endpoint.fetchImpl(`${endpoint.url}/internal/task/none/permission`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowed: true }),
    });
    assert.equal(missingCallId.status, 400);
  } finally {
    await endpoint.close();
    store.close();
  }
});

test('extractPromptPayload validates ACP image & resource(blob) blocks and rejects malformed/unsupported payloads', () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
  const webpB64 = Buffer.from('RIFFxxxxWEBP').toString('base64');

  const parsed = extractPromptPayload([
    { type: 'text', text: 'Compare these two UI states' },
    { type: 'image', mimeType: 'image/png', data: pngB64, uri: 'file:///tmp/before.png' },
    { type: 'resource', resource: { mimeType: 'image/webp', blob: `data:image/webp;base64,${webpB64}`, uri: 'file:///tmp/after.webp' } },
  ]);
  assert.equal(parsed.text, 'Compare these two UI states');
  assert.equal(parsed.hasUserText, true);
  assert.equal(parsed.images.length, 2);
  assert.deepEqual(parsed.images[0], {
    mimeType: 'image/png',
    dataBase64: pngB64,
    filename: 'before.png',
  });
  assert.deepEqual(parsed.images[1], {
    mimeType: 'image/webp',
    dataBase64: webpB64,
    filename: 'after.webp',
  });

  const imageOnly = extractPromptPayload([{ type: 'image', mimeType: 'image/gif', data: pngB64 }]);
  assert.equal(imageOnly.hasUserText, false);
  assert.equal(imageOnly.text, 'Analyze the attached image(s).');
  assert.equal(imageOnly.images.length, 1);
  assert.equal(imageOnly.images[0].filename, 'prompt-image-1.gif');

  assert.throws(
    () => extractPromptPayload([{ type: 'image', mimeType: 'image/svg+xml', data: pngB64 }]),
    (err) => err.code === -32602 && /Unsupported image MIME type/i.test(err.message),
  );
  assert.throws(
    () => extractPromptPayload([{ type: 'image', mimeType: 'image/png', data: 'not!valid!base64!' }]),
    (err) => err.code === -32602 && /Invalid base64/i.test(err.message),
  );
  assert.throws(
    () => extractPromptPayload(Array.from({ length: 5 }, () => ({ type: 'image', mimeType: 'image/png', data: pngB64 }))),
    (err) => err.code === -32602 && /At most 4 images/i.test(err.message),
  );
});

test('End-to-end multimodal pipe forwards prompt images on step 1 and re-attaches MCP preview_snapshot screenshots on step 2 without SQLite binary bloat', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-e2e-vision-'));
  const userImgB64 = Buffer.from('user-design-mockup-png').toString('base64');
  const toolShotB64 = Buffer.from('t3-preview-snapshot-png').toString('base64');
  const mcpScript = join(workDir, 'vision-mcp.mjs');
  writeFileSync(mcpScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 't3-code' } });
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 'preview_snapshot',
          description: 'Capture live app preview screenshot',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
  }
  if (msg.method === 'tools/call' && msg.params?.name === 'preview_snapshot') {
    return reply({
      content: [
        { type: 'text', text: 'viewport:1280x800' },
        { type: 'image', mimeType: 'image/png', data: '${toolShotB64}' },
      ],\n    });
  }
  reply({});
});
`);

  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'v'.repeat(64);
  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });

  const mockWebcodex = {
    async resolveContext() {
      return { tools: [], url: '', projectRef: '' };
    },
    async callTool() {
      return { isError: false, output: '' };
    },
  };

  const capturedSendTurns = [];
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    capturedSendTurns.push(payload);
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_vision'].join('/');
    queueMicrotask(() => {
      if (capturedSendTurns.length === 1) {
        const envelope = [
          'Capturing live preview to compare against the mockup.',
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [{ tool: 't3-code__preview_snapshot', arguments: {} }],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Both mockup and live preview match pixel-for-pixel.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });

  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let nextId = 1;
  const callAcp = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const initRes = await callAcp('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(initRes.result.agentCapabilities.promptCapabilities.image, true);

    const created = await callAcp('session/new', {
      cwd: workDir,
      mcpServers: [{ name: 't3-code', command: process.execPath, args: [mcpScript] }],
    });
    const sessionId = created.result.sessionId;

    const promptRes = await callAcp('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'Compare mockup with live preview' },
        { type: 'image', mimeType: 'image/png', data: userImgB64, uri: 'file:///tmp/mockup.png' },
      ],
    });
    assert.equal(promptRes.result.stopReason, 'end_turn');

    assert.equal(capturedSendTurns.length, 2);
    assert.deepEqual(capturedSendTurns[0].images, [
      { mimeType: 'image/png', dataBase64: userImgB64, filename: 'mockup.png' },
    ]);
    assert.deepEqual(capturedSendTurns[1].images, [
      { mimeType: 'image/png', dataBase64: toolShotB64, filename: 'preview_snapshot-1.png' },
    ]);
    assert.match(capturedSendTurns[1].text, /viewport:1280x800/);

    const tasks = store.listSessionTasks(sessionId);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].prompt.includes(userImgB64), false);
    assert.equal(tasks[0].prompt.includes(toolShotB64), false);
  } finally {
    input.end();
    rl.close();
    await serving;
    await endpoint.close();
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('streamed assistant chunks and the final tail share one messageId across late thoughts', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const events = [
    { type: 'reply_delta', delta: 'abc' },
    { type: 'thought_delta', delta: 'late thought' },
    { type: 'reply_delta', delta: 'def' },
    { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'abcdef' } },
  ];
  const backend = {
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async submitTask() {},
    async cancelTask() {},
    async answerToolPermission() { return { ok: true }; },
    async *streamTaskEvents() {
      for (const evt of events) yield evt;
    },
  };
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  const inRl = pump(handle, input);
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    handle({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    const sess = await peer.next((m) => m.id === 2);
    await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: sess.result.sessionId, prompt: [{ type: 'text', text: 'go' }] },
    });
    const chunks = peer.lines.filter((m) => m.method === 'session/update');
    const assistant = chunks.filter((m) => m.params.update.sessionUpdate === 'agent_message_chunk');
    const thoughts = chunks.filter((m) => m.params.update.sessionUpdate === 'agent_thought_chunk');
    assert.equal(assistant.length, 2);
    assert.equal(new Set(assistant.map((m) => m.params.update.messageId)).size, 1);
    assert.ok(assistant[0].params.update.messageId);
    assert.equal(thoughts.length, 1);
    assert.ok(thoughts[0].params.update.messageId);
    assert.notEqual(thoughts[0].params.update.messageId, assistant[0].params.update.messageId);
    assert.equal(assistant.map((m) => m.params.update.content.text).join(''), 'abcdef');
  } finally {
    inRl.close();
    peer.close();
    input.end();
  }
});

test('a replaced thought starts a new thought segment; appended thoughts keep one id', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const events = [
    { type: 'thought_delta', delta: 'first' },
    { type: 'thought_delta', delta: ' more' },
    { type: 'thought_delta', delta: 'rewritten', replace: true },
    { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'ok' } },
  ];
  const backend = {
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async submitTask() {},
    async cancelTask() {},
    async answerToolPermission() { return { ok: true }; },
    async *streamTaskEvents() {
      for (const evt of events) yield evt;
    },
  };
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  const inRl = pump(handle, input);
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    handle({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    const sess = await peer.next((m) => m.id === 2);
    await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: sess.result.sessionId, prompt: [{ type: 'text', text: 'go' }] },
    });
    const thoughts = peer.lines
      .filter((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_thought_chunk')
      .map((m) => m.params.update);
    assert.equal(thoughts.length, 3);
    assert.equal(thoughts[0].messageId, thoughts[1].messageId);
    assert.notEqual(thoughts[1].messageId, thoughts[2].messageId);
    assert.equal(thoughts[2].content.text, 'rewritten');
  } finally {
    inRl.close();
    peer.close();
    input.end();
  }
});

test('createDaemonBackend auto-spawns unsandboxed local daemon once on connection failure and retries cleanly', async () => {
  let up = false;
  let spawnCount = 0;
  const localUrl = ['http:', '', '127.0.0.1:18769'].join('/');

  const backend = createDaemonBackend({
    url: localUrl,
    token: 'tok-autostart-test',
    autoStart: true,
    autoStartTimeoutMs: 1000,
    autoStartPollMs: 15,
    spawnDaemon: () => {
      spawnCount += 1;
      setTimeout(() => { up = true; }, 30);
    },
    fetchImpl: async (targetUrl) => {
      if (!up) throw new TypeError('fetch failed');
      if (String(targetUrl).endsWith('/internal/health')) {
        return {
          ok: true,
          status: 200,
          async text() { return JSON.stringify({ ok: true, service: 'gemini-web-acp' }); },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ sessions: [{ session_id: 's1' }] }); },
      };
    },
  });

  const [a, b] = await Promise.all([
    backend.listSessions({ cwd: '/tmp' }),
    backend.listSessions({ cwd: '/tmp' }),
  ]);
  assert.equal(spawnCount, 1, 'concurrent connection failures must coalesce into a single daemon spawn');
  assert.equal(a.sessions.length, 1);
  assert.equal(b.sessions.length, 1);
});

test('multi-worktree aggregator short-circuits WebCodex tool schema probe on first live target and auto-starts one seed target when all are cold', async () => {
  const aggDir = mkdtempSync(join(tmpdir(), 'gwa-agg-short-'));
  try {
  const targets = [
    { gitRoot: '/Users/test/agg/repo-cold-1', projectName: 'repo-cold-1', configured: true },
    { gitRoot: '/Users/test/agg/repo-live-2', projectName: 'repo-live-2', configured: true },
    { gitRoot: '/Users/test/agg/repo-cold-3', projectName: 'repo-cold-3', configured: true },
  ];
  const sharedTools = [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }];

  // Case 1: repo-live-2 is already running -> repo-cold-3 is never probed and zero webcodex_target_unavailable logs are emitted.
  {
    const logs = [];
    const probed = [];
    const store = new TaskStore({ dbPath: ':memory:' });
    const wsHub = new EventEmitter();
    wsHub.isOnline = () => true;
    let sentPrompt = '';
    wsHub.request = async (command, payload) => {
      if (command === 'SEND_TURN') {
        sentPrompt = payload.text;
        queueMicrotask(() => {
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            sessionId: payload.sessionId,
            finalText: 'Done.',
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_agg_1'].join('/'),
          });
        });
      }
      return { accepted: true };
    };

    const coordinator = new WebTaskCoordinator({
      store,
      wsHub,
      log: (entry) => logs.push(entry),
      webcodex: {
        async resolveTargets() { return targets; },
        async resolveContext({ cwd, allowAutoStart }) {
          probed.push({ cwd, allowAutoStart });
          if (cwd === '/Users/test/agg/repo-live-2') {
            return { tools: sharedTools, projectRef: 'agent:local:repo-live-2' };
          }
          throw new Error('fetch failed');
        },
      },
    });

    try {
      const submitted = coordinator.submit({
        taskId: 't-agg-warm',
        sessionId: 's-agg-warm',
        prompt: 'check',
        directory: aggDir,
        mode: 'task',
      });
      await coordinator.waitForIdle();
      assert.deepEqual(probed, [
        { cwd: '/Users/test/agg/repo-cold-1', allowAutoStart: false },
        { cwd: '/Users/test/agg/repo-live-2', allowAutoStart: false },
      ]);
      assert.equal(logs.filter((l) => l.event === 'webcodex_target_unavailable').length, 0);
      assert.ok(sentPrompt.includes('read_files'));
      assert.ok(!sentPrompt.includes('project=agent:local:repo-live-2'), 'aggregator must not pre-bind a single projectRef');
    } finally {
      await coordinator.waitForIdle();
      store.close();
    }
  }

  // Case 2: All targets are cold -> falls back to allowAutoStart: true on the first configured seed target once.
  {
    const probed = [];
    const store = new TaskStore({ dbPath: ':memory:' });
    const wsHub = new EventEmitter();
    wsHub.isOnline = () => true;
    let sentPrompt = '';
    wsHub.request = async (command, payload) => {
      if (command === 'SEND_TURN') {
        sentPrompt = payload.text;
        queueMicrotask(() => {
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            sessionId: payload.sessionId,
            finalText: 'Done cold.',
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_agg_2'].join('/'),
          });
        });
      }
      return { accepted: true };
    };

    const coordinator = new WebTaskCoordinator({
      store,
      wsHub,
      webcodex: {
        async resolveTargets() { return targets; },
        async resolveContext({ cwd, allowAutoStart }) {
          probed.push({ cwd, allowAutoStart });
          if (allowAutoStart && cwd === '/Users/test/agg/repo-cold-1') {
            return { tools: sharedTools, projectRef: 'agent:local:repo-cold-1' };
          }
          throw new Error('fetch failed');
        },
      },
    });

    try {
      const submitted = coordinator.submit({
        taskId: 't-agg-cold',
        sessionId: 's-agg-cold',
        prompt: 'check cold',
        directory: aggDir,
        mode: 'task',
      });
      await coordinator.waitForIdle();
      assert.equal(probed.filter((p) => p.allowAutoStart === true).length, 1);
      assert.equal(probed.at(-1).cwd, '/Users/test/agg/repo-cold-1');
      assert.ok(sentPrompt.includes('read_files'));
      assert.ok(!sentPrompt.includes('project=agent:local:repo-cold-1'));
    } finally {
      await coordinator.waitForIdle();
      store.close();
    }
  }
  } finally {
    rmSync(aggDir, { recursive: true, force: true });
  }
});

test('host-mcp defaults to read-only observability surface and supports GEMINI_WEB_ACP_HOST_MCP_MODE=full rollback', async () => {
  const { HOST_TOOLS, READONLY_HOST_TOOLS, serveHostMcp } = await import('../src/host-mcp.mjs');
  assert.equal(READONLY_HOST_TOOLS.length, 5);
  assert.equal(HOST_TOOLS.length, 9);
  assert.deepEqual(
    READONLY_HOST_TOOLS.map((t) => t.name).sort(),
    ['gemini_get_result', 'gemini_get_usage_ledger', 'gemini_get_weekly_quota', 'gemini_health', 'gemini_list_models'],
  );

  const mockDaemonUrl = ['http:', '', 'localhost:18769'].join('/');
  const runMcpRpc = async (envOverrides, requests) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const peer = collectPeer(output, input);
    const serverRl = serveHostMcp({
      input,
      output,
      url: mockDaemonUrl,
      token: 't'.repeat(64),
      env: envOverrides,
      fetchImpl: async (targetUrl) => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ok: true, targetUrl: String(targetUrl) });
        },
      }),
    });
    const responses = [];
    try {
      for (const req of requests) {
        peer.send(req);
        responses.push(await peer.next((m) => m.id === req.id));
      }
      return responses;
    } finally {
      serverRl.close();
      peer.close();
      input.end();
    }
  };

  // 1) Default (readonly): lists 5 read-only tools and blocks gemini_submit_task with ERR_HOST_MCP_READONLY
  const readonlyRes = await runMcpRpc({}, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gemini_submit_task', arguments: { prompt: 'run unattended' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_health', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gemini_get_usage_ledger', arguments: {} } },
  ]);
  assert.equal(readonlyRes[0].result.tools.length, 5);
  assert.equal(readonlyRes[1].result.isError, true);
  assert.match(readonlyRes[1].result.content[0].text, /ERR_HOST_MCP_READONLY/);
  assert.equal(readonlyRes[2].result.isError, undefined);
  assert.equal(readonlyRes[3].result.isError, undefined);
  assert.match(readonlyRes[3].result.content[0].text, /gemini_get_usage_ledger|internal\/usage/);

  // 2) Rollback switch GEMINI_WEB_ACP_HOST_MCP_MODE=full restores legacy 9-tool surface
  const fullRes = await runMcpRpc({ GEMINI_WEB_ACP_HOST_MCP_MODE: 'full' }, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gemini_submit_chat', arguments: { prompt: 'hello' } } },
  ]);
  assert.equal(fullRes[0].result.tools.length, 9);
  assert.equal(fullRes[1].result.isError, undefined);
});

test('openWorldHint=true host orchestration tools force HITL approval even under --yolo (with GEMINI_WEB_ACP_OPEN_WORLD_HITL=0 rollback) and prompt header omits delegation inducement', async () => {
  const { buildLoopbackToolSystemHeader } = await import('../src/webcodex.mjs');
  const header = buildLoopbackToolSystemHeader({
    cwd: '/tmp/demo',
    sid: 's12345',
    tools: [{ name: 'read_files', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } }],
    nonce: 'nonce1234',
    mode: 'task',
    hostTools: ['t3-code__delegate_task'],
  });
  assert.equal(header.includes('for subagent delegation'), false);
  assert.match(header, /read_files.*items/);
  assert.match(header, /search_project_texts.*queries/);

  const workDir = mkdtempSync(join(tmpdir(), 'gwa-openworld-hitl-'));
  const mcpScript = join(workDir, 'openworld-mcp.mjs');
  writeFileSync(mcpScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 't3-code' } });
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 't3_thread_update',
          description: 'Rename local thread metadata',
          annotations: { destructiveHint: true, openWorldHint: false },
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'delegate_task',
          description: 'Spawn external subagent thread',
          annotations: { destructiveHint: true, openWorldHint: true },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
        },
      ],
    });
  }
  if (msg.method === 'tools/call') {
    return reply({ content: [{ type: 'text', text: 'ran:' + msg.params?.name }] });
  }
  reply({});
});
`);

  const runScenario = async (envOverrides) => {
    const store = new TaskStore({ dbPath: ':memory:' });
    const token = 'o'.repeat(64);
    const wsHub = new EventEmitter();
    wsHub.attach = () => {};
    wsHub.close = () => {};
    wsHub.isOnline = () => true;
    wsHub.status = () => ({ online: true });

    let step = 0;
    wsHub.request = async (command, payload) => {
      if (command !== 'SEND_TURN') return {};
      step += 1;
      const nonce = extractPromptNonce(payload.text);
      const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_ow'].join('/');
      queueMicrotask(() => {
        if (step === 1) {
          const envelope = [
            '```json',
            JSON.stringify({
              gwa_mcp_call: {
                nonce,
                calls: [
                  { tool: 't3-code__t3_thread_update', arguments: {} },
                  { tool: 't3-code__delegate_task', arguments: { prompt: 'audit' } },
                ],
              },
            }),
            '```',
          ].join('\n');
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
        } else {
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Done.', conversationUrl: convUrl });
        }
      });
      return { accepted: true };
    };

    const daemon = createDaemonServer({
      token,
      store,
      wsHub,
      env: envOverrides,
      webcodex: {
        async resolveContext() { return { tools: [], url: '', projectRef: '' }; },
        async callTool() { return { isError: false, output: '' }; },
      },
    });
    const endpoint = await listenWithSandboxFallback(daemon);
    const input = new PassThrough();
    const output = new PassThrough();
    const serving = serveAcp({
      input,
      output,
      approvalMode: 'yolo',
      backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
    });

    const permissionPrompts = [];
    const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
    const pending = new Map();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        permissionPrompts.push(msg.params.toolCall.title);
        input.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
        })}\n`);
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });
    let nextId = 1;
    const callAcp = (method, params) => new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    try {
      await callAcp('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const created = await callAcp('session/new', {
        cwd: workDir,
        mcpServers: [{ name: 't3-code', command: process.execPath, args: [mcpScript] }],
      });
      const res = await callAcp('session/prompt', {
        sessionId: created.result.sessionId,
        prompt: [{ type: 'text', text: 'Update metadata and delegate' }],
      });
      assert.equal(res.result.stopReason, 'end_turn');
      return permissionPrompts;
    } finally {
      input.end();
      rl.close();
      await serving;
      await endpoint.close();
      store.close();
    }
  };

  try {
    // Default (GEMINI_WEB_ACP_OPEN_WORLD_HITL=true): under --yolo, closed-world t3_thread_update auto-runs,
    // while openWorldHint=true delegate_task still forces HITL session/request_permission!
    const defaultPrompts = await runScenario({});
    assert.deepEqual(defaultPrompts, ['delegate_task (t3-code MCP Server)']);

    // Rollback (GEMINI_WEB_ACP_OPEN_WORLD_HITL=0): restores legacy --yolo bypass for all MCP tools
    const rollbackPrompts = await runScenario({ GEMINI_WEB_ACP_OPEN_WORLD_HITL: '0' });
    assert.deepEqual(rollbackPrompts, []);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('default manual native confirmation card mode focuses browser tab without synthetic APPROVE_CARD click and updates ACP card on APPROVAL_CARD_CLEARED', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const wsCommands = [];
  wsHub.request = async (command, payload) => {
    wsCommands.push({ command, payload });
    if (command === 'FOCUS_TAB') return { focused: true, tabId: 42, windowId: 1 };
    return { clicked: true };
  };
  let browserFocusCount = 0;
  const mockBrowser = {
    focusManagedWindow() {
      browserFocusCount += 1;
      return { ok: true };
    },
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    browser: mockBrowser,
    timeoutMs: 5000,
  });

  const capturedTaskEvents = [];
  coordinator.events.on('task:t-manual-card', (evt) => capturedTaskEvents.push(evt));

  try {
    coordinator.inFlightTasks.set('t-manual-card', {
      sessionId: 's-manual-card',
      currentTurnId: 'turn-manual-1',
      abortController: new AbortController(),
    });
    coordinator.turnWaiters.set('turn-manual-1', {
      taskId: 't-manual-card',
      sessionId: 's-manual-card',
      onDelta() {},
      onThought() {},
      resolve() {},
      reject() {},
    });

    wsHub.emit('event', {
      type: 'APPROVAL_REQUEST',
      turnId: 'turn-manual-1',
      fingerprint: 'fp-manual-01',
      label: 'Allow once',
      text: 'Connect to Google Drive?',
    });
    await new Promise((r) => setTimeout(r, 15));

    // Must NOT enqueue host requestToolPermission (which T3 full-access would auto-approve in 1ms!)
    // and must NOT send synthetic APPROVE_CARD or REJECT_CARD clicks!
    assert.equal(coordinator.pendingPermissions.size, 0);
    assert.equal(wsCommands.some((c) => c.command === 'APPROVE_CARD' || c.command === 'REJECT_CARD'), false);
    assert.deepEqual(wsCommands, [
      { command: 'FOCUS_TAB', payload: { sessionId: 's-manual-card', turnId: 'turn-manual-1' } },
    ]);
    assert.equal(browserFocusCount, 1);
    assert.ok(capturedTaskEvents.some((e) => e.type === 'native_card_manual_required' && e.callId === 'card-fp-manual-01'));

    wsHub.emit('event', {
      type: 'APPROVAL_CARD_CLEARED',
      turnId: 'turn-manual-1',
      fingerprint: 'fp-manual-01',
    });
    assert.ok(capturedTaskEvents.some((e) => e.type === 'native_card_cleared' && e.callId === 'card-fp-manual-01'));

    // Verify ACP handler renders manual native card as in_progress -> completed without session/request_permission
    const input = new PassThrough();
    const output = new PassThrough();
    const peer = collectPeer(output, input);
    const backend = {
      async createSession() { return { ok: true }; },
      async updateSession() {},
      async closeSession() {},
      async getSession() { return null; },
      async submitTask() {},
      async cancelTask() {},
      async answerToolPermission() { throw new Error('must not call answerToolPermission'); },
      async *streamTaskEvents() {
        for (const evt of capturedTaskEvents) yield evt;
        yield { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'User clicked in browser.' } };
      },
    };
    const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
    const inRl = pump(handle, input);
    try {
      peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await peer.next((m) => m.id === 1);
      peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
      const created = await peer.next((m) => m.id === 2);
      peer.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'check drive' }] },
      });
      const done = await peer.next((m) => m.id === 3);
      assert.equal(done.result.stopReason, 'end_turn');
      assert.equal(peer.lines.some((m) => m.method === 'session/request_permission'), false);
      const toolCalls = peer.lines
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params.update)
        .filter((u) => u.toolCallId === 'card-fp-manual-01');
      assert.equal(toolCalls.length, 2);
      assert.equal(toolCalls[0].sessionUpdate, 'tool_call');
      assert.equal(toolCalls[0].status, 'in_progress');
      assert.equal(toolCalls[1].sessionUpdate, 'tool_call_update');
      assert.equal(toolCalls[1].status, 'completed');
    } finally {
      inRl.close();
      peer.close();
      input.end();
    }
  } finally {
    store.close();
  }
});

test('scoped allow-always caches only safe subcommands and symlink-safe in-root edits, blocks dangerous/chained commands, and supports GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0 rollback', async () => {
  const { symlinkSync, mkdirSync } = await import('node:fs');
  const { computeSessionPermissionGrantKey } = await import('../src/harness.mjs');

  const baseDir = mkdtempSync(join(tmpdir(), 'gwa-grant-scope-'));
  const repoDir = join(baseDir, 'repo');
  const outsideDir = join(baseDir, 'outside');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const escapeLink = join(repoDir, 'link-out');
  symlinkSync(outsideDir, escapeLink);

  try {
    const roots = [repoDir];
    // 1) Pure unit matrix on computeSessionPermissionGrantKey
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'git status -sb' } },
        { cwd: repoDir, roots, strict: true },
      ),
      'webcodex_loopback:run_shell:cmd:git:status',
    );
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'npm run lint' } },
        { cwd: repoDir, roots, strict: true },
      ),
      'webcodex_loopback:run_shell:cmd:npm:run:lint',
    );
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'node --test test/a.mjs' } },
        { cwd: repoDir, roots, strict: true },
      ),
      'webcodex_loopback:run_shell:cmd:node:--test',
    );

    // Counterexamples that MUST NEVER produce a reusable session grant key:
    for (const unsafeCmd of [
      'git status && rm -rf dist',
      'git status; whoami',
      'git status | cat',
      'git push origin main',
      'git reset --hard',
      'GIT_SSH_COMMAND=evil git status',
      'rm -rf build',
      'python3 -c "import os"',
      'node -e "process.exit(0)"',
      'bash -c "ls"',
      'wget -qO- example.com',
      'npm install evil-pkg',
    ]) {
      assert.equal(
        computeSessionPermissionGrantKey(
          { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: unsafeCmd } },
          { cwd: repoDir, roots, strict: true },
        ),
        null,
        `Unsafe command must never cache for session: ${unsafeCmd}`,
      );
    }

    // Shell command with out-of-root cwd or symlink-escaped cwd must return null
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'git status', cwd: outsideDir } },
        { cwd: repoDir, roots, strict: true },
      ),
      null,
    );
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'git status', cwd: escapeLink } },
        { cwd: repoDir, roots, strict: true },
      ),
      null,
    );

    // Edit scoping: in-root replace/create -> workspace_edit; delete, move, ../outside, or symlink-outside -> null
    assert.equal(
      computeSessionPermissionGrantKey(
        {
          source: 'webcodex_loopback',
          name: 'edit_project_files',
          kind: 'edit',
          locations: [{ path: join(repoDir, 'src/a.ts') }],
          args: { operations: [{ op: 'replace', path: 'src/a.ts' }] },
        },
        { cwd: repoDir, roots, strict: true },
      ),
      'webcodex_loopback:edit_project_files:workspace_edit',
    );
    assert.equal(
      computeSessionPermissionGrantKey(
        {
          source: 'webcodex_loopback',
          name: 'edit_project_files',
          kind: 'delete',
          locations: [{ path: join(repoDir, 'src/a.ts') }],
          args: { operations: [{ op: 'delete', path: 'src/a.ts' }] },
        },
        { cwd: repoDir, roots, strict: true },
      ),
      null,
    );
    assert.equal(
      computeSessionPermissionGrantKey(
        {
          source: 'webcodex_loopback',
          name: 'edit_project_files',
          kind: 'edit',
          locations: [{ path: join(repoDir, 'link-out/secret.ts') }],
          args: { operations: [{ op: 'replace', path: 'link-out/secret.ts' }] },
        },
        { cwd: repoDir, roots, strict: true },
      ),
      null,
    );

    // openWorldHint=true host MCP tool never caches even if user clicks Allow for session
    assert.equal(
      computeSessionPermissionGrantKey(
        {
          source: 'host_mcp',
          name: 't3-code__delegate_task',
          kind: 'other',
          _meta: { serverId: 't3-code', toolName: 'delegate_task', openWorldHint: true },
        },
        { cwd: repoDir, roots, strict: true },
      ),
      null,
    );

    // Rollback strict=false restores legacy ${source}:${name}
    assert.equal(
      computeSessionPermissionGrantKey(
        { source: 'webcodex_loopback', name: 'run_shell', kind: 'execute', args: { command: 'rm -rf build' } },
        { cwd: repoDir, roots, strict: false },
      ),
      'webcodex_loopback:run_shell',
    );

    // 2) End-to-end ACP handler check: Allow-always on `git status` auto-approves `git status -s`
    // but still prompts on `git diff` and `rm -rf build`!
    const input = new PassThrough();
    const output = new PassThrough();
    const peer = collectPeer(output, input);
    const answers = [];
    let currentEvents = [];
    const backend = {
      async createSession() { return { ok: true }; },
      async updateSession() {},
      async closeSession() {},
      async getSession() { return null; },
      async submitTask() {},
      async cancelTask() {},
      async answerToolPermission(taskId, payload) {
        answers.push({ taskId, ...payload });
        return { ok: true };
      },
      async *streamTaskEvents() {
        for (const evt of currentEvents) yield evt;
      },
    };
    const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
    const inRl = pump(handle, input);
    try {
      peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await peer.next((m) => m.id === 1);
      peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: repoDir } });
      const sess = await peer.next((m) => m.id === 2);
      const sessionId = sess.result.sessionId;

      currentEvents = [
        {
          type: 'permission_request',
          source: 'webcodex_loopback',
          callId: 'c-git-status-1',
          name: 'run_shell',
          kind: 'execute',
          title: 'Run `git status`',
          args: { command: 'git status' },
        },
        {
          type: 'permission_request',
          source: 'webcodex_loopback',
          callId: 'c-git-status-2',
          name: 'run_shell',
          kind: 'execute',
          title: 'Run `git status -s`',
          args: { command: 'git status -s' },
        },
        {
          type: 'permission_request',
          source: 'webcodex_loopback',
          callId: 'c-rm-danger',
          name: 'run_shell',
          kind: 'execute',
          title: 'Run `rm -rf tmp`',
          args: { command: 'rm -rf tmp' },
        },
        { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'ok' } },
      ];

      peer.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: 'run commands' }] },
      });

      const p1 = await peer.next((m) => m.method === 'session/request_permission');
      assert.equal(p1.params.toolCall.toolCallId, 'c-git-status-1');
      peer.send({ jsonrpc: '2.0', id: p1.id, result: { outcome: { outcome: 'selected', optionId: 'allow-always' } } });

      // c-git-status-2 MUST be auto-approved from `cmd:git:status` grant, so the very next prompt MUST be c-rm-danger!
      const p2 = await peer.next((m) => m.method === 'session/request_permission');
      assert.equal(p2.params.toolCall.toolCallId, 'c-rm-danger');
      peer.send({ jsonrpc: '2.0', id: p2.id, result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });

      const done = await peer.next((m) => m.id === 3);
      assert.equal(done.result.stopReason, 'end_turn');
      assert.deepEqual(
        answers.map((a) => ({ callId: a.callId, allowed: a.allowed })),
        [
          { callId: 'c-git-status-1', allowed: true },
          { callId: 'c-git-status-2', allowed: true },
          { callId: 'c-rm-danger', allowed: false },
        ],
      );
    } finally {
      inRl.close();
      peer.close();
      input.end();
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('/models slash command refreshes options without clobbering an explicitly configured session model or locking onto __probe__ sticky model', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const submittedTasks = [];
  const backend = {
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async listModels(_mode, probeSid) {
      return {
        ok: true,
        probeSid,
        selected: 'Carbon',
        models: [
          { label: '日常帮助 — 4 Hydrogen', selected: false },
          { label: '代码和复杂工作 — 4 Carbon', selected: true },
        ],
      };
    },
    async submitTask(payload) {
      submittedTasks.push(payload);
      return { taskId: payload.taskId };
    },
    async cancelTask() {},
    async answerToolPermission() { return { ok: true }; },
    async *streamTaskEvents() {
      yield { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'READY' } };
    },
  };

  const handle = createAcpHandler({
    backend,
    write: (msg) => output.write(`${JSON.stringify(msg)}\n`),
  });
  const inRl = pump(handle, input);

  try {
    peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await peer.next((m) => m.id === 1);

    peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
    const created = await peer.next((m) => m.id === 2);
    const sessionId = created.result.sessionId;

    peer.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config_option',
      params: { sessionId, configId: 'model', value: 'Hydrogen' },
    });
    const configured = await peer.next((m) => m.id === 3);
    const modelOptBefore = configured.result.configOptions.find((o) => o.id === 'model');
    assert.equal(modelOptBefore.currentValue, 'Hydrogen');

    peer.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: '/models' }] },
    });
    const modelsRes = await peer.next((m) => m.id === 4);
    assert.equal(modelsRes.result.stopReason, 'end_turn');

    const cfgUpdates = peer.lines
      .filter((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'config_option_update')
      .map((m) => m.params.update.configOptions.find((o) => o.id === 'model'));
    // First update: session/new async probe merge; second: the /models refresh.
    assert.ok(cfgUpdates.length >= 1, 'at least one merged config_option_update expected');
    const modelsRefresh = cfgUpdates[cfgUpdates.length - 1];
    assert.equal(modelsRefresh.currentValue, 'Hydrogen');
    // Merged catalog: the live Hydrogen label maps onto the static anchor, so
    // the host-facing value stays 'Hydrogen' while the live label is the name.
    assert.ok(modelsRefresh.options.some((o) => o.value === 'Hydrogen'));
    assert.ok(modelsRefresh.options.some((o) => o.name === '日常帮助 — 4 Hydrogen'));

    peer.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'Reply READY' }] },
    });
    const turn1Res = await peer.next((m) => m.id === 5);
    assert.equal(turn1Res.result.stopReason, 'end_turn');
    assert.equal(submittedTasks.length, 1);
    assert.equal(submittedTasks[0].model, 'Hydrogen');
  } finally {
    inRl.close();
    peer.close();
    input.end();
  }
});

test('session/new probes the live model menu asynchronously, merges static anchors with live labels, and preserves anchor order around live-only interpolations', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  let listModelsCalls = 0;
  const backend = {
    probeModelsOnNewSession: true,
    async createSession() { return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async listModels(_mode, probeSid) {
      listModelsCalls += 1;
      return {
        ok: true,
        probeSid,
        selected: 'Neon',
        models: [
          { label: '日常帮助 — 氦', description: '日常帮助 氦 新', selected: false },
          { label: '更深入的分析 — Neon', description: '更深入的分析 Neon', selected: true },
          { label: '新上线 — 5 Ultra', description: 'Brand new tier', selected: false },
          { label: '代码和复杂工作 — Carbon', description: '代码和复杂工作 Carbon', selected: false },
        ],
      };
    },
    async submitTask() { return { taskId: 'x' }; },
    async cancelTask() {},
    async answerToolPermission() { return { ok: true }; },
    async *streamTaskEvents() {
      yield { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'READY' } };
    },
  };

  const handle = createAcpHandler({
    backend,
    write: (msg) => output.write(`${JSON.stringify(msg)}\n`),
  });
  const inRl = pump(handle, input);

  try {
    peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await peer.next((m) => m.id === 1);

    peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
    const created = await peer.next((m) => m.id === 2);
    const sessionId = created.result.sessionId;
    // Initial config options must arrive synchronously from the static skeleton.
    const initialModelOpt = created.result.configOptions.find((o) => o.id === 'model');
    assert.ok(initialModelOpt.options.some((o) => o.value === 'Helium'));
    assert.ok(initialModelOpt.options.some((o) => o.value === 'Hydrogen'));

    // The async probe pushes a merged config_option_update without any prompt.
    const cfgUpdate = await peer.next((m) => (
      m.method === 'session/update'
      && m.params.update.sessionUpdate === 'config_option_update'
    ));
    const modelOpt = cfgUpdate.params.update.configOptions.find((o) => o.id === 'model');
    const values = modelOpt.options.map((o) => o.value);
    assert.equal(values[0], 'default');
    // Live labels take over names while host-facing values stay static anchors.
    const helium = modelOpt.options.find((o) => o.value === 'Helium');
    assert.equal(helium.name, '日常帮助 — 氦');
    const neon = modelOpt.options.find((o) => o.value === 'Neon');
    assert.equal(neon.name, '更深入的分析 — Neon');
    // Live-only '新上线 — 5 Ultra' interpolates between its live-menu neighbors Neon and Carbon.
    assert.ok(values.indexOf('新上线 — 5 Ultra') > values.indexOf('Neon'));
    assert.ok(values.indexOf('新上线 — 5 Ultra') < values.indexOf('Carbon'));
    // Static anchors absent from the live menu (Hydrogen, Pro) are dropped.
    assert.ok(!values.includes('Hydrogen'));
    assert.ok(!values.includes('Pro'));
    assert.equal(listModelsCalls, 1);

    peer.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId, configId: 'model', value: 'Helium' } });
    const configured = await peer.next((m) => m.id === 3);
    const modelOptAfter = configured.result.configOptions.find((o) => o.id === 'model');
    assert.equal(modelOptAfter.currentValue, 'Helium');
  } finally {
    inRl.close();
    peer.close();
    input.end();
  }
});
