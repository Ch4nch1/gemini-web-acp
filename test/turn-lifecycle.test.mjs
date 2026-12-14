import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { WebAcpError } from '../src/constants.mjs';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, limit = 150) {
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('Condition timed out.');
}

function fixture(request, { webcodex, timeoutMs = 80, reconnectGraceMs = 120 } = {}) {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  let online = true;
  wsHub.request = request;
  wsHub.isOnline = () => online;
  wsHub.setOnline = (val) => { online = Boolean(val); };
  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    ...(webcodex ? { webcodex } : {}),
    timeoutMs,
    reconnectGraceMs,
  });
  const submit = (taskId, extra = {}) =>
    coordinator.submit({ taskId, prompt: 'test', mode: 'chat', ...extra });
  return { store, wsHub, coordinator, submit };
}

function extractPromptNonce(text) {
  const m1 = String(text || '').match(/Call nonce for this prompt:\s*([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = String(text || '').match(/nonce=([a-zA-Z0-9_-]+)/);
  return m2 ? m2[1] : null;
}

test('offline request releases the turn waiter and its timeout', async () => {
  const f = fixture(async () => {
    throw new WebAcpError('ERR_EXTENSION_OFFLINE', 'Offline.', 503);
  });
  try {
    f.submit('offline');
    await until(() => f.store.get('offline')?.status === 'failed');
    assert.equal(f.store.get('offline').error_code, 'ERR_EXTENSION_OFFLINE');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    await delay(100);
  } finally {
    f.store.close();
  }
});

test('cancellation releases the waiter and allows a later task', async () => {
  let turn;
  const f = fixture(async (command, payload) => {
    if (command === 'SEND_TURN') {
      turn = payload;
      return { accepted: true };
    }
    return { cancelled: true };
  });
  try {
    f.submit('cancelled');
    await until(() => Boolean(turn));
    await f.coordinator.cancel('cancelled');
    await until(() => f.coordinator.inFlightTasks.size === 0);
    assert.equal(f.store.get('cancelled').status, 'cancelled');
    assert.equal(f.coordinator.turnWaiters.size, 0);

    turn = null;
    f.submit('next');
    await until(() => Boolean(turn));
    f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'ok' });
    await until(() => f.store.get('next')?.status === 'completed');
    assert.equal(f.store.get('next').reply, 'ok');
    await delay(100);
  } finally {
    f.store.close();
  }
});

test('timeout settles the task and clears the waiter', async () => {
  const f = fixture(async () => ({ accepted: true }));
  try {
    f.submit('timeout');
    await until(() => f.store.get('timeout')?.status === 'failed');
    assert.equal(f.store.get('timeout').error_code, 'ERR_TASK_TIMEOUT');
    assert.equal(f.coordinator.turnWaiters.size, 0);
  } finally {
    f.store.close();
  }
});

test('completion before the send acknowledgment is retained', async () => {
  let turn;
  let acknowledge;
  const f = fixture((_command, payload) => {
    turn = payload;
    return new Promise((resolve) => {
      acknowledge = resolve;
    });
  });
  try {
    f.submit('early-completion');
    await until(() => Boolean(turn));
    f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'early' });
    acknowledge({ accepted: true });
    await until(() => f.store.get('early-completion')?.status === 'completed');
    assert.equal(f.store.get('early-completion').reply, 'early');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    await delay(100);
  } finally {
    f.store.close();
  }
});

test('timeout while the send acknowledgment is pending settles the task', async () => {
  const f = fixture(() => new Promise(() => {}));
  try {
    f.submit('pending-timeout');
    await until(() => f.store.get('pending-timeout')?.status === 'failed');
    assert.equal(f.store.get('pending-timeout').error_code, 'ERR_TASK_TIMEOUT');
    assert.equal(f.coordinator.turnWaiters.size, 0);
  } finally {
    f.store.close();
  }
});

test('browser error after acceptance settles the task', async () => {
  let turn;
  const f = fixture(async (_command, payload) => {
    turn = payload;
    return { accepted: true };
  });
  try {
    f.submit('browser-error');
    await until(() => Boolean(turn));
    f.wsHub.emit('event', {
      type: 'TURN_ERROR',
      turnId: turn.turnId,
      code: 'ERR_TAB_CLOSED',
      detail: 'Tab closed.',
    });
    await until(() => f.store.get('browser-error')?.status === 'failed');
    assert.equal(f.store.get('browser-error').error_code, 'ERR_TAB_CLOSED');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    await delay(100);
  } finally {
    f.store.close();
  }
});

test('disconnect while the send request is pending does not leave a rejection', async () => {
  let rejectRequest;
  const f = fixture(() => new Promise((_, reject) => {
    rejectRequest = reject;
  }));
  try {
    f.submit('disconnect');
    await until(() => Boolean(rejectRequest));
    f.wsHub.emit('disconnected');
    rejectRequest(new WebAcpError('ERR_EXTENSION_DISCONNECTED', 'Disconnected.', 503));
    await until(() => f.store.get('disconnect')?.status === 'failed');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    await delay(100);
  } finally {
    f.store.close();
  }
});

test('mismatched envelope recovers on retry without leaking raw json; prose mentioning key passes', async () => {
  const turns = [];
  const toolCallsSeen = [];
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:test',
      };
    },
    async callTool(name, args) {
      toolCallsSeen.push({ name, args });
      return { isError: false, output: 'version: 0.2.0' };
    },
  };

  let f;
  f = fixture(async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    turns.push(payload);
    queueMicrotask(() => {
      const currentId = extractPromptNonce(payload.text);
      if (turns.length === 1) {
        const badBlock = [
          'Checking files.',
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce: 'mismatch_id',
              calls: [{ tool: 'read_files', arguments: { items: [{ path: 'package.json' }] } }],
            },
          }),
          '```',
        ].join('\n');
        f.wsHub.emit('event', { type: 'STREAM_DELTA', turnId: payload.turnId, fullText: badBlock });
        f.wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: badBlock });
      } else if (turns.length === 2) {
        assert.match(payload.text, /Protocol Error/);
        const validBlock = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce: currentId,
              calls: [{ tool: 'read_files', arguments: { items: [{ path: 'package.json' }] } }],
            },
          }),
          '```',
        ].join('\n');
        f.wsHub.emit('event', { type: 'STREAM_DELTA', turnId: payload.turnId, fullText: validBlock });
        f.wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: validBlock });
      } else {
        const answer = 'Verified package.json via gwa_mcp_call loopback protocol: version is 0.2.0.';
        f.wsHub.emit('event', { type: 'STREAM_DELTA', turnId: payload.turnId, fullText: answer });
        f.wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: answer });
      }
    });
    return { accepted: true };
  }, { webcodex: mockWebcodex, timeoutMs: 500 });

  try {
    f.submit('self-heal', { mode: 'task', directory: process.cwd() });
    await until(() => f.store.get('self-heal')?.status === 'completed');

    const completed = f.store.get('self-heal');
    assert.equal(toolCallsSeen.length, 1);
    assert.ok(!completed.reply.includes('mismatch_id'));
    assert.ok(completed.reply.includes('Checking files.'));
    assert.ok(completed.reply.includes('Verified package.json via gwa_mcp_call loopback protocol'));

    const streamedText = f.coordinator
      .getTaskEvents('self-heal')
      .filter((e) => e.type === 'reply_delta')
      .map((e) => e.delta)
      .join('');
    assert.ok(!streamedText.includes('mismatch_id'));
    assert.ok(!streamedText.includes('"calls"'));
  } finally {
    f.store.close();
  }
});

test('transient WS disconnect mid-turn survives within grace window and reconciles missed stream delta', async () => {
  let turn;
  const f = fixture(async (command, payload) => {
    if (command === 'SEND_TURN') {
      turn = payload;
      return { accepted: true };
    }
    if (command === 'QUERY_TURN_STATE') {
      return {
        ok: true,
        turnId: payload.turnId,
        status: 'running',
        currentText: 'Hello after blip',
      };
    }
    return {};
  }, { timeoutMs: 800, reconnectGraceMs: 250 });

  try {
    f.submit('ws-grace-running', { sessionId: 'sess-grace-1' });
    await until(() => Boolean(turn));

    f.wsHub.emit('event', { type: 'STREAM_DELTA', turnId: turn.turnId, fullText: 'Hello' });
    f.wsHub.setOnline(false);
    f.wsHub.emit('disconnected');
    await delay(30);
    assert.equal(f.store.get('ws-grace-running').status, 'running');

    f.wsHub.setOnline(true);
    f.wsHub.emit('ready', {});
    await delay(30);
    f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'Hello after blip!' });

    await until(() => f.store.get('ws-grace-running')?.status === 'completed');
    assert.equal(f.store.get('ws-grace-running').reply, 'Hello after blip!');
    const streamed = f.coordinator
      .getTaskEvents('ws-grace-running')
      .filter((e) => e.type === 'reply_delta')
      .map((e) => e.delta)
      .join('');
    assert.equal(streamed, 'Hello after blip!');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    assert.equal(f.coordinator.disconnectGraceTimer, null);
  } finally {
    f.store.close();
  }
});

test('turn finishing while WS is briefly offline resolves immediately via QUERY_TURN_STATE on reconnect', async () => {
  let turn;
  const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_reconnected_99'].join('/');
  const f = fixture(async (command, payload) => {
    if (command === 'SEND_TURN') {
      turn = payload;
      return { accepted: true };
    }
    if (command === 'QUERY_TURN_STATE') {
      return {
        ok: true,
        turnId: payload.turnId,
        status: 'completed',
        finalText: 'Completed during SW restart',
        conversationUrl: convUrl,
        title: 'Recovered Chat',
      };
    }
    return {};
  }, { timeoutMs: 800, reconnectGraceMs: 250 });

  try {
    f.submit('ws-grace-done', { sessionId: 'sess-grace-2' });
    await until(() => Boolean(turn));

    f.wsHub.setOnline(false);
    f.wsHub.emit('disconnected');
    await delay(25);

    f.wsHub.setOnline(true);
    f.wsHub.emit('ready', {});

    await until(() => f.store.get('ws-grace-done')?.status === 'completed');
    assert.equal(f.store.get('ws-grace-done').reply, 'Completed during SW restart');
    assert.equal(f.store.get('ws-grace-done').conversation_url, convUrl);
    assert.equal(f.coordinator.turnWaiters.size, 0);
  } finally {
    f.store.close();
  }
});

test('unrecovered WS disconnect rejects after reconnectGraceMs with ERR_EXTENSION_DISCONNECTED', async () => {
  let turn;
  const f = fixture(async (command, payload) => {
    if (command === 'SEND_TURN') {
      turn = payload;
      return { accepted: true };
    }
    return {};
  }, { timeoutMs: 800, reconnectGraceMs: 50 });

  try {
    f.submit('ws-grace-expired');
    await until(() => Boolean(turn));

    f.wsHub.setOnline(false);
    f.wsHub.emit('disconnected');

    await until(() => f.store.get('ws-grace-expired')?.status === 'failed');
    assert.equal(f.store.get('ws-grace-expired').error_code, 'ERR_EXTENSION_DISCONNECTED');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    assert.equal(f.coordinator.disconnectGraceTimer, null);
  } finally {
    f.store.close();
  }
});

test('a managed tab drifting to another conversation fails the turn instead of crossing sessions', async () => {
  let turn;
  const f = fixture(async (command, payload) => {
    if (command === 'SEND_TURN') {
      turn = payload;
      return { accepted: true };
    }
    return {};
  }, { timeoutMs: 800 });
  try {
    f.submit('drifted');
    await until(() => Boolean(turn));

    f.wsHub.emit('event', {
      type: 'TAB_CONVERSATION_DRIFT',
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      tabId: 42,
      boundConversationId: 'bound0001',
      actualConversationId: 'other0002',
      generating: true,
    });

    await until(() => f.store.get('drifted')?.status === 'failed');
    assert.equal(f.store.get('drifted').error_code, 'ERR_TAB_CONVERSATION_DRIFT');
    assert.equal(f.coordinator.turnWaiters.size, 0);
    await delay(50);
  } finally {
    f.store.close();
  }
});

test('an idle drift event without a turn is ignored and binds nothing', async () => {
  const f = fixture(async () => ({ accepted: true }));
  try {
    f.wsHub.emit('event', {
      type: 'TAB_CONVERSATION_DRIFT',
      sessionId: 'sess-idle',
      turnId: null,
      tabId: 7,
      boundConversationId: 'bound0001',
      actualConversationId: 'other0002',
    });
    assert.equal(f.coordinator.turnWaiters.size, 0);
    assert.equal(f.store.getSession('sess-idle'), null);
  } finally {
    f.store.close();
  }
});
