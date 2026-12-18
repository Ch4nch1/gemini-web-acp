import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import vm from 'node:vm';
import { createDaemonBackend, serveAcp } from '../src/acp.mjs';
import { extensionDir } from '../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';

function createAcpPeer(acpInput, acpOutput) {
  const rl = readline.createInterface({ input: acpOutput, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'session/update') {
      notifications.push(msg.params);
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
        acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      acpInput.end();
      rl.close();
    },
  };
}

test('DOM engine scrapeManualTurns(cleanPulledHistory) and scrapeSidebarRecentConversations extract clean turns and sidebar links', () => {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const makeQueryEl = (txt) => ({
    querySelector: () => null,
    cloneNode: () => ({
      querySelectorAll: () => [],
      innerText: txt,
      textContent: txt,
    }),
  });
  const makeRespEl = (txt) => {
    const textChild = { nodeType: 3, nodeValue: txt };
    const msgContent = {
      nodeType: 1,
      tagName: 'MESSAGE-CONTENT',
      isConnected: true,
      parentElement: null,
      hidden: false,
      getAttribute: () => null,
      closest: () => null,
      contains: () => false,
      childNodes: [textChild],
    };
    return {
      querySelectorAll: (sel) => (sel.includes('message-content') ? [msgContent] : []),
    };
  };

  const userNodes = [
    makeQueryEl('How should we slice ADR 51 modules?'),
    makeQueryEl('[gwa:abcdef123456]\n<user_request>\nCheck src/store.mjs\n</user_request>'),
    makeQueryEl('[Local WebCodex Tool Results]\n[Tool #1: read_files | status=ok]\n...'),
  ];
  const respNodes = [
    makeRespEl('Keep each vertical slice under 500 lines.'),
    makeRespEl('Let me read it first.\n\n```json\n{"gwa_mcp_call":{"nonce":"12345678","calls":[{"tool":"read_files","arguments":{}}]}}\n```'),
    makeRespEl('`src/store.mjs` uses SQLite WAL mode.'),
  ];
  const sidebarAnchors = [
    {
      getAttribute: (k) => (k === 'href' ? '/app/conv_sidebar_one' : null),
      cloneNode: () => ({
        querySelectorAll: () => [],
        textContent: '  ADR 51 Architecture Discussion  ',
      }),
    },
    {
      getAttribute: (k) => (k === 'href' ? '/app/settings' : null),
      cloneNode: () => ({ querySelectorAll: () => [], textContent: 'Settings' }),
    },
    {
      getAttribute: (k) => (k === 'href' ? `${appHome}/conv_sidebar_two` : null),
      cloneNode: () => ({
        querySelectorAll: () => [],
        textContent: 'Tailscale Native MCP Setup',
      }),
    },
  ];

  const domSandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval,
    Date,
    Math,
    URL,
    location: { href: `${appHome}/conv_sidebar_one`, pathname: '/app/conv_sidebar_one' },
    document: {
      documentElement: {},
      body: null,
      title: 'Google Gemini - ADR 51 Architecture Discussion',
      querySelectorAll: (sel) => {
        if (sel.includes('user-query')) return userNodes;
        if (sel.includes('model-response')) return respNodes;
        if (sel.includes('conversations-list')) return sidebarAnchors;
        return [];
      },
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

  const cleaned = JSON.parse(JSON.stringify(dom.scrapeManualTurns(null, { cleanPulledHistory: true })));
  assert.deepEqual(cleaned, [
    {
      prompt: 'How should we slice ADR 51 modules?',
      reply: 'Keep each vertical slice under 500 lines.',
    },
    {
      prompt: 'Check src/store.mjs',
      reply: 'Let me read it first.',
    },
  ]);

  const recent = Array.from(
    dom.scrapeSidebarRecentConversations({ limit: 10 }),
    (c) => ({ id: c.conversationId, title: c.title }),
  );
  assert.deepEqual(recent, [
    { id: 'conv_sidebar_one', title: 'ADR 51 Architecture Discussion' },
    { id: 'conv_sidebar_two', title: 'Tailscale Native MCP Setup' },
  ]);
});

test('Background PULL_CONVERSATION rebinds without false TAB_CONVERSATION_DRIFT and blocks pulling a busy generating tab', async () => {
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const wsLoopback = ['ws:', '', '127.0.0.1:18769', 'ws', 'extension'].join('/');
  const urlOld = `${appHome}/conv_old_bound`;
  const urlPull = `${appHome}/conv_target_pull`;
  const urlBusy = `${appHome}/conv_busy_other`;

  const tabs = new Map([
    [11, { id: 11, windowId: 1, url: urlOld, status: 'complete', title: 'Old Chat', active: false }],
    [12, { id: 12, windowId: 1, url: urlBusy, status: 'complete', title: 'Busy Chat', active: true }],
  ]);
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
      async update(id, patch) {
        const t = tabs.get(id);
        Object.assign(t, patch);
        if (patch.url) {
          for (const fn of onUpdatedListeners) fn(id, { url: patch.url, status: 'complete' }, t);
        }
        return t;
      },
      async sendMessage(_tabId, msg) {
        if (msg?.type === 'GWA_SYNC_TURNS') {
          return {
            ok: true,
            windowTitle: 'Pulled Design Review',
            turns: [{ prompt: 'Started in browser', reply: 'Browser answer' }],
          };
        }
        if (msg?.type === 'GWA_LIST_RECENT_CONVERSATIONS') {
          return {
            ok: true,
            conversations: [{ conversationId: 'conv_target_pull', conversationUrl: urlPull, title: 'Pulled Design Review' }],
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
  await new Promise((r) => setTimeout(r, 15));

  bg.sessionTabs.set('sess_a', {
    sessionId: 'sess_a',
    tabId: 11,
    conversationUrl: urlOld,
    activeTurnId: null,
    generating: false,
    allowUrlMigration: false,
    updatedAt: Date.now(),
  });
  bg.tabSessions.set(11, 'sess_a');
  bg.managedTabIds.add(11);

  bg.sessionTabs.set('sess_b', {
    sessionId: 'sess_b',
    tabId: 12,
    conversationUrl: urlBusy,
    activeTurnId: 'turn_b_1',
    generating: true,
    allowUrlMigration: false,
    updatedAt: Date.now(),
  });
  bg.tabSessions.set(12, 'sess_b');
  bg.managedTabIds.add(12);

  // 1) Attempting to pull a conversation actively generating in sess_b fails closed with ERR_CONVERSATION_BUSY
  await bg.handleRpcCommand('rpc-busy', 'PULL_CONVERSATION', {
    sessionId: 'sess_a',
    conversationUrl: urlBusy,
  });
  const busyRes = wsFrames.find((f) => f.type === 'RPC_RESULT' && f.id === 'rpc-busy');
  assert.equal(busyRes?.ok, false);
  assert.equal(busyRes?.code, 'ERR_CONVERSATION_BUSY');

  // 2) Pulling urlPull onto sess_a explicitly rebinds tab 11 without emitting TAB_CONVERSATION_DRIFT
  await bg.handleRpcCommand('rpc-pull', 'PULL_CONVERSATION', {
    sessionId: 'sess_a',
    conversationUrl: urlPull,
  });
  const pullRes = wsFrames.find((f) => f.type === 'RPC_RESULT' && f.id === 'rpc-pull');
  assert.equal(pullRes?.ok, true);
  assert.equal(pullRes?.result?.conversationUrl, urlPull);
  assert.equal(pullRes?.result?.turns?.length, 1);
  assert.equal(wsFrames.some((f) => f.type === 'TAB_CONVERSATION_DRIFT'), false);
});

test('ACP E2E /pull lists, imports by title/ID/current, replays on session/load, syncs pre-marker manual deltas, and sends full tool header on next ACP turn', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'gwa-pull-e2e-'));
  writeFileSync(join(wsDir, 'README.md'), '# Pull E2E\n');
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'k'.repeat(64);
  const appHome = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const targetUrl = `${appHome}/conv_web_started_1`;

  const browserTurns = [
    { prompt: 'Draft the Web + Mac unified ACP plan', reply: 'Here is the 4-commit architecture.' },
    { prompt: 'Make sure Tailscale Funnel uses an isolated port', reply: 'Agreed: 18770 has zero /internal routes.' },
  ];
  const sentTurns = [];

  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });
  wsHub.request = async (command, payload) => {
    if (command === 'LIST_RECENT_CONVERSATIONS') {
      return {
        ok: true,
        conversations: [
          {
            conversationId: 'conv_web_started_1',
            conversationUrl: targetUrl,
            title: 'Unified ACP Architecture',
            source: 'open_tab',
            active: true,
            generating: false,
          },
        ],
      };
    }
    if (command === 'PULL_CONVERSATION') {
      return {
        ok: true,
        tabId: 77,
        conversationUrl: targetUrl,
        windowTitle: 'Google Gemini - Unified ACP Architecture',
        turns: [...browserTurns],
      };
    }
    if (command === 'SYNC_CONVERSATION') {
      return {
        ok: true,
        windowTitle: 'Google Gemini - Unified ACP Architecture',
        turns: [...browserTurns],
      };
    }
    if (command === 'SEND_TURN') {
      sentTurns.push(payload);
      queueMicrotask(() => {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Continued seamlessly inside pulled conversation!',
          conversationUrl: targetUrl,
          title: 'Unified ACP Architecture',
        });
      });
      return { accepted: true };
    }
    return {};
  };

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:pull-demo',
      };
    },
    async callTool() {
      return { isError: false, output: '# Pull E2E' };
    },
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);
  const input = new PassThrough();
  const output = new PassThrough();
  const servePromise = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const peer = createAcpPeer(input, output);

  try {
    await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = await peer.call('session/new', { cwd: wsDir });
    const sid = created.result.sessionId;

    // 1) `/pull list` lists open tabs & sidebar conversations
    peer.notifications.length = 0;
    const listRes = await peer.call('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: '/pull list' }],
    });
    assert.equal(listRes.result.stopReason, 'end_turn');
    const listText = peer.notifications
      .filter((n) => n.update?.sessionUpdate === 'agent_message_chunk')
      .map((n) => n.update.content.text)
      .join('');
    assert.match(listText, /Unified ACP Architecture/);
    assert.match(listText, /conv_web_started_1/);

    // 2) `/pull Unified ACP` resolves by title, persists session + 2 imported turns, and emits history card
    peer.notifications.length = 0;
    const pullRes = await peer.call('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: '/pull Unified ACP' }],
    });
    assert.equal(pullRes.result.stopReason, 'end_turn');
    const pullCard = peer.notifications.find((n) => n.update?.sessionUpdate === 'tool_call');
    assert.ok(pullCard, 'Expected collapsible history card for pulled turns');
    assert.match(pullCard.update.title, /已拉取 Gemini Web 对话 \(2 轮\) · Unified ACP Architecture/);
    assert.match(pullCard.update.rawOutput, /18770 has zero \/internal routes/);

    // 3) User types 1 more manual turn in browser BEFORE first T3 coding prompt -> `/sync` picks up only delta turn #3!
    browserTurns.push({ prompt: 'One more note from Chrome', reply: 'Got that Chrome note.' });
    peer.notifications.length = 0;
    const syncRes = await peer.call('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: '/sync' }],
    });
    assert.equal(syncRes.result.stopReason, 'end_turn');
    const syncCard = peer.notifications.find((n) => n.update?.sessionUpdate === 'tool_call');
    assert.ok(syncCard);
    assert.match(syncCard.update.title, /\(1 轮\)/);
    assert.match(syncCard.update.rawOutput, /One more note from Chrome/);

    // 4) Next real coding turn in T3 continues in the SAME `targetUrl` (`newChat: false`) AND injects full tool header since `first_marker` was null!
    const followRes = await peer.call('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: 'Now inspect README.md and summarize.' }],
    });
    assert.equal(followRes.result.stopReason, 'end_turn');
    assert.equal(sentTurns.length, 1);
    assert.equal(sentTurns[0].newChat, false);
    assert.equal(sentTurns[0].conversationUrl, targetUrl);
    assert.match(sentTurns[0].text, /Available tools:/, 'First ACP turn on a pulled conversation must inject full tool header');

    // 5) `session/load` replays all 4 turns (2 pulled + 1 synced + 1 ACP turn) in order!
    peer.notifications.length = 0;
    await peer.call('session/load', { sessionId: sid, cwd: wsDir });
    const replayedUsers = peer.notifications
      .filter((n) => n.update?.sessionUpdate === 'user_message_chunk' && n.update?._meta?.isReplay)
      .map((n) => n.update.content.text);
    assert.equal(replayedUsers.length, 4);
    assert.equal(replayedUsers[0], 'Draft the Web + Mac unified ACP plan');
    assert.equal(replayedUsers[2], 'One more note from Chrome');
  } finally {
    peer.close();
    await servePromise;
    await endpoint.close();
    store.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('TaskStore.recordExternalTurns backfills empty manual replies even after inflated synced_external_count, and /sync surfaces inProgress thinking notice', async () => {
  // 1) Store backfill + recovery from previously inflated synced_external_count (e.g. 4 duplicate empty rows)
  {
    const store = new TaskStore({ dbPath: ':memory:' });
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_backfill_1'].join('/');
    try {
      store.upsertSession({ sessionId: 'sess_backfill', cwd: '/tmp' });
      store.recordSessionSubmission('sess_backfill', {
        taskId: 'task_anchor',
        marker: 'gwa:111122223333',
        conversationUrl: convUrl,
      });

      // Simulate old buggy scrape: 4 duplicate empty-reply entries recorded, inflating synced_external_count to 4
      const inflated = store.recordExternalTurns('sess_backfill', [
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '' },
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '' },
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '' },
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '' },
      ]);
      assert.equal(inflated.delta.length, 4);
      assert.equal(inflated.session.synced_external_count, 4);
      const turnsAfterInflated = inflated.session.turns;

      // Now fixed scrape returns 1 deduplicated turn with the real completed reply:
      // it must backfill index 0's reply and emit it in delta without incrementing sessions.turns!
      const backfilled = store.recordExternalTurns('sess_backfill', [
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '完整的电池充电设计方案如下。' },
      ]);
      assert.deepEqual(backfilled.delta, [
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '完整的电池充电设计方案如下。' },
      ]);
      assert.equal(backfilled.session.turns, turnsAfterInflated);

      // Re-syncing the same completed turn is now a no-op
      const noOp = store.recordExternalTurns('sess_backfill', [
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '完整的电池充电设计方案如下。' },
      ]);
      assert.equal(noOp.delta.length, 0);

      // A subsequent brand-new manual turn at index 1 (< inflated synced_external_count 4) is still picked up cleanly
      const nextManual = store.recordExternalTurns('sess_backfill', [
        { prompt: '看看我们的电池充电部分应该怎么做', reply: '完整的电池充电设计方案如下。' },
        { prompt: '那 NTC 采样电阻选多大？', reply: '建议 10kΩ 1% 精度。' },
      ]);
      assert.deepEqual(nextManual.delta, [
        { prompt: '那 NTC 采样电阻选多大？', reply: '建议 10kΩ 1% 精度。' },
      ]);
      assert.equal(nextManual.session.turns, turnsAfterInflated + 1);
    } finally {
      store.close();
    }
  }

  // 2) ACP /sync returns a clear in-progress notice without emitting an empty card when Gemini Web is still thinking
  {
    const wsDir = mkdtempSync(join(tmpdir(), 'gwa-sync-inprog-'));
    const store = new TaskStore({ dbPath: ':memory:' });
    const token = 's'.repeat(64);
    const targetUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_sync_inprog'].join('/');

    let syncResponse = {
      ok: true,
      windowTitle: 'Battery Charging Review',
      turns: [],
      inProgress: true,
      pendingPrompt: '看看我们的电池充电部分应该怎么做',
    };

    const wsHub = new EventEmitter();
    wsHub.attach = () => {};
    wsHub.close = () => {};
    wsHub.isOnline = () => true;
    wsHub.status = () => ({ online: true });
    wsHub.request = async (command) => {
      if (command === 'SYNC_CONVERSATION') return syncResponse;
      return {};
    };

    const daemon = createDaemonServer({ token, store, wsHub });
    const endpoint = await listenWithSandboxFallback(daemon);
    const input = new PassThrough();
    const output = new PassThrough();
    const servePromise = serveAcp({
      input,
      output,
      backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
    });
    const peer = createAcpPeer(input, output);

    try {
      await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const created = await peer.call('session/new', { cwd: wsDir });
      const sid = created.result.sessionId;
      store.upsertSession({ sessionId: sid, cwd: wsDir });
      store.recordSessionSubmission(sid, {
        taskId: 'task_sync_anchor',
        marker: 'gwa:556677889900',
        conversationUrl: targetUrl,
        windowTitle: 'Battery Charging Review',
      });
      await peer.call('session/load', { sessionId: sid, cwd: wsDir });

      peer.notifications.length = 0;
      const res1 = await peer.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: '/sync' }],
      });
      assert.equal(res1.result.stopReason, 'end_turn');
      assert.equal(
        peer.notifications.some((n) => n.update?.sessionUpdate === 'tool_call'),
        false,
        'must not emit an empty sync card while Gemini Web is still thinking',
      );
      const notice = peer.notifications
        .filter((n) => n.update?.sessionUpdate === 'agent_message_chunk')
        .map((n) => n.update.content.text)
        .join('');
      assert.match(notice, /思考\/生成中/);

      // Once Gemini finishes, a follow-up /sync imports the real reply cleanly
      syncResponse = {
        ok: true,
        windowTitle: 'Battery Charging Review',
        turns: [{ prompt: '看看我们的电池充电部分应该怎么做', reply: '完整充电保护方案已生成。' }],
        inProgress: false,
        pendingPrompt: '',
      };
      peer.notifications.length = 0;
      const res2 = await peer.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: '/sync' }],
      });
      assert.equal(res2.result.stopReason, 'end_turn');
      const card = peer.notifications.find((n) => n.update?.sessionUpdate === 'tool_call');
      assert.ok(card);
      assert.match(card.update.title, /\(1 轮\)/);
      assert.match(card.update.rawOutput, /完整充电保护方案已生成。/);
    } finally {
      peer.close();
      await servePromise;
      await endpoint.close();
      store.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  }
});

