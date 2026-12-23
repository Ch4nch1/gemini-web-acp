import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { createNativeMcpGateway } from '../src/native-mcp-gateway.mjs';
import { TaskStore } from '../src/store.mjs';

function createBackgroundHarness({ ensureTabGate = null } = {}) {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const wsLoopback = ['ws:', '', '127.0.0.1:18769', 'ws', 'extension'].join('/');
  const tabs = new Map([
    [1, { id: 1, windowId: 1, url: appHome, status: 'complete', title: 'Gemini', active: true }],
    [2, { id: 2, windowId: 1, url: `${appHome}/conv_two`, status: 'complete', title: 'Gemini 2', active: false }],
  ]);
  const wsFrames = [];
  const tabMessages = [];
  let nextTabId = 10;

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
      async get(id) { return { id, state: 'normal' }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
      async create({ url }) {
        const id = nextTabId++;
        const tab = { id, windowId: 1, url, status: 'complete', active: true };
        tabs.set(id, tab);
        return { id: 1, tabs: [tab] };
      },
    },
    scripting: { async executeScript() {} },
    tabs: {
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {} },
      async query() { return [...tabs.values()]; },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error('no tab');
        return t;
      },
      async create({ url }) {
        const id = nextTabId++;
        const tab = { id, windowId: 1, url, status: 'complete', active: true };
        tabs.set(id, tab);
        return tab;
      },
      async update(id, patch) {
        if (ensureTabGate && patch.url) {
          await ensureTabGate(id, patch.url);
        }
        const t = tabs.get(id);
        if (t) Object.assign(t, patch);
        return t;
      },
      async remove(id) { tabs.delete(id); },
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg });
        if (msg.type === 'GWA_DOM_STATUS') {
          return { ok: true, url: tabs.get(tabId)?.url || '', editorReady: true, userTurns: 0, responseCount: 0, stopVisible: false };
        }
        return { ok: true, clickedStop: true };
      },
    },
  };

  const timers = new Set();
  const intervals = new Set();
  const sandbox = {
    console,
    setTimeout: (...args) => {
      const id = setTimeout(...args);
      id.unref?.();
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: (...args) => {
      const id = setInterval(...args);
      id.unref?.();
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); clearInterval(id); },
    Date,
    Math,
    URL,
    WebSocket: FakeWebSocket,
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const bgPath = join(import.meta.dirname, '..', 'extension', 'background.js');
  vm.runInNewContext(readFileSync(bgPath, 'utf8'), sandbox, { filename: 'background.js' });
  const cleanup = () => {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  };
  return { bg: sandbox.GeminiWebAcpBackground, tabs, wsFrames, tabMessages, appHome, cleanup };
}

test('GWA-4: CANCEL_TURN without turnId releases only rec.activeTurnId and never steals another session mutex', async () => {
  const { bg, appHome, tabMessages, cleanup } = createBackgroundHarness();
  try {

  bg.sessionTabs.set('sess-a', {
    sessionId: 'sess-a',
    tabId: 1,
    conversationUrl: appHome,
    activeTurnId: null,
    generating: false,
  });
  bg.tabSessions.set(1, 'sess-a');
  bg.sessionTabs.set('sess-b', {
    sessionId: 'sess-b',
    tabId: 2,
    conversationUrl: `${appHome}/conv_two`,
    activeTurnId: null,
    generating: false,
  });
  bg.tabSessions.set(2, 'sess-b');

  // Session A acquires the send mutex (GWA_RUN_TURN ack does not release it until TURN_STAGE=submitted)
  await bg.handleRpcCommand('rpc-send-a', 'SEND_TURN', {
    sessionId: 'sess-a',
    turnId: 'turn-a',
    text: 'hello A',
  });

  // Session B tries to send concurrently -> must block behind A's mutex
  let bEnteredSend = false;
  const sendBPromise = bg.handleRpcCommand('rpc-send-b', 'SEND_TURN', {
    sessionId: 'sess-b',
    turnId: 'turn-b',
    text: 'hello B',
  }).then(() => { bEnteredSend = true; });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bEnteredSend, false, 'session B must wait while session A holds send mutex');

  // Cancelling an unrelated idle session C (with missing turnId) must NOT steal A's lock
  bg.sessionTabs.set('sess-c', {
    sessionId: 'sess-c',
    tabId: 2,
    conversationUrl: `${appHome}/conv_two`,
    activeTurnId: null,
    generating: false,
  });
  await bg.handleRpcCommand('rpc-cancel-c', 'CANCEL_TURN', { sessionId: 'sess-c' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bEnteredSend, false, 'CANCEL_TURN with no turnId on idle session must never release another holder lock');

  // Cancelling session A with omitted payload.turnId falls back to rec.activeTurnId ('turn-a') and frees B
  await bg.handleRpcCommand('rpc-cancel-a', 'CANCEL_TURN', { sessionId: 'sess-a' });
  await sendBPromise;
  assert.equal(bEnteredSend, true, 'CANCEL_TURN on active session A should release A mutex via rec.activeTurnId');

  const stopMsg = tabMessages.find((m) => m.tabId === 1 && m.msg.type === 'GWA_STOP_TURN');
  assert.equal(stopMsg?.msg.turnId, 'turn-a');
  } finally {
    cleanup();
  }
});

test('GWA-4: ensureSessionTab navigation wait runs outside the send mutex so other tabs send immediately', async () => {
  let releaseNav;
  const navBlocked = new Promise((resolve) => { releaseNav = resolve; });
  const { bg, appHome, cleanup } = createBackgroundHarness({
    ensureTabGate: async (tabId) => {
      if (tabId === 1) await navBlocked;
    },
  });
  try {

  bg.sessionTabs.set('sess-nav', {
    sessionId: 'sess-nav',
    tabId: 1,
    conversationUrl: `${appHome}/conv_old`,
    activeTurnId: null,
    generating: false,
  });
  bg.tabSessions.set(1, 'sess-nav');
  bg.sessionTabs.set('sess-ready', {
    sessionId: 'sess-ready',
    tabId: 2,
    conversationUrl: `${appHome}/conv_two`,
    activeTurnId: null,
    generating: false,
  });
  bg.tabSessions.set(2, 'sess-ready');

  // Start slow navigation for sess-nav (does not match target URL so tabs.update blocks on navBlocked)
  const navSendPromise = bg.handleRpcCommand('rpc-nav', 'SEND_TURN', {
    sessionId: 'sess-nav',
    turnId: 'turn-nav',
    conversationUrl: `${appHome}/conv_target_slow`,
    text: 'slow nav',
  });

  await new Promise((r) => setTimeout(r, 20));

  // sess-ready must acquire the send mutex and complete SEND_TURN while sess-nav is still navigating
  let readyDone = false;
  await bg.handleRpcCommand('rpc-ready', 'SEND_TURN', {
    sessionId: 'sess-ready',
    turnId: 'turn-ready',
    conversationUrl: `${appHome}/conv_two`,
    text: 'fast tab',
  });
  readyDone = true;
  assert.equal(readyDone, true);

  // Clean up both turns
  await bg.handleRpcCommand('rpc-cancel-ready', 'CANCEL_TURN', { sessionId: 'sess-ready' });
  releaseNav();
  await navSendPromise;
  await bg.handleRpcCommand('rpc-cancel-nav', 'CANCEL_TURN', { sessionId: 'sess-nav' });
  } finally {
    cleanup();
  }
});

test('GWA-5: getTunnelStatusAsync deduplicates concurrent calls via single-flight and getNativeMcpHealth is async', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-gwa5-'));
  const store = new TaskStore({ dbPath: join(dir, 'tasks.sqlite') });
  const gw = createNativeMcpGateway({
    gatewaySecret: 'test_native_mcp_secret_gwa5_0123456789abcdef',
    builtinToolsEnabled: true,
  });
  let providerCalls = 0;
  let releaseProvider;
  const gate = new Promise((resolve) => { releaseProvider = resolve; });

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub: { isOnline: () => true, on() {}, off() {}, sendJson() {}, request: async () => ({}) },
    nativeMcpGateway: gw,
    tunnelStatusProvider: async () => {
      providerCalls += 1;
      await gate;
      return { installed: true, funnelActive: true, publicMcpUrl: 'https://example.ts.net/mcp' };
    },
  });

  try {
    // Calling getNativeMcpHealth concurrently with getTunnelStatusAsync triggers only ONE provider call
    const p1 = coordinator.getNativeMcpHealth();
    const p2 = coordinator.getTunnelStatusAsync();
    const p3 = coordinator.getNativeMcpHealth();
    assert.equal(providerCalls, 1, 'concurrent callers must share one in-flight tunnel probe');

    releaseProvider();
    const [h1, t2, h3] = await Promise.all([p1, p2, p3]);
    assert.equal(t2.funnelActive, true);
    assert.equal(h1.enabled, true);
    assert.equal(h1.tunnel.funnelActive, true);
    assert.equal(h3.tunnel.funnelActive, true);
    assert.equal(providerCalls, 1);
  } finally {
    await gw.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
