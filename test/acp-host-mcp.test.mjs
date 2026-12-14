import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { createAcpHandler } from '../src/acp.mjs';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';

function pump(handle, input) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    Promise.resolve(handle(JSON.parse(line))).catch(() => {});
  });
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
    next(match, timeoutMs = 2000) {
      const found = lines.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve: (msg) => { clearTimeout(timer); resolve(msg); } };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('Timed out waiting for a message.'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

function fakeBackend({ events, onAnswer }) {
  const calls = [];
  return {
    calls,
    async createSession(payload) { calls.push({ type: 'createSession', payload }); return { ok: true }; },
    async updateSession() {},
    async closeSession() {},
    async getSession() { return null; },
    async submitTask(payload) { calls.push({ type: 'submitTask', payload }); },
    async cancelTask() {},
    async answerHostToolPermission(taskId, payload) {
      calls.push({ type: 'answer', taskId, payload });
      onAnswer?.(taskId, payload);
      return true;
    },
    async *streamTaskEvents() {
      for (const evt of events) yield evt;
    },
  };
}

test('host MCP permission is requested from the ACP client and a deny answer blocks the tool', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const events = [
    { type: 'permission_request', callId: 'call-1', name: 'host__echo', args: { text: 'hi' } },
    { type: 'reply_delta', delta: 'done' },
    { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'done' } },
  ];
  const backend = fakeBackend({ events });
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  pump(handle, input);

  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  const created = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: '/tmp', mcpServers: [{ name: 'host', command: '/bin/echo', args: [] }] },
  });
  assert.ok(created === undefined);
  const sessionNew = await peer.next((m) => m.id === 2);
  const sessionId = sessionNew.result.sessionId;

  const promptDone = handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'run tool' }] },
  });

  const permission = await peer.next((m) => m.method === 'session/request_permission');
  assert.equal(permission.params.sessionId, sessionId);
  assert.equal(permission.params.toolCall.toolCallId, 'call-1');
  assert.deepEqual(permission.params.options.map((o) => o.kind), ['allow_once', 'reject_once']);

  peer.send({ jsonrpc: '2.0', id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });
  await promptDone;

  const answer = backend.calls.find((c) => c.type === 'answer');
  assert.equal(answer.payload.callId, 'call-1');
  assert.equal(answer.payload.allowed, false);
  const submitted = backend.calls.find((c) => c.type === 'submitTask');
  assert.equal(submitted.payload.sessionId, sessionId);
});

test('host MCP permission accepts an explicit allow answer and forwards mcpServers to the daemon', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const events = [
    { type: 'permission_request', callId: 'call-2', name: 'host__echo', args: {} },
    { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'ok' } },
  ];
  const backend = fakeBackend({ events });
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  pump(handle, input);
  const servers = [{ name: 'host', command: '/bin/echo', args: [], env: [{ name: 'T3_TOKEN', value: 'secret' }] }];

  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: '/tmp', mcpServers: servers },
  });
  const sessionNew = await peer.next((m) => m.id === 2);
  const promptDone = handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: sessionNew.result.sessionId, prompt: [{ type: 'text', text: 'go' }] },
  });
  const permission = await peer.next((m) => m.method === 'session/request_permission');
  peer.send({ jsonrpc: '2.0', id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
  await promptDone;

  const created = backend.calls.find((c) => c.type === 'createSession');
  assert.deepEqual(created.payload.mcpServers, servers);
  const answer = backend.calls.find((c) => c.type === 'answer');
  assert.equal(answer.payload.allowed, true);
});

test('a cancelled or unanswered host permission never resolves as allowed', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.request = async () => ({ accepted: true });
  wsHub.isOnline = () => true;
  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 200 });
  try {
    const controller = new AbortController();
    const pending = coordinator.requestHostToolPermission('task-x', {
      callId: 'c1', name: 'host__echo', args: {}, signal: controller.signal,
    });
    assert.equal(coordinator.pendingPermissions.has('task-x'), true);
    controller.abort();
    assert.equal(await pending, false);

    const timeout = await coordinator.requestHostToolPermission('task-y', {
      callId: 'c2', name: 'host__echo', args: {}, timeoutMs: 20,
    });
    assert.equal(timeout, false);
    assert.equal(coordinator.pendingPermissions.size, 0);

    const allowed = coordinator.requestHostToolPermission('task-z', {
      callId: 'c3', name: 'host__echo', args: {},
    });
    assert.equal(coordinator.answerHostToolPermission('task-z', { callId: 'wrong', allowed: true }), false);
    assert.equal(coordinator.answerHostToolPermission('task-z', { callId: 'c3', allowed: true }), true);
    assert.equal(await allowed, true);
  } finally {
    store.close();
  }
});

test('daemon endpoint answers host permission by task and call id only once', async () => {
  const { createDaemonServer, listenWithSandboxFallback } = await import('../src/daemon.mjs');
  const { ExtensionWsHub } = await import('../src/ws-hub.mjs');
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'p'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({ token, store, wsHub });
  const endpoint = await listenWithSandboxFallback(daemon);
  try {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    // No pending request: the endpoint must not claim success.
    const empty = await endpoint.fetchImpl(`${endpoint.url}/internal/task/none/permission`, {
      method: 'POST', headers, body: JSON.stringify({ callId: 'c1', allowed: true }),
    });
    assert.equal(empty.status, 409);
    const malformed = await endpoint.fetchImpl(`${endpoint.url}/internal/task/none/permission`, {
      method: 'POST', headers, body: JSON.stringify({ allowed: true }),
    });
    assert.equal(malformed.status, 400);
  } finally {
    await endpoint.close();
    store.close();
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
  pump(handle, input);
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
    input.end();
  }
});

test('native confirmation card clicks only after the host allows, and never on deny', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const requests = [];
  wsHub.request = async (command, payload) => {
    requests.push({ command, payload });
    return { clicked: true, label: 'Allow once' };
  };
  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 5000 });
  const events = [];
  coordinator.events.on('task:ct', (evt) => events.push(evt));
  const settle = async (allow) => {
    coordinator.inFlightTasks.set('ct', { sessionId: 's-card', currentTurnId: 'turn-1', abortController: new AbortController() });
    coordinator.turnWaiters.set('turn-1', { taskId: 'ct', sessionId: 's-card', onDelta() {}, onThought() {}, resolve() {}, reject() {} });
    wsHub.emit('event', { type: 'APPROVAL_REQUEST', turnId: 'turn-1', fingerprint: `fp-${allow}`, label: 'Allow once', text: 'card text' });
    for (let i = 0; i < 100 && !coordinator.pendingPermissions.has('ct'); i += 1) await new Promise((r) => setTimeout(r, 2));
    coordinator.answerHostToolPermission('ct', { callId: `card-fp-${allow}`, allowed: allow });
    for (let i = 0; i < 100 && !events.some((e) => e.type === (allow ? 'approval' : 'approval_declined')); i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  try {
    await settle(false);
    assert.equal(requests.some((r) => r.command === 'APPROVE_CARD'), false);
    assert.ok(events.some((e) => e.type === 'approval_declined'));
    requests.length = 0;
    events.length = 0;
    await settle(true);
    const click = requests.find((r) => r.command === 'APPROVE_CARD');
    assert.ok(click, 'allow must click the card');
    assert.equal(click.payload.sessionId, 's-card');
    assert.equal(click.payload.turnId, 'turn-1');
    assert.ok(events.some((e) => e.type === 'approval' && e.allowed === true));
  } finally {
    store.close();
  }
});

test('streamed assistant chunks and the final tail share one message id across late thoughts', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const peer = collectPeer(output, input);
  const events = [
    { type: 'reply_delta', delta: 'abc' },
    { type: 'thought_delta', delta: 'late thought' },
    { type: 'reply_delta', delta: 'def' },
    { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'abcdef' } },
  ];
  const backend = fakeBackend({ events });
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  pump(handle, input);
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    handle({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    const sess = await peer.next((m) => m.id === 2);
    const done = handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: sess.result.sessionId, prompt: [{ type: 'text', text: 'go' }] },
    });
    await done;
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
  const backend = fakeBackend({ events });
  const handle = createAcpHandler({ backend, write: (msg) => output.write(`${JSON.stringify(msg)}\n`) });
  pump(handle, input);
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
    input.end();
  }
});
