import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebAcpError, preferencesPath, readDaemonPreferences, writeDaemonPreferences } from '../src/constants.mjs';
import { WebTaskCoordinator, createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';
import { ExtensionWsHub } from '../src/ws-hub.mjs';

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

test('cold-start offline turn waits for extension reconnect, optionally auto-launches ready background browser, and honors GEMINI_WEB_ACP_BROWSER_AUTOSTART=0 / preferences.json', async () => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-autostart-prefs-'));
  try {
    // 1) Auto-launch enabled by default when profile is ready (extensionInstalledInProfile: true), coalescing concurrent turns
    {
      const store = new TaskStore({ dbPath: ':memory:' });
      const wsHub = new EventEmitter();
      let online = false;
      let launches = [];
      wsHub.isOnline = () => online;
      wsHub.request = async (command, payload) => {
        if (!online) throw new WebAcpError('ERR_EXTENSION_OFFLINE', 'Offline.', 503);
        if (command === 'SEND_TURN') {
          queueMicrotask(() => {
            wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `ok:${payload.sessionId}` });
          });
          return { accepted: true };
        }
        return {};
      };
      const browser = {
        status() {
          return {
            running: false,
            executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            appName: 'Google Chrome',
            supportsUnpackedExtension: false,
            extensionInstalledInProfile: true,
            profileId: 'default',
          };
        },
        launch(opts) {
          launches.push(opts);
          setTimeout(() => {
            online = true;
            wsHub.emit('ready', { connId: 'ext-auto-1' });
          }, 25);
          return { running: true, pid: 12345 };
        },
      };
      const coordinator = new WebTaskCoordinator({
        store,
        wsHub,
        browser,
        env: { GEMINI_WEB_ACP_DIR: state },
        connectWaitMs: 400,
        timeoutMs: 800,
      });
      try {
        coordinator.submit({ taskId: 'cold-1', sessionId: 's-cold-1', prompt: 'hi 1', mode: 'chat' });
        coordinator.submit({ taskId: 'cold-2', sessionId: 's-cold-2', prompt: 'hi 2', mode: 'chat' });
        await until(() => store.get('cold-1')?.status === 'completed' && store.get('cold-2')?.status === 'completed');
        assert.equal(launches.length, 1, 'concurrent cold-start turns must coalesce into a single background launch');
        assert.deepEqual(launches[0], { hidden: true });
        assert.equal(store.get('cold-1').reply, 'ok:s-cold-1');
        assert.equal(store.get('cold-2').reply, 'ok:s-cold-2');
      } finally {
        store.close();
      }
    }

    // 2) Uninitialized branded Chrome (supportsUnpackedExtension: false, extensionInstalledInProfile: false) never spawns a useless browser
    {
      const store = new TaskStore({ dbPath: ':memory:' });
      const wsHub = new EventEmitter();
      let launchCalled = false;
      wsHub.isOnline = () => false;
      wsHub.request = async () => {
        throw new WebAcpError('ERR_EXTENSION_OFFLINE', 'Offline.', 503);
      };
      const browser = {
        status() {
          return {
            running: false,
            executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            supportsUnpackedExtension: false,
            extensionInstalledInProfile: false,
          };
        },
        launch() {
          launchCalled = true;
          return { running: true };
        },
      };
      const coordinator = new WebTaskCoordinator({
        store,
        wsHub,
        browser,
        env: { GEMINI_WEB_ACP_DIR: state },
        connectWaitMs: 35,
        timeoutMs: 400,
      });
      try {
        coordinator.submit({ taskId: 'uninit-chrome', prompt: 'hi', mode: 'chat' });
        await until(() => store.get('uninit-chrome')?.status === 'failed');
        assert.equal(launchCalled, false);
        assert.equal(store.get('uninit-chrome').error_code, 'ERR_EXTENSION_OFFLINE');
      } finally {
        store.close();
      }
    }

    // 3) Disabled via persisted preferences.json or GEMINI_WEB_ACP_BROWSER_AUTOSTART=0 skips browser.launch() while still waiting connectWaitMs for already-open browser
    writeDaemonPreferences({ autoLaunchBrowser: false, updatedAt: 100 }, { GEMINI_WEB_ACP_DIR: state });
    assert.equal(statSync(preferencesPath({ GEMINI_WEB_ACP_DIR: state })).mode & 0o777, 0o600);
    assert.equal(readDaemonPreferences({ GEMINI_WEB_ACP_DIR: state }).autoLaunchBrowser, false);
    assert.equal(
      readDaemonPreferences({ GEMINI_WEB_ACP_DIR: state, GEMINI_WEB_ACP_BROWSER_AUTOSTART: '1' }).autoLaunchBrowser,
      true,
    );
    assert.equal(
      readDaemonPreferences({ GEMINI_WEB_ACP_DIR: state, GEMINI_WEB_ACP_BROWSER_AUTOSTART: '1' }).lockedByEnv,
      true,
    );

    {
      const store = new TaskStore({ dbPath: ':memory:' });
      const wsHub = new EventEmitter();
      let online = false;
      let launchCalled = false;
      wsHub.isOnline = () => online;
      wsHub.request = async (command, payload) => {
        if (!online) throw new WebAcpError('ERR_EXTENSION_OFFLINE', 'Offline.', 503);
        if (command === 'SEND_TURN') {
          queueMicrotask(() => wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'reconnected-only' }));
          return { accepted: true };
        }
        return {};
      };
      const browser = {
        status() {
          return { running: false, executable: '/tmp/cft', supportsUnpackedExtension: true, extensionInstalledInProfile: false };
        },
        launch() {
          launchCalled = true;
          return { running: true };
        },
      };
      const coordinator = new WebTaskCoordinator({
        store,
        wsHub,
        browser,
        env: { GEMINI_WEB_ACP_DIR: state },
        connectWaitMs: 300,
        timeoutMs: 800,
      });
      try {
        coordinator.submit({ taskId: 'wait-only', prompt: 'hi', mode: 'chat' });
        setTimeout(() => {
          online = true;
          wsHub.emit('ready', {});
        }, 25);
        await until(() => store.get('wait-only')?.status === 'completed');
        assert.equal(launchCalled, false, 'persisted autoLaunchBrowser=false must never launch closed browser');
        assert.equal(store.get('wait-only').reply, 'reconnected-only');
      } finally {
        store.close();
      }
    }

    // 4) /internal/preferences & WebSocket SET_PREFERENCES <-> PREFERENCES_SYNC round-trip
    {
      const store = new TaskStore({ dbPath: ':memory:' });
      const token = 'p'.repeat(64);
      const env = { GEMINI_WEB_ACP_DIR: state };
      const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
      const daemon = createDaemonServer({ token, store, wsHub, env });
      const endpoint = await listenWithSandboxFallback(daemon);
      const rxFrames = [];
      try {
        const ws = await wsHub.connectClient({
          wsUrl: `${endpoint.wsUrl}?token=${token}`,
          transport: endpoint.transport,
          httpServer: daemon.server,
          token,
        });
        ws.onmessage = (evt) => rxFrames.push(JSON.parse(String(evt.data)));
        ws.send(JSON.stringify({ type: 'HELLO', extensionVersion: '0.2.0', managedTabs: [] }));
        await until(() => rxFrames.some((f) => f.type === 'HELLO_ACK'));
        const helloAck = rxFrames.find((f) => f.type === 'HELLO_ACK');
        assert.equal(helloAck.preferences.autoLaunchBrowser, false);

        ws.send(JSON.stringify({ type: 'SET_PREFERENCES', preferences: { autoLaunchBrowser: true, updatedAt: 500 } }));
        await until(() => rxFrames.some((f) => f.type === 'PREFERENCES_SYNC'));
        assert.equal(readDaemonPreferences(env).autoLaunchBrowser, true);

        const httpPatch = await endpoint.fetchImpl(`${endpoint.url}/internal/preferences`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoLaunchBrowser: false }),
        });
        assert.equal(httpPatch.status, 200);
        const body = await httpPatch.json();
        assert.equal(body.preferences.autoLaunchBrowser, false);
        await until(() => rxFrames.filter((f) => f.type === 'PREFERENCES_SYNC').length >= 2);
        ws.close();
      } finally {
        await endpoint.close();
        store.close();
      }
    }
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('usage ledger aggregates completed/failed tasks per window from the store and exposes GET /internal/usage', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'u'.repeat(64);
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({ token, store, wsHub });
  const endpoint = await listenWithSandboxFallback(daemon);
  try {
    const mkTask = async (taskId, { mode = 'task', model = 'gemini-pro', prompt, reply = null, fail = false, reactSteps = 0 }) => {
      store.createTask({ taskId, sessionId: `s_${taskId}`, mode, model, marker: `m_${taskId}`, prompt });
      store.transition(taskId, 'submitting');
      store.transition(taskId, 'running');
      store.updateTaskMeta(taskId, { reactSteps, model });
      if (fail) {
        store.transition(taskId, 'failed', { errorCode: 'ERR_TEST', errorDetail: 'boom' });
      } else {
        store.transition(taskId, 'completed', { reply });
      }
    };
    await mkTask('u_done_1', { prompt: 'fix the login bug', reply: 'Fixed login flow.', reactSteps: 3, model: 'gemini-pro' });
    await mkTask('u_fail_1', { prompt: 'search the codebase', fail: true, reactSteps: 1, model: 'gemini-flash' });
    // Cancelled tasks must not count as usage.
    store.createTask({ taskId: 'u_cancel', sessionId: 's_u_cancel', mode: 'task', marker: 'm_c', prompt: 'cancelled prompt' });
    store.transition('u_cancel', 'submitting');
    store.transition('u_cancel', 'cancelled');

    const ledger = store.getUsageLedger();
    const all = ledger.windows.all;
    assert.equal(all.tasks, 2);
    assert.equal(all.completed, 1);
    assert.equal(all.failed, 1);
    assert.equal(all.reactSteps, 4);
    assert.equal(all.promptChars, 'fix the login bug'.length + 'search the codebase'.length);
    assert.equal(all.replyChars, 'Fixed login flow.'.length);
    assert.equal(all.byModel['gemini-pro'].tasks, 1);
    assert.equal(all.byModel['gemini-flash'].tasks, 1);
    assert.ok(ledger.windows.last_5h.tasks >= 2);
    assert.ok(ledger.windows.last_7d.tasks >= 2);
    assert.ok(ledger.windows.last_30d.tasks >= 2);

    const res = await endpoint.fetchImpl(`${endpoint.url}/internal/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.usage.windows.all.tasks, 2);
  } finally {
    await endpoint.close();
    store.close();
  }
});

test('long tool batch emits turn_phase awaiting_tools then restores streaming phase after the next reply delta', async () => {
  // Fixture mirrors the harness-hardening unattended test but with approvalMode 'yolo' so the
  // mutating run_shell mock actually executes (unapproved mutating tools fail fast and leave no
  // silent window). Step 1 replies with a tool envelope whose call sleeps past turnPhaseIdleMs;
  // step 2 finishes the turn.
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [
          { name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
          { name: 'run_shell', description: 'Run shell', inputSchema: { type: 'object', properties: {} } },
        ],
        url: '',
        projectRef: 'agent:local:turn-phase',
      };
    },
    async callTool(name, args) {
      if (name === 'run_shell') {
        await delay(120);
        return { isError: false, output: 'slept' };
      }
      return { isError: false, output: `ok:${name}` };
    },
  };

  let step = 0;
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    step += 1;
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_phase_demo'].join('/');
    queueMicrotask(() => {
      if (step === 1) {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: [
            '```json',
            JSON.stringify({
              gwa_mcp_call: {
                nonce,
                calls: [
                  { tool: 'read_files', arguments: { items: [{ path: 'README.md' }] } },
                  { tool: 'run_shell', arguments: { command: 'sleep 0.12' } },
                ],
              },
            }),
            '```',
          ].join('\n'),
          conversationUrl: convUrl,
        });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Tools finished; final answer ready.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    timeoutMs: 2000,
    turnPhaseIdleMs: 40,
  });
  const events = [];
  coordinator.events.on('task:t_phase_watchdog', (evt) => events.push(evt));
  try {
    coordinator.submit({
      taskId: 't_phase_watchdog',
      sessionId: 's_phase_watchdog',
      prompt: 'Run tools slowly so the phase watchdog fires',
      mode: 'task',
      approvalMode: 'yolo',
    });
    await until(() => store.get('t_phase_watchdog')?.status === 'completed');

    const phases = events.filter((e) => e.type === 'turn_phase').map((e) => e.phase);
    assert.ok(phases.includes('awaiting_tools'), `expected awaiting_tools phase, got ${JSON.stringify(phases)}`);
    const restored = events.filter((e) => e.type === 'turn_phase' && e.phase === 'streaming');
    assert.ok(restored.length >= 1, `expected streaming phase restore, got ${JSON.stringify(phases)}`);
    const awaiting = events.find((e) => e.type === 'turn_phase' && e.phase === 'awaiting_tools');
    assert.equal(awaiting.idleMs, 40);
    assert.ok(Number.isFinite(awaiting.silentSinceTs));
    // The turn must still complete normally with the reply intact.
    assert.match(store.get('t_phase_watchdog').reply, /final answer ready/);
  } finally {
    store.close();
  }
});

test('turnPhaseIdleMs=0 disables the phase watchdog entirely', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'run_shell', description: 'Run shell', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:phase-off',
      };
    },
    async callTool() {
      await delay(60);
      return { isError: false, output: 'slept' };
    },
  };
  let step = 0;
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    step += 1;
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_phase_off'].join('/');
    queueMicrotask(() => {
      if (step === 1) {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: ['```json', JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'run_shell', arguments: { command: 'sleep 0.06' } }] } }), '```'].join('\n'),
          conversationUrl: convUrl,
        });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'done', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };
  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    timeoutMs: 2000,
    turnPhaseIdleMs: 0,
  });
  const events = [];
  coordinator.events.on('task:t_phase_off', (evt) => events.push(evt));
  try {
    coordinator.submit({
      taskId: 't_phase_off',
      sessionId: 's_phase_off',
      prompt: 'Watchdog disabled',
      mode: 'task',
    });
    await until(() => store.get('t_phase_off')?.status === 'completed');
    assert.equal(events.filter((e) => e.type === 'turn_phase').length, 0);
  } finally {
    store.close();
  }
});

test('Hydrogen request falls back to the live Helium label with a one-shot notice, and probe failures keep the static model', async () => {
  // 1) Live menu has 氦 but no Hydrogen -> SEND_TURN receives the Helium label, notice emitted once.
  {
    let sentModel = null;
    let turn = null;
    const f = fixture(async (command, payload) => {
      if (command === 'SEND_TURN') {
        sentModel = payload.model;
        turn = payload;
        return { accepted: true };
      }
      if (command === 'LIST_MODELS') {
        return {
          ok: true,
          selected: 'Neon',
          models: [
            { label: '日常帮助 — 氦', description: '日常帮助 氦 新' },
            { label: '更深入的分析 — Neon', description: '更深入的分析 Neon' },
          ],
        };
      }
      return {};
    });
    try {
      f.submit('hyd-fallback', { model: 'Hydrogen' });
      await until(() => Boolean(turn));
      assert.equal(sentModel, '日常帮助 — 氦');
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'pong' });
      await until(() => f.store.get('hyd-fallback')?.status === 'completed');

      const notices = (f.coordinator.taskEventHistory.get('hyd-fallback') || [])
        .filter((e) => e.type === 'thought_delta' && String(e.delta || '').includes('Hydrogen'));
      assert.equal(notices.length, 1, 'exactly one fallback notice expected');
      assert.match(String(notices[0].delta), /氦/);
    } finally {
      f.store.close();
    }
  }

  // 2) Second turn on the same session pair: notice suppressed, fallback still applied.
  {
    const turns = [];
    const f = fixture(async (command, payload) => {
      if (command === 'SEND_TURN') {
        turns.push(payload);
        return { accepted: true };
      }
      if (command === 'LIST_MODELS') {
        return {
          ok: true,
          selected: 'Neon',
          models: [{ label: '日常帮助 — 氦', description: '日常帮助 氦 新' }],
        };
      }
      return {};
    });
    try {
      f.submit('hyd-fb-a', { model: 'Hydrogen' });
      await until(() => turns.length >= 1);
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turns[0].turnId, finalText: 'a' });
      await until(() => f.store.get('hyd-fb-a')?.status === 'completed');

      f.submit('hyd-fb-b', { model: 'Hydrogen', continueFromTaskId: 'hyd-fb-a' });
      await until(() => turns.length >= 2);
      assert.equal(turns[1].model, '日常帮助 — 氦');
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turns[1].turnId, finalText: 'b' });
      await until(() => f.store.get('hyd-fb-b')?.status === 'completed');

      const noticesB = (f.coordinator.taskEventHistory.get('hyd-fb-b') || [])
        .filter((e) => e.type === 'thought_delta' && String(e.delta || '').includes('Hydrogen'));
      assert.equal(noticesB.length, 0, 'repeat fallback on the same session pair must not re-notify');
    } finally {
      f.store.close();
    }
  }

  // 3) LIST_MODELS fails (extension offline): the requested model passes through unchanged.
  {
    let sentModel = null;
    let turn = null;
    const f = fixture(async (command, payload) => {
      if (command === 'SEND_TURN') {
        sentModel = payload.model;
        turn = payload;
        return { accepted: true };
      }
      if (command === 'LIST_MODELS') {
        throw new Error('extension offline');
      }
      return {};
    });
    try {
      f.submit('probe-fail', { model: 'Hydrogen' });
      await until(() => Boolean(turn));
      assert.equal(sentModel, 'Hydrogen');
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'ok' });
      await until(() => f.store.get('probe-fail')?.status === 'completed');
    } finally {
      f.store.close();
    }
  }

  // 4) Model exists in the live menu: no fallback, no notice.
  {
    let sentModel = null;
    let turn = null;
    const f = fixture(async (command, payload) => {
      if (command === 'SEND_TURN') {
        sentModel = payload.model;
        turn = payload;
        return { accepted: true };
      }
      if (command === 'LIST_MODELS') {
        return {
          ok: true,
          selected: 'Carbon',
          models: [{ label: '代码和复杂工作 — Carbon', description: '代码和复杂工作 Carbon' }],
        };
      }
      return {};
    });
    try {
      f.submit('carbon-direct', { model: 'Carbon' });
      await until(() => Boolean(turn));
      assert.equal(sentModel, 'Carbon');
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'ok' });
      await until(() => f.store.get('carbon-direct')?.status === 'completed');
    } finally {
      f.store.close();
    }
  }

  // 5) TURN_WARNING events from the extension surface as thought deltas on the task.
  {
    let turn = null;
    const f = fixture(async (command, payload) => {
      if (command === 'SEND_TURN') {
        turn = payload;
        return { accepted: true };
      }
      return {};
    });
    try {
      f.submit('warn-relay', { model: 'default' });
      await until(() => Boolean(turn));
      f.wsHub.emit('event', {
        type: 'TURN_WARNING',
        turnId: turn.turnId,
        code: 'MODEL_NOT_SWITCHED',
        detail: 'Model "X" could not be selected (model_not_found).',
      });
      f.wsHub.emit('event', { type: 'TURN_DONE', turnId: turn.turnId, finalText: 'ok' });
      await until(() => f.store.get('warn-relay')?.status === 'completed');
      const warns = (f.coordinator.taskEventHistory.get('warn-relay') || [])
        .filter((e) => e.type === 'thought_delta' && String(e.delta || '').includes('model_not_found'));
      assert.equal(warns.length, 1);
    } finally {
      f.store.close();
    }
  }
});
