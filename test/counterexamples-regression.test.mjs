import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { extensionDir } from '../src/constants.mjs';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';

test('GWA-CE-001: idle sidebar tab navigation never hijacks bound session or poisons SQLite conversation_url', async () => {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const wsLoopback = ['ws:', '', '127.0.0.1:18769', 'ws', 'extension'].join('/');
  const urlOriginal = `${appHome}/conv_original_111`;
  const urlForeign = `${appHome}/conv_foreign_222`;
  const urlFirstMigrated = `${appHome}/conv_first_333`;
  const urlSecondUnexpected = `${appHome}/conv_second_444`;

  const tabs = new Map([[10, { id: 10, windowId: 1, url: urlOriginal, status: 'complete', title: 'Original' }]]);
  const onUpdatedListeners = [];
  const wsFrames = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    constructor() {
      this.readyState = FakeWebSocket.OPEN;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) { wsFrames.push(JSON.parse(String(raw))); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
  }

  const chromeMock = {
    runtime: {
      id: 'test-ext-id',
      getURL: (p) => p,
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      onConnect: { addListener() {} },
    },
    storage: {
      local: { async get() { return { wsUrl: wsLoopback, token: 't' }; } },
      session: { async get() { return {}; }, async set() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    windows: {
      async get(id) { return { id }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
    },
    scripting: { async executeScript() {} },
    tabs: {
      onUpdated: {
        addListener(fn) { onUpdatedListeners.push(fn); },
        removeListener(fn) {
          const idx = onUpdatedListeners.indexOf(fn);
          if (idx >= 0) onUpdatedListeners.splice(idx, 1);
        },
      },
      onRemoved: { addListener() {} },
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async update(id, patch) { Object.assign(tabs.get(id), patch); return tabs.get(id); },
      async sendMessage() { return { ok: true, editorReady: true, userTurns: 0, responseCount: 0, stopVisible: false }; },
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval,
    Date,
    Math,
    WebSocket: FakeWebSocket,
    fetch: async () => ({ ok: false }),
    navigator: { userAgent: 'test' },
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'background.js'), 'utf8'), sandbox, { filename: 'background.js' });
  const bg = sandbox.GeminiWebAcpBackground;
  await new Promise((r) => setTimeout(r, 15));

  // 1) Idle tab bound to conv_original_111: clicking conv_foreign_222 in sidebar must NOT rebind or emit TAB_URL_MIGRATED
  bg.sessionTabs.set('sess_idle', {
    sessionId: 'sess_idle',
    tabId: 10,
    conversationUrl: urlOriginal,
    activeTurnId: null,
    generating: false,
    allowUrlMigration: false,
    updatedAt: Date.now(),
  });
  bg.tabSessions.set(10, 'sess_idle');
  bg.managedTabIds.add(10);

  tabs.get(10).url = urlForeign;
  for (const fn of onUpdatedListeners) fn(10, { url: urlForeign }, tabs.get(10));
  assert.equal(bg.sessionTabs.get('sess_idle').conversationUrl, urlOriginal);
  assert.equal(wsFrames.some((f) => f.type === 'TAB_URL_MIGRATED'), false);

  // 2) Active initial turn on blank /app allows exactly one migration -> conv_first_333, then locks against further navigation
  bg.sessionTabs.set('sess_new', {
    sessionId: 'sess_new',
    tabId: 10,
    conversationUrl: appHome,
    activeTurnId: null,
    generating: false,
    allowUrlMigration: false,
    updatedAt: Date.now(),
  });
  bg.tabSessions.set(10, 'sess_new');
  await bg.handleRpcCommand('rpc-1', 'SEND_TURN', {
    turnId: 'turn-first',
    sessionId: 'sess_new',
    conversationUrl: null,
    newChat: true,
    text: 'hello',
  });
  tabs.get(10).url = urlFirstMigrated;
  for (const fn of onUpdatedListeners) fn(10, { url: urlFirstMigrated }, tabs.get(10));
  assert.equal(bg.sessionTabs.get('sess_new').conversationUrl, urlFirstMigrated);
  assert.equal(wsFrames.filter((f) => f.type === 'TAB_URL_MIGRATED').length, 1);

  tabs.get(10).url = urlSecondUnexpected;
  for (const fn of onUpdatedListeners) fn(10, { url: urlSecondUnexpected }, tabs.get(10));
  assert.equal(bg.sessionTabs.get('sess_new').conversationUrl, urlFirstMigrated);
  assert.equal(wsFrames.filter((f) => f.type === 'TAB_URL_MIGRATED').length, 1);

  // 3) Daemon defense-in-depth: rejects idle or follow-up TAB_URL_MIGRATED events
  const store = new TaskStore({ dbPath: ':memory:' });
  try {
    store.upsertSession({ sessionId: 'sess_d1', cwd: '/tmp', mode: 'task' });
    store.bindSessionConversation('sess_d1', { conversationUrl: urlOriginal });
    const wsHub = new EventEmitter();
    wsHub.isOnline = () => true;
    const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 1000 });
    wsHub.emit('event', { type: 'TAB_URL_MIGRATED', sessionId: 'sess_d1', turnId: null, conversationUrl: urlForeign });
    assert.equal(store.getSession('sess_d1').conversation_url, urlOriginal);

    coordinator.turnWaiters.set('turn-followup', {
      taskId: 't1',
      sessionId: 'sess_d1',
      allowUrlMigration: false,
      onDelta() {},
      onThought() {},
      resolve() {},
      reject() {},
    });
    wsHub.emit('event', { type: 'TAB_URL_MIGRATED', sessionId: 'sess_d1', turnId: 'turn-followup', conversationUrl: urlForeign });
    assert.equal(store.getSession('sess_d1').conversation_url, urlOriginal);
  } finally {
    store.close();
  }
});

test('GWA-CE-002: Google Search/URL shells unwrap encodeURI subagent t3-thread (%253A -> %3A), c++ plus, and double-HTTP links while keeping plain noun searches', () => {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const gSearch = ['https:', '', 'www.google.com', 'search'].join('/');
  const gUrl = ['https:', '', 'www.google.com', 'url'].join('/');
  const docsBase = ['https:', '', 'docs.example.org'].join('/');

  const domSandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval,
    Date,
    Math,
    URL,
    location: { href: appHome, pathname: '/app' },
    document: {
      documentElement: {},
      body: null,
      title: 'Gemini',
      querySelectorAll: () => [],
      querySelector: () => null,
      dispatchEvent: () => true,
    },
  };
  domSandbox.window = {
    document: domSandbox.document,
    location: domSandbox.location,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    dispatchEvent: () => true,
  };
  domSandbox.globalThis = domSandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'content.js'), 'utf8'), domSandbox, { filename: 'content.js' });
  const dom = domSandbox.GeminiWebAcpDOM;

  const subagentUri = [
    't3-thread:',
    '',
    'v2',
    '00000000-0000-4000-8000-000000000001',
    'thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000002%3Adelegate-task%3Asample-subagent',
  ].join('/');
  const googleWrappedSubagent = `${gSearch}?q=${encodeURI(subagentUri)}`;
  assert.ok(googleWrappedSubagent.includes('command%253Amcp'));
  assert.deepEqual({ ...dom.unwrapGoogleWrappedUrl(googleWrappedSubagent) }, {
    target: subagentUri,
    kind: 'custom_uri',
  });

  const cppHttp = `${docsBase}/lang/c++?x=1&y=2#part`;
  assert.deepEqual({ ...dom.unwrapGoogleWrappedUrl(`${gSearch}?q=${encodeURI(cppHttp)}`) }, {
    target: cppHttp,
    kind: 'http',
  });

  const guideHttp = `${docsBase}/guide?a=1&b=2`;
  const redirectHttp = `${gUrl}?q=${encodeURIComponent(guideHttp)}&sa=D&sntz=1&usg=AOvVaw123`;
  assert.deepEqual({ ...dom.unwrapGoogleWrappedUrl(redirectHttp) }, {
    target: guideHttp,
    kind: 'http',
  });

  const multiLayer = `${gUrl}?q=${encodeURIComponent(googleWrappedSubagent)}&sa=D&usg=AOvVaw789`;
  assert.deepEqual({ ...dom.unwrapGoogleWrappedUrl(multiLayer) }, {
    target: subagentUri,
    kind: 'custom_uri',
  });

  for (const q of ['Effect+TS+Stream', 'WebCodex', 'node:sqlite+transactions', '%E7%8A%B6%E6%80%81%E6%9C%BA']) {
    assert.equal(dom.unwrapGoogleWrappedUrl(`${gSearch}?q=${q}`), null);
  }
});

test('GWA-CE-003: MV3 Service Worker wakeup gates WebSocket, QUERY_TURN_STATE, storage writes, and Turn-1 URL migration behind hydrationPromise', async () => {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const wsLoopback = ['ws:', '', '127.0.0.1:18769', 'ws', 'extension'].join('/');
  const urlTurn1Migrated = `${appHome}/conv_turn1_migrated`;
  const urlTurn7Existing = `${appHome}/conv_turn7_existing`;

  const tabs = new Map([
    [21, { id: 21, windowId: 1, url: urlTurn7Existing, status: 'complete', title: 'Turn 7' }],
    [22, { id: 22, windowId: 1, url: appHome, status: 'complete', title: 'New Chat' }],
  ]);
  const onConnectListeners = [];
  const onAlarmListeners = [];
  const onUpdatedListeners = [];
  const sessionWrites = [];
  const wsFrames = [];
  let activeSocket = null;
  let wsConstructCount = 0;

  let releaseHydration;
  const hydrationGate = new Promise((resolveGate) => {
    releaseHydration = resolveGate;
  });

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    constructor() {
      wsConstructCount += 1;
      activeSocket = this;
      this.readyState = FakeWebSocket.OPEN;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) { wsFrames.push(JSON.parse(String(raw))); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
  }

  const persistedSessionState = {
    managedWindowId: 1,
    managedPool: [
      {
        sessionId: 'sess_turn7',
        tabId: 21,
        conversationUrl: urlTurn7Existing,
        activeTurnId: 'turn_7',
        generating: true,
        allowUrlMigration: false,
      },
      {
        sessionId: 'sess_turn1',
        tabId: 22,
        conversationUrl: appHome,
        activeTurnId: 'turn_1',
        generating: true,
        allowUrlMigration: true,
      },
    ],
  };

  const chromeMock = {
    runtime: {
      id: 'test-ext-id',
      getURL: (p) => p,
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      onConnect: { addListener(fn) { onConnectListeners.push(fn); } },
    },
    storage: {
      local: { async get() { return { wsUrl: wsLoopback, token: 't' }; } },
      session: {
        async get() {
          await hydrationGate;
          return persistedSessionState;
        },
        async set(payload) {
          sessionWrites.push(payload);
        },
      },
    },
    alarms: {
      create() {},
      onAlarm: { addListener(fn) { onAlarmListeners.push(fn); } },
    },
    windows: {
      async get(id) { return { id }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
    },
    scripting: { async executeScript() {} },
    tabs: {
      onUpdated: {
        addListener(fn) { onUpdatedListeners.push(fn); },
        removeListener() {},
      },
      onRemoved: { addListener() {} },
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async update(id, patch) { Object.assign(tabs.get(id), patch); return tabs.get(id); },
      async sendMessage(_tabId, msg) {
        if (msg?.type === 'GWA_TURN_STATE') {
          return {
            ok: true,
            status: 'completed',
            finalText: 'Recovered turn 7 answer',
            conversationUrl: urlTurn7Existing,
            title: 'Turn 7',
          };
        }
        return { ok: true };
      },
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval,
    Date,
    Math,
    WebSocket: FakeWebSocket,
    fetch: async () => ({ ok: false }),
    navigator: { userAgent: 'test' },
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'background.js'), 'utf8'), sandbox, { filename: 'background.js' });
  const bg = sandbox.GeminiWebAcpBackground;

  // Simulate immediate MV3 wakeup triggers firing BEFORE chrome.storage.session.get resolves:
  const portMessageListeners = [];
  for (const fn of onConnectListeners) {
    fn({
      name: 'gwa-keepalive',
      onMessage: { addListener(cb) { portMessageListeners.push(cb); } },
      onDisconnect: { addListener() {} },
    });
  }
  for (const cb of portMessageListeners) cb({ ping: true });
  for (const fn of onAlarmListeners) fn({ name: 'gwa-ws-keepalive' });

  // Also queue an early QUERY_TURN_STATE RPC and a Turn-1 tab URL migration while hydration is still blocked:
  const earlyQueryPromise = bg.handleRpcCommand('rpc-early', 'QUERY_TURN_STATE', {
    sessionId: 'sess_turn7',
    turnId: 'turn_7',
  });
  tabs.get(22).url = urlTurn1Migrated;
  for (const fn of onUpdatedListeners) fn(22, { url: urlTurn1Migrated }, tabs.get(22));

  await new Promise((r) => setTimeout(r, 15));
  // WebSocket must NOT open prematurely with an empty managedTabs pool, and empty state must never clobber session storage
  assert.equal(wsConstructCount, 0);
  assert.equal(sessionWrites.length, 0);

  // Release chrome.storage.session hydration
  releaseHydration();
  await earlyQueryPromise;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(wsConstructCount, 1);
  assert.ok(activeSocket);
  const hello = wsFrames.find((f) => f.type === 'HELLO');
  assert.ok(hello);
  assert.equal(hello.managedTabs.length, 2);

  // Early QUERY_TURN_STATE resolved to the hydrated tab instead of `no_bound_tab`
  const rpcReply = wsFrames.find((f) => f.type === 'RPC_RESULT' && f.id === 'rpc-early');
  assert.ok(rpcReply);
  assert.equal(rpcReply.ok, true);
  assert.equal(rpcReply.result.status, 'completed');
  assert.equal(rpcReply.result.finalText, 'Recovered turn 7 answer');

  // Turn-1 allowUrlMigration survived SW restart and accepted the expected /app -> /app/<id> migration without drift
  assert.equal(bg.sessionTabs.get('sess_turn1').conversationUrl, urlTurn1Migrated);
  assert.equal(bg.sessionTabs.get('sess_turn1').allowUrlMigration, false);
  assert.equal(wsFrames.some((f) => f.type === 'TAB_CONVERSATION_DRIFT'), false);
  assert.equal(wsFrames.some((f) => f.type === 'TAB_URL_MIGRATED' && f.sessionId === 'sess_turn1'), true);
});
