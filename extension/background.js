/*
 * gemini-web-acp —— MV3 Background Service Worker
 * -----------------------------------------------------------------
 * Combines:
 *   1. Persistent WebSocket RPC + Streaming Event transport to ws://127.0.0.1:18769/ws/extension
 *      (Krittof/gemini-web-bridge-cli MIT pattern, replacing 350ms HTTP polling)
 *   2. Automatic content-script hot reinjection via chrome.scripting.executeScript for pre-existing tabs
 *   3. Multi-Session Managed Window & Tab Pool (`sessionTabs`, `managedTabIds`, `managedWindowId`)
 *      with short send mutex, `safeCloseTab` last-tab browser-exit guard, `waitForBlankTabReady`
 *      SPA stale-DOM protection on `newChat: true`, and 2200ms active-tab rotation
 *   4. First-turn `/app` -> `/app/<conversationId>` URL migration tracking
 *   5. Non-disruptive Settings -> Usage limits `READ_QUOTA` scraping
 */
(function (root) {
  'use strict';

  const EXTENSION_VERSION = '0.5.5';
  const DEFAULT_WS_URL = 'ws://127.0.0.1:18769/ws/extension';
  const KEEPALIVE_ALARM = 'gwa-ws-keepalive';
  const TAB_ROTATE_INTERVAL_MS = 2200;
  const SEND_MUTEX_MAX_HOLD_MS = 6000;

  let ws = null;
  let wsConnecting = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let rotateTimer = null;
  let lastRotateIndex = 0;

  let managedWindowId = null;
  let bridgePreferences = {
    autoLaunchBrowser: true,
    persistedAutoLaunchBrowser: true,
    lockedByEnv: false,
    updatedAt: 0,
  };
  // sessionId -> { sessionId, tabId, conversationUrl, activeTurnId, generating, updatedAt }
  const sessionTabs = new Map();
  // tabId -> sessionId
  const tabSessions = new Map();
  const managedTabIds = new Set();
  const keepalivePorts = new Set();
  let hydrationPromise = null;
  let hydrationComplete = false;

  // Short send-phase mutex queue so two tabs never fight for clipboard/focus during paste+submit,
  // while releasing immediately upon TURN_STAGE='submitted' so multiple tabs generate concurrently!
  let sendLockHolder = null;
  const sendLockWaiters = [];

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function parseConversationId(url) {
    if (typeof url !== 'string') return null;
    const m = url.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
    if (m && m[1] !== 'settings' && m[1] !== 'usage' && m[1] !== 'download') {
      return m[1];
    }
    return null;
  }

  function isBlankNewChatUrl(url) {
    if (typeof url !== 'string') return false;
    return /^https:\/\/([^/]+\.)?gemini\.google\.com\/app\/?(?:[?#].*)?$/i.test(url.trim());
  }

  // The bound conversation is the extension's own record, never the live tab URL: a managed tab can
  // be navigated elsewhere (another chat opened in the same window), and adopting that URL would
  // route the next turn into that conversation.
  function boundConversationId(rec) {
    return rec ? parseConversationId(rec.conversationUrl) : null;
  }

  // A conversation binding may change only through the expected first-turn /app -> /app/<id>
  // migration, or when the record is still unbound or blank.
  function isExpectedConversationMigration(rec, candidateUrl) {
    const candidateId = parseConversationId(candidateUrl);
    if (!rec || !candidateId) return false;
    const currentId = boundConversationId(rec);
    if (currentId === candidateId) return false;
    if (!currentId) return true;
    return isBlankNewChatUrl(rec.conversationUrl);
  }

  // Records that a managed tab left its bound conversation. The binding stays untouched so the
  // turn fails loudly instead of silently answering inside someone else's conversation.
  function noteTabConversationDrift(tabId, rec, candidateUrl, title = null) {
    const sessionId = rec?.sessionId;
    if (!sessionId) return null;
    const event = {
      type: 'TAB_CONVERSATION_DRIFT',
      sessionId,
      turnId: rec.activeTurnId || null,
      tabId,
      boundConversationId: boundConversationId(rec),
      actualConversationId: parseConversationId(candidateUrl),
      conversationUrl: candidateUrl || null,
      title: title || null,
      generating: Boolean(rec.generating),
    };
    wsSend(event);
    return event;
  }

  function snapshotManagedTabs() {
    return Array.from(sessionTabs.values()).map((entry) => ({
      sessionId: entry.sessionId,
      tabId: entry.tabId,
      conversationUrl: entry.conversationUrl || null,
      activeTurnId: entry.activeTurnId || null,
      generating: Boolean(entry.generating),
      allowUrlMigration: Boolean(entry.allowUrlMigration),
    }));
  }

  async function hydratePoolFromSessionStorage() {
    try {
      if (!chrome.storage?.session) return;
      const stored = await chrome.storage.session.get(['managedWindowId', 'managedPool']);
      if (managedWindowId === null && Number.isInteger(stored?.managedWindowId)) {
        try {
          await chrome.windows.get(stored.managedWindowId);
          if (managedWindowId === null) managedWindowId = stored.managedWindowId;
        } catch {
          if (managedWindowId === null) managedWindowId = null;
        }
      }
      if (Array.isArray(stored?.managedPool)) {
        for (const item of stored.managedPool) {
          if (!item?.sessionId || !Number.isInteger(item.tabId)) continue;
          if (sessionTabs.has(item.sessionId)) continue;
          try {
            const tab = await chrome.tabs.get(item.tabId);
            if (tab?.id && !sessionTabs.has(item.sessionId)) {
              const rec = {
                sessionId: item.sessionId,
                tabId: tab.id,
                conversationUrl: item.conversationUrl || null,
                activeTurnId: item.activeTurnId || null,
                generating: Boolean(item.generating),
                allowUrlMigration: Boolean(item.allowUrlMigration),
                updatedAt: Date.now(),
              };
              sessionTabs.set(item.sessionId, rec);
              tabSessions.set(tab.id, item.sessionId);
              managedTabIds.add(tab.id);
            }
          } catch {}
        }
      }
    } catch {}
  }

  function ensurePoolHydrated() {
    if (!hydrationPromise) {
      hydrationPromise = Promise.resolve()
        .then(() => hydratePoolFromSessionStorage())
        .catch(() => {})
        .finally(() => {
          hydrationComplete = true;
        });
    }
    return hydrationPromise;
  }

  async function persistPoolToSessionStorage() {
    await ensurePoolHydrated();
    try {
      if (!chrome.storage?.session) return;
      await chrome.storage.session.set({
        managedWindowId,
        managedPool: snapshotManagedTabs(),
      });
    } catch {}
  }

  /* ------------------------------------------------ WebSocket Transport */

  function applyRemotePreferences(remote) {
    if (!remote || typeof remote !== 'object') return;
    const persisted = typeof remote.persistedAutoLaunchBrowser === 'boolean'
      ? remote.persistedAutoLaunchBrowser
      : (typeof remote.autoLaunchBrowser === 'boolean' ? remote.autoLaunchBrowser : bridgePreferences.persistedAutoLaunchBrowser);
    const effective = typeof remote.autoLaunchBrowser === 'boolean' ? remote.autoLaunchBrowser : persisted;
    const updatedAt = Number.isFinite(remote.updatedAt) ? remote.updatedAt : bridgePreferences.updatedAt;
    bridgePreferences = {
      autoLaunchBrowser: effective,
      persistedAutoLaunchBrowser: persisted,
      lockedByEnv: Boolean(remote.lockedByEnv),
      updatedAt,
    };
    try {
      chrome.storage?.local?.set?.({
        autoLaunchBrowser: persisted,
        preferencesUpdatedAt: updatedAt,
      });
    } catch {}
  }

  async function setBridgePreferences({ autoLaunchBrowser }) {
    const desired = Boolean(autoLaunchBrowser);
    const updatedAt = Date.now();
    bridgePreferences = {
      ...bridgePreferences,
      autoLaunchBrowser: bridgePreferences.lockedByEnv ? bridgePreferences.autoLaunchBrowser : desired,
      persistedAutoLaunchBrowser: desired,
      updatedAt,
    };
    try {
      await chrome.storage?.local?.set?.({
        autoLaunchBrowser: desired,
        preferencesUpdatedAt: updatedAt,
      });
    } catch {}
    const wsSent = wsSend({
      type: 'SET_PREFERENCES',
      preferences: { autoLaunchBrowser: desired, updatedAt },
    });
    return { ok: true, wsSent, preferences: { ...bridgePreferences } };
  }

  async function loadBridgeConfig() {
    let fileCfg = {};
    try {
      const resp = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
      if (resp.ok) fileCfg = await resp.json();
    } catch {}

    let storageCfg = {};
    try {
      storageCfg = (await chrome.storage.local.get(['wsUrl', 'token', 'autoLaunchBrowser', 'preferencesUpdatedAt'])) || {};
    } catch {}

    if (typeof storageCfg.autoLaunchBrowser === 'boolean') {
      const storedTs = Number.isFinite(storageCfg.preferencesUpdatedAt) ? storageCfg.preferencesUpdatedAt : 0;
      if (storedTs >= bridgePreferences.updatedAt) {
        bridgePreferences = {
          ...bridgePreferences,
          autoLaunchBrowser: bridgePreferences.lockedByEnv ? bridgePreferences.autoLaunchBrowser : storageCfg.autoLaunchBrowser,
          persistedAutoLaunchBrowser: storageCfg.autoLaunchBrowser,
          updatedAt: storedTs,
        };
      }
    }

    return {
      wsUrl: storageCfg.wsUrl || fileCfg.wsUrl || DEFAULT_WS_URL,
      token: storageCfg.token || fileCfg.token || '',
    };
  }

  const BUFFERABLE_WS_TYPES = new Set([
    'RPC_RESULT',
    'TAB_URL_MIGRATED',
    'TAB_CONVERSATION_DRIFT',
    'TURN_DONE',
    'TURN_ERROR',
    'APPROVAL_REQUEST',
  ]);
  const pendingWsOutbox = [];

  function wsSend(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (payload && BUFFERABLE_WS_TYPES.has(payload.type)) {
        if (pendingWsOutbox.length >= 32) pendingWsOutbox.shift();
        pendingWsOutbox.push(payload);
      }
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function computeReconnectDelayMs(attempt) {
    return Math.min(500 * Math.pow(2, Math.min(Math.max(0, Number(attempt) || 0), 3)), 2500);
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delayMs = computeReconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectWebSocket();
    }, delayMs);
  }

  async function connectWebSocket() {
    if (wsConnecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
      return;
    }
    wsConnecting = true;
    try {
      await ensurePoolHydrated();
      const { wsUrl, token } = await loadBridgeConfig();
      const targetUrl = token
        ? `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
        : wsUrl;

      const socket = new WebSocket(targetUrl);
      ws = socket;

      socket.onopen = () => {
        wsConnecting = false;
        reconnectAttempt = 0;
        wsSend({
          type: 'HELLO',
          extensionVersion: EXTENSION_VERSION,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node',
          managedTabs: snapshotManagedTabs(),
          ...(bridgePreferences.updatedAt > 0
            ? {
                preferences: {
                  autoLaunchBrowser: bridgePreferences.persistedAutoLaunchBrowser,
                  updatedAt: bridgePreferences.updatedAt,
                },
              }
            : {}),
        });
        while (pendingWsOutbox.length > 0 && ws === socket && socket.readyState === WebSocket.OPEN) {
          const queued = pendingWsOutbox.shift();
          wsSend(queued);
        }
      };

      socket.onmessage = (evt) => {
        let msg;
        try {
          msg = JSON.parse(String(evt.data || ''));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if ((msg.type === 'HELLO_ACK' || msg.type === 'PREFERENCES_SYNC') && msg.preferences) {
          applyRemotePreferences(msg.preferences);
          return;
        }

        if (msg.type === 'PING') {
          wsSend({
            type: 'PONG',
            ts: Date.now(),
            managedTabs: snapshotManagedTabs(),
          });
          return;
        }

        if (msg.type === 'RPC_REQUEST' && typeof msg.id === 'string') {
          void handleRpcCommand(msg.id, msg.command, msg.payload || {});
        }
      };

      socket.onclose = () => {
        wsConnecting = false;
        if (ws === socket) ws = null;
        scheduleReconnect();
      };

      socket.onerror = () => {
        wsConnecting = false;
        try { socket.close(); } catch {}
      };
    } catch {
      wsConnecting = false;
      scheduleReconnect();
    }
  }

  /* ------------------------------------------- Short Send-Phase Mutex */

  function acquireSendMutex(turnId) {
    return new Promise((resolveMutex) => {
      const grant = () => {
        const autoReleaseTimer = setTimeout(() => {
          releaseSendMutex(turnId);
        }, SEND_MUTEX_MAX_HOLD_MS);
        sendLockHolder = { turnId, autoReleaseTimer };
        resolveMutex();
      };
      if (!sendLockHolder) {
        grant();
      } else {
        sendLockWaiters.push(grant);
      }
    });
  }

  function releaseSendMutex(turnId) {
    if (!sendLockHolder) return;
    if (!turnId || sendLockHolder.turnId !== turnId) return;
    clearTimeout(sendLockHolder.autoReleaseTimer);
    sendLockHolder = null;
    const next = sendLockWaiters.shift();
    if (next) next();
  }

  /* ------------------------------ Multi-Tab 2200ms Background Rotation */

  async function isWindowMinimized(windowId) {
    if (!Number.isInteger(windowId) || typeof chrome.windows?.get !== 'function') return false;
    try {
      const win = await chrome.windows.get(windowId);
      return win?.state === 'minimized';
    } catch {
      return false;
    }
  }

  // Activates a tab within its own background browser window ONLY when it is not already
  // active and its window is not minimized in the macOS Dock (preventing OS unminimize/focus steal).
  async function activateTabQuietly(tabId) {
    if (!Number.isInteger(tabId)) return false;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || tab.active) return false;
      if (await isWindowMinimized(tab.windowId)) return false;
      await chrome.tabs.update(tabId, { active: true });
      return true;
    } catch {
      return false;
    }
  }

  async function navigateTabQuietly(tab, url) {
    if (!tab?.id) return;
    const wantActive = !tab.active && !(await isWindowMinimized(tab.windowId));
    await chrome.tabs.update(tab.id, wantActive ? { url, active: true } : { url });
  }

  function pulseGeneratingTabTicks(entries) {
    if (!chrome.tabs?.sendMessage) return;
    for (const entry of entries) {
      try {
        const p = chrome.tabs.sendMessage(entry.tabId, {
          type: 'GWA_TICK_TURN',
          turnId: entry.activeTurnId || null,
        });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    }
  }

  function ensureRotationLoop() {
    if (rotateTimer) return;
    rotateTimer = setInterval(async () => {
      const generatingEntries = Array.from(sessionTabs.values()).filter((e) => e.generating && Number.isInteger(e.tabId));
      if (generatingEntries.length === 0) return;

      // Clean ISOLATED-world background heartbeat: Service Worker IPC wakes content.js
      // checkProgress() even when the window is occluded or Dock-minimized, with zero MAIN-world tampering.
      pulseGeneratingTabTicks(generatingEntries);
      if (generatingEntries.length < 2) return;

      try {
        if (managedWindowId) {
          if (await isWindowMinimized(managedWindowId)) return;
          const activeTabs = await chrome.tabs.query({ windowId: managedWindowId, active: true });
          const currentActive = activeTabs?.[0];
          if (currentActive && !managedTabIds.has(currentActive.id)) {
            return;
          }
        }
      } catch {}

      lastRotateIndex = (lastRotateIndex + 1) % generatingEntries.length;
      const target = generatingEntries[lastRotateIndex];
      await activateTabQuietly(target.tabId);
    }, TAB_ROTATE_INTERVAL_MS);
  }

  /* ----------------------- Safe Tab Close, Hot Reinjection & Blank Check */

  async function safeCloseTab(tabId) {
    if (!Number.isInteger(tabId)) return false;
    const sid = tabSessions.get(tabId);
    if (sid) {
      const rec = sessionTabs.get(sid);
      if (rec?.tabId === tabId) sessionTabs.delete(sid);
    }
    tabSessions.delete(tabId);
    managedTabIds.delete(tabId);
    await persistPoolToSessionStorage();

    try {
      await chrome.tabs.get(tabId);
    } catch {
      return false;
    }

    try {
      const allTabs = (await chrome.tabs.query({})) || [];
      if (allTabs.length <= 1) {
        await chrome.tabs.create({ url: 'chrome://newtab/', active: false });
      }
    } catch {}

    try {
      await chrome.tabs.remove(tabId);
      return true;
    } catch {
      return false;
    }
  }

  async function sendTabMessageWithRetry(tabId, message, { maxWaitMs = 10000, retryIntervalMs = 200, reinjectWaitMs = 300 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    let reinjected = false;
    let lastErr = null;

    while (Date.now() < deadline) {
      try {
        const resp = await chrome.tabs.sendMessage(tabId, message);
        if (resp !== undefined) return resp;
      } catch (err) {
        lastErr = err;
        // Hot-inject content scripts if tab existed before extension reload/install
        if (!reinjected && chrome.scripting?.executeScript) {
          reinjected = true;
          try {
            await chrome.scripting.executeScript({
              target: { tabId },
              files: ['content.js'],
            });
            await sleep(reinjectWaitMs);
            continue;
          } catch {}
        }
      }
      await sleep(retryIntervalMs);
    }
    throw new Error(lastErr?.message || `Content script in tab ${tabId} did not respond.`);
  }

  async function reinjectOpenGeminiTabs() {
    if (!chrome.tabs?.query || !chrome.scripting?.executeScript) return;
    try {
      const tabs = await chrome.tabs.query({
        url: ['https://gemini.google.com/*', 'https://*.gemini.google.com/*'],
      });
      for (const tab of tabs || []) {
        if (!Number.isInteger(tab?.id)) continue;
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js'],
        }).catch(() => {});
      }
    } catch {}
  }

  /* -------------------------------------- Managed Window & Tab Routing */

  async function ensureManagedWindow(initialUrl) {
    if (managedWindowId !== null) {
      try {
        const win = await chrome.windows.get(managedWindowId);
        if (win?.id) return { windowId: win.id, initialTabId: null };
      } catch {
        managedWindowId = null;
      }
    }

    const allWindows = (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })) || [];
    for (const win of allWindows) {
      const tabs = win.tabs || [];
      if (tabs.some((t) => managedTabIds.has(t.id))) {
        managedWindowId = win.id;
        return { windowId: win.id, initialTabId: null };
      }
    }

    // Reuse a sole blank startup tab without clobbering any existing /app/<conversationId> tab.
    for (const win of allWindows) {
      const tabs = win.tabs || [];
      if (tabs.length === 1 && !managedTabIds.has(tabs[0].id)) {
        const u = tabs[0].url || '';
        if (isBlankNewChatUrl(u) || u === 'about:blank' || u.startsWith('chrome://newtab')) {
          managedWindowId = win.id;
          return { windowId: win.id, initialTabId: tabs[0].id };
        }
      }
    }

    // After an extension reload in chrome://extensions, chrome.storage.session is cleared while
    // the managed window already holds >=2 tabs (e.g. Gemini + chrome://extensions). Adopt that
    // existing window instead of calling chrome.windows.create and stealing OS focus.
    if (allWindows.length > 0) {
      const preferred = allWindows.find((win) =>
        (win.tabs || []).some((t) => {
          const u = t.url || '';
          return u.startsWith('https://gemini.google.com/') || u.startsWith('chrome://extensions');
        }),
      ) || allWindows[0];
      managedWindowId = preferred.id;
      return { windowId: preferred.id, initialTabId: null };
    }

    const created = await chrome.windows.create({
      url: initialUrl || 'https://gemini.google.com/app',
      type: 'normal',
      focused: false,
      width: 1100,
      height: 820,
    });
    if (created?.id && created.focused && typeof chrome.windows?.update === 'function') {
      try {
        await chrome.windows.update(created.id, { focused: false });
      } catch {}
    }
    managedWindowId = created.id;
    const firstTabId = created.tabs && created.tabs[0] ? created.tabs[0].id : null;
    return { windowId: created.id, initialTabId: firstTabId };
  }

  function waitForTabComplete(tabId, timeoutMs = 20000) {
    return new Promise((resolveWait) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated?.removeListener(listener);
        resolveWait();
      };
      const listener = (updatedId, info) => {
        if (updatedId === tabId && info.status === 'complete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      chrome.tabs.onUpdated?.addListener(listener);
      chrome.tabs.get(tabId).then((t) => {
        if (t?.status === 'complete' && (t.url || '').startsWith('https://gemini.google.com/')) {
          finish();
        }
      }).catch(finish);
    });
  }

  async function waitForBlankTabReady(tabId, { timeoutMs = 4500, pollIntervalMs = 220 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastDom = null;
    while (Date.now() < deadline) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab) return { clean: false, dom: null };
        if (tab.status === 'complete' && isBlankNewChatUrl(tab.url)) {
          lastDom = await sendTabMessageWithRetry(tabId, { type: 'GWA_DOM_STATUS' }, { maxWaitMs: 1200, retryIntervalMs: 120 });
          if (lastDom?.ok && Number(lastDom.userTurns || 0) === 0 && Number(lastDom.responseCount || 0) === 0 && !lastDom.stopVisible) {
            return { clean: true, dom: lastDom };
          }
        }
      } catch {}
      await sleep(pollIntervalMs);
    }
    return { clean: false, dom: lastDom };
  }

  async function ensureSessionTab({ sessionId, conversationUrl, newChat = false, rebind = false, blankTimeoutMs = 4500 }) {
    if (!sessionId) throw new Error('sessionId is required.');
    const appHomeUrl = 'https://gemini.google.com/app';
    const desiredUrl = (!newChat && conversationUrl) ? conversationUrl : appHomeUrl;

    const existing = sessionTabs.get(sessionId);
    if (existing && Number.isInteger(existing.tabId)) {
      try {
        const liveTab = await chrome.tabs.get(existing.tabId);
        if (liveTab?.id) {
          if (newChat) {
            await navigateTabQuietly(liveTab, appHomeUrl);
            await waitForTabComplete(liveTab.id);
            const verified = await waitForBlankTabReady(liveTab.id, { timeoutMs: blankTimeoutMs });
            if (verified.clean) {
              existing.conversationUrl = appHomeUrl;
              existing.updatedAt = Date.now();
              await persistPoolToSessionStorage();
              return existing;
            }
            // SPA kept stale conversation DOM mounted on /app: isolate into a brand-new tab!
            const staleTabId = liveTab.id;
            const { windowId } = await ensureManagedWindow(appHomeUrl);
            const freshActive = !(await isWindowMinimized(windowId));
            const freshTab = await chrome.tabs.create({ windowId, url: appHomeUrl, active: freshActive });
            await waitForTabComplete(freshTab.id);
            managedTabIds.add(freshTab.id);
            tabSessions.set(freshTab.id, sessionId);
            existing.tabId = freshTab.id;
            existing.conversationUrl = appHomeUrl;
            existing.updatedAt = Date.now();
            tabSessions.delete(staleTabId);
            await safeCloseTab(staleTabId);
            sessionTabs.set(sessionId, existing);
            await persistPoolToSessionStorage();
            return existing;
          }

          const expectedId = boundConversationId(existing);
          const liveId = parseConversationId(liveTab.url);
          if (!rebind && expectedId && liveId && liveId !== expectedId && !existing.allowUrlMigration) {
            const drift = noteTabConversationDrift(liveTab.id, existing, liveTab.url, liveTab.title);
            const err = new Error(
              `Managed tab ${liveTab.id} left conversation ${expectedId} for ${liveId}; refusing to reuse it.`,
            );
            err.code = 'ERR_TAB_CONVERSATION_DRIFT';
            err.drift = drift;
            throw err;
          }

          if (conversationUrl && parseConversationId(liveTab.url) !== parseConversationId(conversationUrl)) {
            // Pre-commit explicit rebind before navigation so tabs.onUpdated does not emit false drift
            existing.conversationUrl = conversationUrl;
            await navigateTabQuietly(liveTab, conversationUrl);
            await waitForTabComplete(liveTab.id);
          } else if (rebind && conversationUrl) {
            existing.conversationUrl = conversationUrl;
          } else if (!newChat && !conversationUrl && parseConversationId(liveTab.url)) {
            await navigateTabQuietly(liveTab, appHomeUrl);
            await waitForTabComplete(liveTab.id);
            existing.conversationUrl = appHomeUrl;
          }
          existing.updatedAt = Date.now();
          await persistPoolToSessionStorage();
          return existing;
        }
      } catch (err) {
        // A drifted tab is a hard failure: forget it would silently open a fresh tab and hide the
        // fact that the session's conversation is no longer under our control.
        if (err?.code === 'ERR_TAB_CONVERSATION_DRIFT') throw err;
        managedTabIds.delete(existing.tabId);
        tabSessions.delete(existing.tabId);
        sessionTabs.delete(sessionId);
      }
    }

    const { windowId, initialTabId } = await ensureManagedWindow(desiredUrl);
    let tabId = initialTabId;
    if (tabId && !managedTabIds.has(tabId)) {
      const initialTab = await chrome.tabs.get(tabId);
      if ((initialTab.url || '') !== desiredUrl) {
        await navigateTabQuietly(initialTab, desiredUrl);
      }
    } else {
      const createActive = !(await isWindowMinimized(windowId));
      const createdTab = await chrome.tabs.create({
        windowId,
        url: desiredUrl,
        active: createActive,
      });
      tabId = createdTab.id;
    }

    managedTabIds.add(tabId);
    tabSessions.set(tabId, sessionId);
    const record = {
      sessionId,
      tabId,
      conversationUrl: desiredUrl,
      activeTurnId: null,
      generating: false,
      allowUrlMigration: false,
      updatedAt: Date.now(),
    };
    sessionTabs.set(sessionId, record);
    await persistPoolToSessionStorage();
    await waitForTabComplete(tabId);
    return record;
  }

  /* ------------------------------------------- Official Quota Scraping */

  async function readOfficialQuota(options = {}) {
    // Fast path: if an idle managed tab already has usage visible inline, read without opening a temp tab
    for (const entry of sessionTabs.values()) {
      if (!entry.generating && Number.isInteger(entry.tabId)) {
        try {
          const quick = await sendTabMessageWithRetry(entry.tabId, { type: 'GWA_SCRAPE_USAGE' }, { maxWaitMs: 1200 });
          if (quick?.ok && quick.found) return quick;
        } catch {}
      }
    }

    const { windowId } = await ensureManagedWindow('https://gemini.google.com/app');
    let previousActiveTabId = null;
    try {
      const candidates = (await chrome.tabs.query?.({ windowId, active: true })) || [];
      previousActiveTabId =
        candidates.find((t) => (!windowId || !t?.windowId || t.windowId === windowId) && t?.active)?.id ?? null;
    } catch {}

    const anyGenerating = Array.from(sessionTabs.values()).some((entry) => entry.generating);
    const quotaTab = await chrome.tabs.create({
      windowId,
      url: 'https://gemini.google.com/usage',
      active: false,
    });
    managedTabIds.add(quotaTab.id);
    let activatedQuotaTab = false;
    try {
      if (!anyGenerating) {
        activatedQuotaTab = await activateTabQuietly(quotaTab.id);
      }
      await waitForTabComplete(quotaTab.id, 15000);
      const res = await sendTabMessageWithRetry(quotaTab.id, {
        type: 'GWA_OPEN_AND_SCRAPE_USAGE',
        options,
      }, { maxWaitMs: 15000 });
      return res;
    } finally {
      if (activatedQuotaTab && Number.isInteger(previousActiveTabId) && previousActiveTabId !== quotaTab.id) {
        await activateTabQuietly(previousActiveTabId);
      }
      await safeCloseTab(quotaTab.id);
    }
  }

  /* ------------------------------------------------ RPC Command Router */

  async function handleRpcCommand(rpcId, command, payload) {
    const replyOk = (result) => wsSend({ type: 'RPC_RESULT', id: rpcId, ok: true, result });
    const replyErr = (code, error) => wsSend({ type: 'RPC_RESULT', id: rpcId, ok: false, code, error: String(error) });

    try {
      await ensurePoolHydrated();
      if (command === 'ENSURE_TAB') {
        const rec = await ensureSessionTab(payload);
        const dom = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_BIND_SESSION',
          sessionId: rec.sessionId,
        });
        replyOk({ tabId: rec.tabId, conversationUrl: dom?.url || rec.conversationUrl, dom });
        return;
      }

      if (command === 'SEND_TURN') {
        const { turnId, sessionId } = payload;
        if (!turnId || !sessionId) {
          replyErr('ERR_INVALID_PAYLOAD', 'SEND_TURN requires turnId and sessionId.');
          return;
        }

        const rec = await ensureSessionTab({
          sessionId,
          conversationUrl: payload.conversationUrl || null,
          newChat: Boolean(payload.newChat),
        });

        await acquireSendMutex(turnId);
        try {
          const current = sessionTabs.get(sessionId) || rec;
          current.allowUrlMigration = Boolean(payload.newChat || !parseConversationId(payload.conversationUrl || current.conversationUrl || ''));
          current.activeTurnId = turnId;
          current.generating = true;
          current.updatedAt = Date.now();
          ensureRotationLoop();
          await persistPoolToSessionStorage();

          await activateTabQuietly(current.tabId);

          const ack = await sendTabMessageWithRetry(current.tabId, {
            type: 'GWA_RUN_TURN',
            payload: {
              ...payload,
              sessionId,
              turnId,
            },
          });
          replyOk({ accepted: true, tabId: current.tabId, ...ack });
        } catch (err) {
          releaseSendMutex(turnId);
          const current = sessionTabs.get(sessionId);
          if (current && current.activeTurnId === turnId) {
            current.generating = false;
            current.activeTurnId = null;
            current.allowUrlMigration = false;
          }
          throw err;
        }
        return;
      }

      if (command === 'FOCUS_TAB') {
        const rec = sessionTabs.get(payload.sessionId);
        if (!rec || !Number.isInteger(rec.tabId)) {
          replyOk({ focused: false, reason: 'no_bound_tab' });
          return;
        }
        try {
          const tab = await chrome.tabs.get(rec.tabId);
          if (tab?.id) {
            await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
            if (Number.isInteger(tab.windowId) && typeof chrome.windows?.update === 'function') {
              await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            }
            replyOk({ focused: true, tabId: tab.id, windowId: tab.windowId ?? null });
            return;
          }
        } catch {}
        replyOk({ focused: false, reason: 'tab_unavailable' });
        return;
      }

      if (command === 'APPROVE_CARD' || command === 'REJECT_CARD') {
        const rec = sessionTabs.get(payload.sessionId);
        if (!rec || !payload.turnId || rec.activeTurnId !== payload.turnId || !payload.fingerprint) {
          replyOk({ clicked: false, reason: 'turn_or_card_changed' });
          return;
        }
        const allow = command === 'APPROVE_CARD' && payload.allow !== false;
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: allow ? 'GWA_APPROVE_CARD' : 'GWA_REJECT_CARD',
          allow,
          turnId: payload.turnId || null,
          fingerprint: payload.fingerprint || '',
        }, { maxWaitMs: 4000 }).catch((err) => ({ clicked: false, reason: String(err?.message || err) }));
        replyOk(res);
        return;
      }

      if (command === 'CANCEL_TURN') {
        const rec = sessionTabs.get(payload.sessionId);
        if (!rec) {
          replyOk({ cancelled: false, reason: 'no_bound_tab' });
          return;
        }
        const effectiveTurnId = payload.turnId || rec.activeTurnId || null;
        rec.generating = false;
        rec.activeTurnId = null;
        rec.allowUrlMigration = false;
        releaseSendMutex(effectiveTurnId);
        await persistPoolToSessionStorage();
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_STOP_TURN',
          turnId: effectiveTurnId,
        }, { maxWaitMs: 4000 }).catch(() => ({ clickedStop: false }));
        replyOk({ cancelled: true, tabId: rec.tabId, ...res });
        return;
      }

      if (command === 'LIST_MODELS') {
        const sessionId = payload.sessionId || '__probe__';
        const rec = await ensureSessionTab({
          sessionId,
          conversationUrl: payload.conversationUrl || null,
          newChat: false,
        });
        await activateTabQuietly(rec.tabId);
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_LIST_MODELS',
          mode: payload.mode || 'task',
          options: { ...(payload.options || {}), mode: payload.mode || 'task' },
        });
        replyOk(res);
        return;
      }

      if (command === 'SWITCH_THINKING') {
        const sessionId = payload.sessionId || '__probe__';
        const rec = await ensureSessionTab({
          sessionId,
          conversationUrl: payload.conversationUrl || null,
          newChat: false,
        });
        await activateTabQuietly(rec.tabId);
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_SWITCH_THINKING',
          target: payload.target || '',
        });
        replyOk(res);
        return;
      }

      if (command === 'READ_QUOTA') {
        const res = await readOfficialQuota(payload.options || {});
        replyOk(res);
        return;
      }

      if (command === 'SYNC_CONVERSATION') {
        const rec = await ensureSessionTab({
          sessionId: payload.sessionId,
          conversationUrl: payload.conversationUrl || null,
          newChat: false,
        });
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_SYNC_TURNS',
          afterMarker: payload.afterMarker || null,
          cleanPulledHistory: Boolean(payload.cleanPulledHistory),
        });
        replyOk(res);
        return;
      }

      if (command === 'LIST_RECENT_CONVERSATIONS') {
        const limit = Math.max(1, Math.min(Number(payload.limit) || 20, 50));
        const merged = [];
        const seen = new Set();
        let probeTabId = null;

        const allTabs = (await chrome.tabs.query({})) || [];
        const sortedTabs = [...allTabs].sort((a, b) => Number(Boolean(b?.active)) - Number(Boolean(a?.active)));
        for (const tab of sortedTabs) {
          const url = tab?.url || '';
          if (!url.includes('gemini.google.com/')) continue;
          if (!probeTabId && Number.isInteger(tab?.id)) {
            const ownerSid = tabSessions.get(tab.id);
            const ownerRec = ownerSid ? sessionTabs.get(ownerSid) : null;
            if (!ownerRec?.generating) probeTabId = tab.id;
          }
          const convId = parseConversationId(url);
          if (!convId || seen.has(convId)) continue;
          seen.add(convId);
          const ownerSid = tabSessions.get(tab.id) || null;
          const ownerRec = ownerSid ? sessionTabs.get(ownerSid) : null;
          merged.push({
            conversationId: convId,
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', convId].join('/'),
            title: tab.title || convId,
            source: 'open_tab',
            tabId: tab.id,
            active: Boolean(tab.active),
            boundSessionId: ownerSid,
            generating: Boolean(ownerRec?.generating),
          });
        }

        if (!probeTabId) {
          const probeRec = await ensureSessionTab({
            sessionId: '__probe__',
            conversationUrl: null,
            newChat: false,
          });
          probeTabId = probeRec.tabId;
        }

        if (Number.isInteger(probeTabId)) {
          const sidebar = await sendTabMessageWithRetry(probeTabId, {
            type: 'GWA_LIST_RECENT_CONVERSATIONS',
            limit,
          }, { maxWaitMs: 4000 }).catch(() => null);
          for (const item of sidebar?.conversations || []) {
            if (!item?.conversationId || seen.has(item.conversationId)) continue;
            seen.add(item.conversationId);
            merged.push({
              conversationId: item.conversationId,
              conversationUrl: item.conversationUrl,
              title: item.title || item.conversationId,
              source: 'sidebar',
              tabId: null,
              active: false,
              boundSessionId: null,
              generating: false,
            });
            if (merged.length >= limit) break;
          }
        }

        replyOk({ ok: true, conversations: merged.slice(0, limit) });
        return;
      }

      if (command === 'PULL_CONVERSATION') {
        const { sessionId } = payload;
        if (!sessionId) {
          replyErr('ERR_INVALID_PAYLOAD', 'PULL_CONVERSATION requires sessionId.');
          return;
        }
        let targetUrl = payload.conversationUrl || null;
        if (!targetUrl && payload.useActiveTab) {
          const allTabs = (await chrome.tabs.query({})) || [];
          const candidates = allTabs.filter((t) => parseConversationId(t?.url || ''));
          const picked = candidates.find((t) => t.active) || candidates[0] || null;
          if (!picked) {
            replyErr('ERR_PULL_NO_ACTIVE_CONVERSATION', 'No open Gemini Web conversation tab found.');
            return;
          }
          const cid = parseConversationId(picked.url);
          targetUrl = ['https:', '', 'gemini.google.com', 'app', cid].join('/');
        }
        const targetId = parseConversationId(targetUrl || '');
        if (!targetId) {
          replyErr('ERR_INVALID_CONVERSATION_URL', 'PULL_CONVERSATION requires a valid Gemini Web conversation URL.');
          return;
        }
        const canonicalUrl = ['https:', '', 'gemini.google.com', 'app', targetId].join('/');
        for (const [otherSid, otherRec] of sessionTabs.entries()) {
          if (otherSid !== sessionId && boundConversationId(otherRec) === targetId && otherRec.generating) {
            replyErr('ERR_CONVERSATION_BUSY', `Conversation ${targetId} is currently generating in another active session.`);
            return;
          }
        }
        const rec = await ensureSessionTab({
          sessionId,
          conversationUrl: canonicalUrl,
          newChat: false,
          rebind: true,
        });
        const res = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_SYNC_TURNS',
          afterMarker: null,
          cleanPulledHistory: true,
        });
        replyOk({
          ok: true,
          tabId: rec.tabId,
          conversationUrl: canonicalUrl,
          windowTitle: res?.windowTitle || null,
          turns: Array.isArray(res?.turns) ? res.turns : [],
        });
        return;
      }

      if (command === 'QUERY_TURN_STATE') {
        const rec = payload.sessionId ? sessionTabs.get(payload.sessionId) : null;
        if (!rec || !Number.isInteger(rec.tabId)) {
          replyOk({ ok: true, status: 'unknown', reason: 'no_bound_tab' });
          return;
        }
        const state = await sendTabMessageWithRetry(rec.tabId, {
          type: 'GWA_TURN_STATE',
          turnId: payload.turnId || null,
        }, { maxWaitMs: 3500 }).catch((err) => ({
          ok: false,
          status: 'unknown',
          reason: String(err?.message || err),
        }));
        if ((state?.status === 'completed' || state?.status === 'error') && (!payload.turnId || rec.activeTurnId === payload.turnId)) {
          rec.generating = false;
          rec.activeTurnId = null;
          if (isExpectedConversationMigration(rec, state.conversationUrl)) {
            rec.conversationUrl = state.conversationUrl;
          }
          rec.updatedAt = Date.now();
          await persistPoolToSessionStorage();
        }
        replyOk({ tabId: rec.tabId, ...state });
        return;
      }

      if (command === 'CLOSE_TAB') {
        const rec = sessionTabs.get(payload.sessionId);
        if (rec) {
          const closed = await safeCloseTab(rec.tabId);
          replyOk({ closed, tabId: rec.tabId });
        } else {
          replyOk({ closed: false });
        }
        return;
      }

      replyErr('ERR_UNKNOWN_COMMAND', `Unsupported extension RPC command: ${command}`);
    } catch (error) {
      replyErr('ERR_EXTENSION_EXEC', error?.message || String(error));
    }
  }

  /* ----------------------------- Content Script & Tab Lifecycle Events */

  function installChromeListeners() {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;

      if (msg.type === 'GWA_POPUP_GET_STATUS') {
        if (msg.reconnect && (!ws || ws.readyState === WebSocket.CLOSED)) {
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          reconnectAttempt = 0;
          void connectWebSocket();
        }
        const entries = Array.from(sessionTabs.values());
        sendResponse({
          ok: true,
          wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
          wsConnecting: Boolean(wsConnecting),
          managedTabCount: entries.length,
          generatingCount: entries.filter((e) => e.generating).length,
          preferences: { ...bridgePreferences },
        });
        return false;
      }

      if (msg.type === 'GWA_POPUP_SET_PREFERENCES') {
        setBridgePreferences({ autoLaunchBrowser: Boolean(msg.autoLaunchBrowser) })
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;
      }

      const tabId = sender.tab?.id;

      if (msg.type === 'GWA_EVENT' && msg.event) {
        const dispatchGwaEvent = () => {
          const boundSessionId = (tabId && tabSessions.get(tabId)) || msg.sessionId || null;
          const evt = {
            ...msg.event,
            sessionId: msg.event.sessionId || boundSessionId,
            tabId: tabId || null,
          };

          if (evt.type === 'TURN_STAGE' && evt.stage === 'submitted') {
            releaseSendMutex(evt.turnId);
          }

          if (evt.type === 'TURN_DONE' || evt.type === 'TURN_ERROR') {
            releaseSendMutex(evt.turnId);
            const rec = evt.sessionId ? sessionTabs.get(evt.sessionId) : null;
            if (rec && (!evt.turnId || !rec.activeTurnId || rec.activeTurnId === evt.turnId)) {
              rec.generating = false;
              rec.activeTurnId = null;
              if (isExpectedConversationMigration(rec, evt.conversationUrl)) {
                rec.conversationUrl = evt.conversationUrl;
              }
              rec.allowUrlMigration = false;
              rec.updatedAt = Date.now();
              void persistPoolToSessionStorage();
            }
          }

          wsSend(evt);
        };
        if (hydrationComplete) {
          dispatchGwaEvent();
        } else {
          void ensurePoolHydrated().then(dispatchGwaEvent);
        }
        sendResponse({ ok: true });
        return false;
      }

      return false;
    });

    const handleTabUpdated = (tabId, changeInfo, tab) => {
      if (!managedTabIds.has(tabId)) return;
      const sessionId = tabSessions.get(tabId);
      if (!sessionId) return;
      const candidateUrl = changeInfo.url || tab?.url || '';
      const convId = parseConversationId(candidateUrl);
      if (!convId) return;

      const cleanUrl = `https://gemini.google.com/app/${convId}`;
      const rec = sessionTabs.get(sessionId);
      if (!rec || rec.conversationUrl === cleanUrl) return;

      // Only the expected first-turn /app -> /app/<id> migration rebinds, and only while its turn
      // owns that migration. Any other navigation keeps the binding and is reported as drift, so
      // the turn fails instead of answering inside someone else's conversation.
      if (!rec.allowUrlMigration || !isExpectedConversationMigration(rec, cleanUrl)) {
        noteTabConversationDrift(tabId, rec, cleanUrl, tab?.title || null);
        return;
      }

      rec.conversationUrl = cleanUrl;
      rec.allowUrlMigration = false;
      rec.updatedAt = Date.now();
      void persistPoolToSessionStorage();
      wsSend({
        type: 'TAB_URL_MIGRATED',
        sessionId,
        turnId: rec.activeTurnId || null,
        tabId,
        conversationId: convId,
        conversationUrl: cleanUrl,
        title: tab?.title || null,
      });
    };

    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (hydrationComplete) {
        handleTabUpdated(tabId, changeInfo, tab);
      } else {
        void ensurePoolHydrated().then(() => handleTabUpdated(tabId, changeInfo, tab));
      }
    });

    const handleTabRemoved = (tabId) => {
      if (!managedTabIds.has(tabId)) return;
      managedTabIds.delete(tabId);
      const sessionId = tabSessions.get(tabId);
      tabSessions.delete(tabId);
      if (!sessionId) return;
      const rec = sessionTabs.get(sessionId);
      sessionTabs.delete(sessionId);
      void persistPoolToSessionStorage();

      if (rec?.activeTurnId) {
        releaseSendMutex(rec.activeTurnId);
        wsSend({
          type: 'TURN_ERROR',
          sessionId,
          turnId: rec.activeTurnId,
          code: 'ERR_TAB_CLOSED',
          detail: 'Managed Gemini Web tab was closed while generating.',
        });
      }
    };

    chrome.tabs.onRemoved.addListener((tabId) => {
      if (hydrationComplete) {
        handleTabRemoved(tabId);
      } else {
        void ensurePoolHydrated().then(() => handleTabRemoved(tabId));
      }
    });

    chrome.runtime.onConnect?.addListener((port) => {
      if (port?.name !== 'gwa-keepalive') return;
      keepalivePorts.add(port);
      port.onMessage?.addListener(() => {
        if (!ws || ws.readyState === WebSocket.CLOSED) {
          void connectWebSocket();
        }
      });
      port.onDisconnect?.addListener(() => {
        keepalivePorts.delete(port);
      });
    });

    chrome.runtime.onInstalled?.addListener(() => {
      void reinjectOpenGeminiTabs();
    });

    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== KEEPALIVE_ALARM) return;
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        void connectWebSocket();
      } else if (ws.readyState === WebSocket.OPEN) {
        wsSend({ type: 'PONG', ts: Date.now(), managedTabs: snapshotManagedTabs() });
      }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    installChromeListeners();
    ensurePoolHydrated().finally(() => {
      ensureRotationLoop();
      void reinjectOpenGeminiTabs();
      void connectWebSocket();
    });
  }

  root.GeminiWebAcpBackground = {
    sessionTabs,
    tabSessions,
    managedTabIds,
    keepalivePorts,
    ensurePoolHydrated,
    parseConversationId,
    isBlankNewChatUrl,
    computeReconnectDelayMs,
    getBridgePreferences: () => ({ ...bridgePreferences }),
    setBridgePreferences,
    applyRemotePreferences,
    safeCloseTab,
    sendTabMessageWithRetry,
    waitForBlankTabReady,
    ensureManagedWindow,
    ensureSessionTab,
    activateTabQuietly,
    isWindowMinimized,
    boundConversationId,
    isExpectedConversationMigration,
    readOfficialQuota,
    handleRpcCommand,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
