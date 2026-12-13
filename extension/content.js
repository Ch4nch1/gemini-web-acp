/*
 * gemini-web-acp —— Content Script DOM Engine
 * -----------------------------------------------------------------
 * Incorporates MIT DOM resilience patterns from Krittof/gemini-web-bridge-cli:
 *   1. 1400ms multi-selector Gemini 4 model & thinking-level picker (beforeButtons DOM diff,
 *      periodic-table "Full table" -> "List view" auto-switch, multi-segment labels)
 *   2. Unfocused background-tab composer injection (ClipboardEvent('paste') + execCommand + DOM fallback)
 *      with fast submit-acceptance check (ERR_SEND_FAILED) & error/quota/context banner detection
 *   3. Optional @CustomApp mention chip injection for native cloud MCP mode
 *   4. Full HTML-to-Markdown engine (<table>, <blockquote>, <hr>, language-* code fences,
 *      Google Search source-footnote / sources-carousel citations)
 *   5. Streaming incomplete code-fence & table-row holdback + Angular **bold** reflow delta alignment
 *   6. Live THOUGHT_DELTA streaming with collapsed model-thoughts auto-expansion
 *   7. Incremental manual-turn readback (`GWA_SYNC_TURNS`) & Settings -> Usage limits quota scraper
 */
(function (root) {
  'use strict';

  if (root.__GWA_CONTENT_BOOTED__) return;
  root.__GWA_CONTENT_BOOTED__ = true;

  const KEEPALIVE_PORT_NAME = 'gwa-keepalive';
  const MAX_RECENT_OUTCOMES = 16;
  let boundSessionId = null;
  let activeTurn = null;
  let lastQuotaBannerText = '';
  let keepalivePort = null;
  const recentTurnOutcomes = new Map();

  function ensureKeepalivePort() {
    if (keepalivePort || typeof chrome === 'undefined' || typeof chrome.runtime?.connect !== 'function') {
      return keepalivePort;
    }
    try {
      const port = chrome.runtime.connect({ name: KEEPALIVE_PORT_NAME });
      keepalivePort = port;
      port.onDisconnect?.addListener(() => {
        if (keepalivePort === port) keepalivePort = null;
      });
    } catch {
      keepalivePort = null;
    }
    return keepalivePort;
  }

  function pulseKeepalivePort() {
    const port = ensureKeepalivePort();
    if (!port) return;
    try {
      port.postMessage({
        type: 'GWA_KEEPALIVE_PING',
        sessionId: boundSessionId,
        activeTurnId: activeTurn?.turnId || null,
        ts: Date.now(),
      });
    } catch {
      keepalivePort = null;
    }
  }

  function recordTurnOutcome(turnId, outcome) {
    if (!turnId) return;
    recentTurnOutcomes.set(turnId, { ...outcome, ts: Date.now() });
    if (recentTurnOutcomes.size > MAX_RECENT_OUTCOMES) {
      const oldest = recentTurnOutcomes.keys().next().value;
      if (oldest) recentTurnOutcomes.delete(oldest);
    }
  }

  function getTurnState(queryTurnId = null) {
    if (activeTurn && !activeTurn.cancelled && (!queryTurnId || activeTurn.turnId === queryTurnId)) {
      return {
        ok: true,
        turnId: activeTurn.turnId,
        status: 'running',
        currentText: activeTurn.lastStreamed || activeTurn.lastRaw || '',
        conversationUrl: location.href,
        title: document.title || null,
        stopVisible: isStopButtonVisible(),
      };
    }
    if (queryTurnId && recentTurnOutcomes.has(queryTurnId)) {
      return {
        ok: true,
        turnId: queryTurnId,
        ...recentTurnOutcomes.get(queryTurnId),
      };
    }
    return {
      ok: true,
      turnId: queryTurnId,
      status: 'unknown',
      reason: activeTurn ? 'different_active_turn' : 'no_matching_turn',
      conversationUrl: location.href,
      stopVisible: isStopButtonVisible(),
    };
  }

  const keepaliveTimer = setInterval(() => {
    if (boundSessionId || activeTurn) pulseKeepalivePort();
  }, 20000);
  keepaliveTimer.unref?.();

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function normText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function isCssVisible(el) {
    if (!el || !el.isConnected) return false;
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.hidden || cur.getAttribute?.('aria-hidden') === 'true') return false;
      const st = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(cur) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) {
        return false;
      }
    }
    return true;
  }

  function emitEvent(event) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        const p = chrome.runtime.sendMessage({
          type: 'GWA_EVENT',
          sessionId: boundSessionId,
          event: { ...event, sessionId: event.sessionId || boundSessionId },
        });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {}
  }

  function dispatchRealClick(el) {
    if (!el) return;
    const r = typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 10, height: 10 };
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: typeof window !== 'undefined' ? window : undefined,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button: 0,
      buttons: 1,
    };
    try { el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', isPrimary: true })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', base)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerType: 'mouse', isPrimary: true, buttons: 0 })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 })); } catch {}
    try { el.click(); } catch {}
  }

  /* -------------------------------------- DOM Discovery & Error Detection */

  function findEditor() {
    const selectors = [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][aria-label*="prompt" i]',
      '[contenteditable="true"][aria-label*="Ask" i]',
      '[contenteditable="true"][aria-label*="Gemini" i]',
      '[contenteditable="true"][aria-label*="输入" i]',
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isCssVisible(el)) return el;
      }
    }
    return null;
  }

  function isStopButtonElement(el) {
    if (!el || !isCssVisible(el)) return false;
    const aria = normText(el.getAttribute('aria-label') || el.getAttribute('mattooltip') || '').toLowerCase();
    if (/(^|\b)(stop|cancel)(\s*(response|generating|task))?(\b|$)|停止(生成|回答|任务)?|取消任务/.test(aria)) {
      return true;
    }
    const stopIcons = el.querySelectorAll(
      '.stop-icon, mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop_circle"], mat-icon[data-mat-icon-name="stop_circle"]',
    );
    for (const ic of stopIcons) {
      if (isCssVisible(ic)) return true;
    }
    return false;
  }

  function isStopButtonVisible() {
    const list = document.querySelectorAll(
      'button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], button.stop, .stop-icon, button.send-button',
    );
    for (const el of list) {
      if (isStopButtonElement(el)) return true;
    }
    return false;
  }

  function findSendButton() {
    const selectors = [
      'button.send-button',
      'button[aria-label*="Send message" i]',
      'button[aria-label="Send" i]',
      'button[aria-label*="发送"]',
      'button[mattooltip*="Send" i]',
      'button[data-test-id="send-button"]',
      '.send-button-container button',
    ];
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (!isCssVisible(btn) || isStopButtonElement(btn)) continue;
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        return btn;
      }
    }
    return null;
  }

  function getVisibleConfirmationCards() {
    const cards = document.querySelectorAll('remy-confirmation-card-v2, gem-banner.remy-confirmation-card-v2');
    return Array.from(cards).filter((c) => {
      if (!isCssVisible(c)) return false;
      const btns = Array.from(c.querySelectorAll('button')).filter(
        (b) => isCssVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
      );
      return btns.length >= 2;
    });
  }

  function getResponseContainers() {
    const primary = Array.from(document.querySelectorAll('model-response'));
    if (primary.length) return primary;
    return Array.from(document.querySelectorAll('.response-container, message-content'));
  }

  function getUserQueryNodes() {
    return Array.from(document.querySelectorAll('user-query, .user-query-container, [data-test-id="user-query"]'));
  }

  function hasActiveToolOrThinkingSpinner(container) {
    if (getVisibleConfirmationCards().length > 0) return true;
    const rootEl = container || document;
    const spinners = rootEl.querySelectorAll(
      'mat-progress-bar, mat-progress-spinner, [role="progressbar"], .loading-indicator, .tool-loading, .shimmer, [aria-busy="true"]',
    );
    for (const sp of spinners) {
      if (!isCssVisible(sp)) continue;
      if (container && !container.contains(sp)) continue;
      return true;
    }
    return false;
  }

  function emitQuotaNoticeIfNew(text) {
    const cleaned = normText(text);
    if (!cleaned || cleaned === lastQuotaBannerText) return;
    lastQuotaBannerText = cleaned;
    const resetMatch = cleaned.match(/(?:until|after|at|重置时间|恢复时间)\s*([^.。\n]{2,40})/i);
    emitEvent({
      type: 'QUOTA_NOTICE',
      message: cleaned,
      resetAt: resetMatch ? normText(resetMatch[1]) : '',
    });
  }

  function detectComposerOrPageError(container) {
    const errorNodes = document.querySelectorAll(
      '.mat-mdc-snack-bar-label, [role="alert"], .error-message, .rate-limit-banner, .quota-banner, message-error',
    );
    for (const el of errorNodes) {
      if (!isCssVisible(el)) continue;
      const txt = normText(el.textContent);
      if (!txt || txt.length < 4) continue;
      const lower = txt.toLowerCase();
      if (/(context\s*length|conversation.*too\s*long|token\s*limit|对话过长|上下文已满|超出长度)/.test(lower)) {
        return { code: 'ERR_CONTEXT_LIMIT', detail: txt };
      }
      if (/(limit\s*reached|reached\s*your\s*limit|try\s*again\s*(at|after|later)|quota|usage\s*limit|达到上限|限额)/.test(lower)) {
        emitQuotaNoticeIfNew(txt);
        return { code: 'ERR_QUOTA_LIMIT', detail: txt };
      }
      if (/(something\s*went\s*wrong|unable\s*to\s*process|network\s*error|出错|无法处理)/.test(lower)) {
        return { code: 'ERR_UPSTREAM_PAGE', detail: txt };
      }
    }
    if (container) {
      const errInResp = container.querySelector('.error-container, [data-test-id="error-message"]');
      if (errInResp && isCssVisible(errInResp)) {
        const txt = normText(errInResp.textContent);
        if (txt) return { code: 'ERR_UPSTREAM_PAGE', detail: txt };
      }
    }
    return null;
  }

  /* -------------------------------------- Chat/Task Mode & Model/Thinking Menu */

  function findChatModeButtons() {
    const out = { chat: null, task: null };
    for (const el of document.querySelectorAll('button, a, label, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], [tabindex="0"], span')) {
      if (!isCssVisible(el)) continue;
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.('mat-icon, svg, .mat-icon').forEach((n) => n.remove());
      const txt = normText(clone.textContent).toLowerCase();
      if (!['chat', 'task', '对话', '聊天', '任务'].includes(txt)) continue;
      const target = el.closest('button, a, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], label') || el;
      if ((txt === 'chat' || txt === '对话' || txt === '聊天') && !out.chat) out.chat = target;
      if ((txt === 'task' || txt === '任务') && !out.task) out.task = target;
      if (out.chat && out.task) break;
    }
    return out;
  }

  function findModelPickerButton() {
    const selectors = [
      'bard-mode-switcher button',
      '[data-test-id="bard-mode-menu-button"]',
      'button[aria-label*="model" i]',
      'button[aria-label*="模式"]',
      'button[aria-label*="模型"]',
      'button.input-area-switch',
      'model-picker button',
      '.logo-pill-btn',
    ];
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (!isCssVisible(btn)) continue;
        const txt = normText(btn.textContent);
        if (txt.length <= 60) return btn;
      }
    }
    for (const btn of document.querySelectorAll('button')) {
      if (!isCssVisible(btn)) continue;
      const txt = normText(btn.textContent);
      if (/^(Fast|Thinking|Pro|Flash|2\.5\s*(Pro|Flash)|3\.\d+|4\s*(Hydrogen|Neon|Carbon)|Gemini\s*\d|快速|思考|专业)/i.test(txt) && txt.length <= 48) {
        return btn;
      }
    }
    return null;
  }

  function getActiveModelAndThinking() {
    const btn = findModelPickerButton();
    if (!btn) return { activeModel: '', thinkingLevel: '' };
    const clone = btn.cloneNode(true);
    clone.querySelectorAll?.('mat-icon, svg, .mat-icon').forEach((n) => n.remove());
    const raw = normText(clone.textContent);
    const levelRe = /(?:[\s·—–(-]+)?(Minimal|Low|Medium|High|Max|极简|低|中|高|最高)\)?$/i;
    const m = raw.match(levelRe);
    if (m && raw.length > m[0].length) {
      const modelPart = normText(raw.slice(0, raw.length - m[0].length));
      if (modelPart) {
        return { activeModel: modelPart, thinkingLevel: m[1] };
      }
    }
    return { activeModel: raw, thinkingLevel: '' };
  }

  function getActiveModelLabel() {
    return getActiveModelAndThinking().activeModel;
  }

  function getActiveThinkingLevel() {
    return getActiveModelAndThinking().thinkingLevel;
  }

  async function closeMenus() {
    document
      .querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop')
      .forEach((b) => { try { b.click(); } catch {} });
    const escOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    try { document.dispatchEvent(new KeyboardEvent('keydown', escOpts)); } catch {}
    try { document.body?.dispatchEvent(new KeyboardEvent('keydown', escOpts)); } catch {}
    try { if (typeof window !== 'undefined') window.dispatchEvent(new KeyboardEvent('keydown', escOpts)); } catch {}
    await sleep(140);
  }

  function extractMenuItemSegments(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll?.('mat-icon, svg, .mat-icon').forEach((n) => n.remove());
    const segments = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const seg = normText(node.nodeValue);
        if (seg && segments[segments.length - 1] !== seg) segments.push(seg);
        return;
      }
      if (node.childNodes) {
        for (let i = 0; i < node.childNodes.length; i += 1) walk(node.childNodes[i]);
      }
    };
    walk(clone);
    return segments;
  }

  function collectVisibleMenuItems(beforeButtons) {
    const items = [];
    const seen = new Set();
    const nodes = document.querySelectorAll(
      '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container button, .cdk-overlay-container .mat-mdc-menu-item, .cdk-overlay-container [tabindex="0"], [role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] button, [role="listbox"] [role="option"], [role="dialog"] button, .mat-mdc-menu-panel button, .mat-mdc-menu-panel [role="menuitem"], .mat-mdc-menu-panel [role="menuitemradio"], bard-mode-switcher-menu button, bard-mode-switcher-menu [role="menuitem"], bard-mode-switcher-menu [role="menuitemradio"], [data-test-id*="bard-mode-option"]',
    );
    const allCandidates = Array.from(nodes);
    if (beforeButtons) {
      document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="option"]').forEach((el) => {
        if (!beforeButtons.has(el)) allCandidates.push(el);
      });
    }

    for (const el of allCandidates) {
      if (!isCssVisible(el)) continue;
      if (allCandidates.some((other) => other !== el && el.contains(other) && isCssVisible(other))) {
        continue;
      }
      const icons = Array.from(el.querySelectorAll('mat-icon, .mat-icon')).map((i) => normText(i.textContent).toLowerCase());
      const locked = Boolean(
        el.disabled ||
        el.getAttribute('aria-disabled') === 'true' ||
        icons.some((t) => t === 'lock' || t === 'lock_outline' || t === 'locked'),
      );
      const selected = Boolean(
        el.getAttribute('aria-checked') === 'true' ||
        el.getAttribute('aria-selected') === 'true' ||
        icons.some((t) => t === 'check' || t === 'done' || t === 'check_circle'),
      );
      const segments = extractMenuItemSegments(el);
      const fullText = normText(segments.join(' '));
      if (!fullText || fullText.length > 220) continue;
      let label = segments.length >= 2 ? `${segments[0]} — ${segments[1]}` : (segments[0] || fullText);
      label = normText(label).slice(0, 80);
      const key = label.toLowerCase();
      if (!label || seen.has(key)) continue;
      seen.add(key);
      items.push({ el, label, description: fullText, locked, selected });
    }
    return items;
  }

  function filterModelMenuItems(items) {
    return items.filter((it) => {
      const l = it.label.trim();
      if (/^(full table|list view|close|dismiss|upgrade|unlock\b|learn more)/i.test(l)) return false;
      if (/^\d{1,3}\s*—\s*[A-Z][a-z]?$/i.test(l)) return false;
      return true;
    });
  }

  async function openModelItems({ pollTimeoutMs = 1400, pollStepMs = 110 } = {}) {
    const btn = findModelPickerButton();
    if (!btn) return [];
    await closeMenus();
    const before = new Set(document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="option"]'));
    dispatchRealClick(btn);

    const deadline = Date.now() + pollTimeoutMs;
    let retriedPlainClick = false;
    let rawItems = [];
    while (Date.now() < deadline) {
      await sleep(pollStepMs);
      rawItems = collectVisibleMenuItems(before);
      if (rawItems.length) break;
      const overlayItems = collectVisibleMenuItems(null);
      if (overlayItems.length) {
        rawItems = overlayItems;
        break;
      }
      if (!retriedPlainClick && Date.now() > deadline - Math.floor(pollTimeoutMs / 2)) {
        retriedPlainClick = true;
        try { btn.click(); } catch {}
      }
    }
    if (!rawItems.length) return [];

    const listView = rawItems.find((it) => /^list\s*view(?:\s|$|—)/i.test(it.label));
    if (listView) {
      dispatchRealClick(listView.el);
      await sleep(260);
      const afterList = collectVisibleMenuItems(before);
      if (afterList.length) rawItems = afterList;
    }

    return filterModelMenuItems(rawItems);
  }

  async function listModels(opts) {
    try {
      const items = await openModelItems(opts);
      const unlocked = items.filter((it) => !it.locked);
      return {
        ok: true,
        selected: getActiveModelLabel(),
        thinkingLevel: getActiveThinkingLevel(),
        models: unlocked.map((it) => ({
          label: it.label,
          description: it.description,
          selected: it.selected,
        })),
      };
    } finally {
      await closeMenus();
    }
  }

  function findDedicatedThinkingButton() {
    const selectors = [
      'button[aria-label*="thinking" i]',
      'button[aria-label*="思考深度"]',
      'button[aria-label*="思考等级"]',
      'button[aria-label*="思考级别"]',
    ];
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isCssVisible(btn)) return btn;
      }
    }
    return null;
  }

  async function switchThinkingLevel(targetLevel, opts = {}) {
    const target = normText(targetLevel);
    const dedicatedBtn = findDedicatedThinkingButton();
    const btn = dedicatedBtn || findModelPickerButton();
    if (!btn) {
      return { ok: false, switched: false, thinkingLevel: '', levels: [], error: 'Model picker button not found.' };
    }

    await closeMenus();
    const before = new Set(document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="option"]'));
    dispatchRealClick(btn);
    await sleep(opts.pollStepMs || 160);
    let items = collectVisibleMenuItems(before);
    if (!items.length) items = collectVisibleMenuItems(null);

    const tlTrigger = items.find((it) => /thinking\s*level|思考深度|思考等级|思考级别/i.test(`${it.label} ${it.description}`));
    if (tlTrigger) {
      const beforeSub = new Set(document.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="option"]'));
      dispatchRealClick(tlTrigger.el);
      await sleep(opts.pollStepMs || 220);
      const subItems = collectVisibleMenuItems(beforeSub);
      if (subItems.length) items = subItems;
    }

    const levelItems = items.filter((it) => {
      const text = `${it.label} ${it.description}`;
      return /\b(minimal|low|medium|high|max|auto)\b|(极简|低|中|高|最高|自动)/i.test(text) &&
        !/thinking\s*level|思考深度|思考等级|思考级别/i.test(it.label) &&
        !/everyday\s*help|deeper\s*analysis|code\s*&\s*complex/i.test(text);
    });
    const names = levelItems.map((it) => it.label);

    if (!levelItems.length) {
      await closeMenus();
      return {
        ok: !target,
        switched: false,
        activeModel: getActiveModelLabel(),
        thinkingLevel: getActiveThinkingLevel(),
        levels: [],
        error: 'Current Gemini Web model does not expose a separate Thinking Level menu.',
      };
    }

    if (!target) {
      await closeMenus();
      return {
        ok: true,
        switched: false,
        activeModel: getActiveModelLabel(),
        thinkingLevel: getActiveThinkingLevel(),
        levels: names,
      };
    }

    const tl = target.toLowerCase();
    const aliasMap = {
      low: ['low', '低'],
      medium: ['medium', 'med', '中'],
      high: ['high', '高'],
      max: ['max', '最高'],
      minimal: ['minimal', 'min', '极简'],
      auto: ['auto', '自动'],
    };
    const aliases = aliasMap[tl] || [tl];

    const best = levelItems.find((it) => aliases.some((a) => it.label.toLowerCase() === a))
      || levelItems.find((it) => aliases.some((a) => `${it.label} ${it.description}`.toLowerCase().includes(a)));

    if (!best) {
      await closeMenus();
      return {
        ok: false,
        switched: false,
        activeModel: getActiveModelLabel(),
        thinkingLevel: getActiveThinkingLevel(),
        levels: names,
        error: `No thinking level matching "${target}". Available: ${names.join(', ')}`,
      };
    }

    dispatchRealClick(best.el);
    await sleep(opts.pollStepMs || 260);
    await closeMenus();
    return {
      ok: true,
      switched: true,
      activeModel: getActiveModelLabel(),
      thinkingLevel: getActiveThinkingLevel() || best.label,
      levels: names,
    };
  }

  function splitModelAndThinkingSpec(spec, explicitThinking = '') {
    const raw = normText(spec);
    if (!raw || raw === 'default') {
      return { modelTarget: '', thinkingTarget: normText(explicitThinking) };
    }
    const atMatch = raw.match(/^(.+?)@(minimal|low|medium|high|max|auto|极简|低|中|高|最高|自动)$/i);
    if (atMatch) {
      return {
        modelTarget: normText(atMatch[1]),
        thinkingTarget: normText(explicitThinking || atMatch[2]),
      };
    }
    return { modelTarget: raw, thinkingTarget: normText(explicitThinking) };
  }

  async function switchModelIfNeeded(targetSpec, explicitThinking = '', opts = {}) {
    const { modelTarget, thinkingTarget } = splitModelAndThinkingSpec(targetSpec, explicitThinking);
    if (modelTarget && modelTarget !== 'default') {
      const current = getActiveModelLabel();
      if (!current || !current.toLowerCase().includes(modelTarget.toLowerCase())) {
        const items = await openModelItems(opts);
        const tl = modelTarget.toLowerCase();
        const match = items.find((it) => !it.locked && it.label.toLowerCase() === tl)
          || items.find((it) => !it.locked && it.label.toLowerCase().includes(tl))
          || items.find((it) => !it.locked && it.description.toLowerCase().includes(tl));
        if (match) {
          dispatchRealClick(match.el);
          await sleep(opts.pollStepMs || 320);
        }
        await closeMenus();
      }
    }
    if (thinkingTarget) {
      const currentLevel = getActiveThinkingLevel();
      if (!currentLevel || currentLevel.toLowerCase() !== thinkingTarget.toLowerCase()) {
        await switchThinkingLevel(thinkingTarget, opts);
      }
    }
  }

  /* -------------------------------------- Composer Injection & Chips */

  function clearEditor(editor) {
    editor.focus?.();
    try {
      const sel = window.getSelection?.();
      const range = document.createRange?.();
      if (sel && range) {
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand?.('delete', false, null);
    } catch {}
    if ((editor.innerText || editor.textContent || '').trim()) {
      editor.innerHTML = '<p><br></p>';
    }
    try {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    } catch {}
  }

  async function insertText(editor, text) {
    const str = String(text || '');
    if (!str) return;
    editor.focus?.();
    const readLen = () => (editor.innerText ?? editor.textContent ?? '').trim().length;
    const before = readLen();

    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', str);
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch {}

    // Gemini applies the paste asynchronously. Check for a while before falling back,
    // otherwise the fallback appends a second copy of the same prompt.
    const settleDeadline = Date.now() + 350;
    while (readLen() <= before && Date.now() < settleDeadline) {
      await sleep(25);
    }

    if (readLen() <= before) {
      try { document.execCommand?.('insertText', false, str); } catch {}
      if (readLen() <= before) {
        editor.innerHTML = '';
        for (const line of str.split('\n')) {
          const p = document.createElement('p');
          if (line) p.textContent = line;
          else p.innerHTML = '<br>';
          editor.appendChild(p);
        }
        try { editor.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      }
    }
  }

  async function injectChipIfRequested(editor, chipAppName) {
    if (!chipAppName) return;
    const shortQuery = chipAppName.split(/\s+/)[0];
    await insertText(editor, `@${shortQuery}`);
    const deadline = Date.now() + 700;
    while (Date.now() < deadline) {
      const opt = Array.from(document.querySelectorAll(
        '.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container button, extensions-mention-menu [role="option"], .mention-menu-item',
      )).find((el) => isCssVisible(el) && normText(el.textContent).toLowerCase().includes(chipAppName.toLowerCase()));
      if (opt) {
        dispatchRealClick(opt);
        await sleep(180);
        await insertText(editor, ' ');
        return;
      }
      await sleep(50);
    }
    clearEditor(editor);
    await insertText(editor, `@${chipAppName} `);
  }

  /* -------------------------------------- Full HTML -> Markdown & Citations */

  function isIgnoredNode(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'svg', 'mat-icon', 'button', 'remy-confirmation-card-v2', 'model-thoughts', 'thought-chip'].includes(tag)) {
      return true;
    }
    if (el.getAttribute('aria-hidden') === 'true') return true;
    const cls = String(el.className || '');
    return /(copy-button|feedback|action-bar|response-footer|tts-button|visually-hidden|cdk-visually-hidden|sr-only|thoughts-header|code-block-decoration)/i.test(cls);
  }

  function extractCodeBlockMarkdown(node) {
    let lang = '';
    const langEl = node.querySelector('.code-block-decoration span, .language-label, [data-test-id="code-language"]');
    if (langEl) {
      lang = normText(langEl.textContent).toLowerCase().replace(/[^a-z0-9_+:-]/g, '');
    }
    const codeEl = node.querySelector('pre code, code, pre');
    if (!lang && codeEl?.className) {
      const m = String(codeEl.className).match(/language-([a-z0-9_+:-]+)/i);
      if (m) lang = m[1].toLowerCase();
    }
    const raw = codeEl ? (codeEl.textContent || '') : (node.textContent || '');
    const body = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '');
    return `\n\`\`\`${lang}\n${body}\n\`\`\`\n`;
  }

  function extractTableMarkdown(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll('tr'));
    if (!rows.length) return '';
    const matrix = rows
      .map((tr) =>
        Array.from(tr.querySelectorAll('th, td')).map((cell) =>
          domToMarkdown(cell, 0).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim(),
        ),
      )
      .filter((r) => r.length > 0);
    if (!matrix.length) return '';
    const colCount = Math.max(...matrix.map((r) => r.length));
    const padRow = (r) => {
      const copy = [...r];
      while (copy.length < colCount) copy.push('');
      return `| ${copy.join(' | ')} |`;
    };
    const lines = [
      padRow(matrix[0]),
      `| ${Array(colCount).fill('---').join(' | ')} |`,
      ...matrix.slice(1).map(padRow),
    ];
    return `\n${lines.join('\n')}\n`;
  }

  function domToMarkdown(node, depth = 0) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1 || isIgnoredNode(node)) return '';
    const tag = node.tagName.toLowerCase();

    if (tag === 'code-block' || tag === 'pre') return extractCodeBlockMarkdown(node);
    if (tag === 'code') return `\`${(node.textContent || '').replace(/`/g, '\\`')}\``;
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n---\n';
    if (tag === 'table') return extractTableMarkdown(node);

    if (/^h[1-6]$/.test(tag)) {
      const inner = normText(childrenToMd(node, depth));
      return inner ? `\n${'#'.repeat(Number(tag[1]))} ${inner}\n\n` : '';
    }
    if (tag === 'strong' || tag === 'b') {
      const inner = childrenToMd(node, depth).trim();
      return inner ? `**${inner}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
      const inner = childrenToMd(node, depth).trim();
      return inner ? `*${inner}*` : '';
    }
    if (tag === 'blockquote') {
      const inner = childrenToMd(node, depth).trim();
      if (!inner) return '';
      return `\n${inner.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      const label = normText(childrenToMd(node, depth));
      return /^https?:\/\//i.test(href) ? `[${label || href}](${href})` : label;
    }
    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(node.children).filter((c) => c.tagName?.toLowerCase() === 'li');
      const pad = '  '.repeat(depth);
      return `\n${items.map((li, i) => `${pad}${tag === 'ol' ? `${i + 1}. ` : '- '}${childrenToMd(li, depth + 1).trim()}`).join('\n')}\n`;
    }
    if (tag === 'p') {
      const inner = childrenToMd(node, depth).trim();
      return inner ? `${inner}\n\n` : '';
    }
    return childrenToMd(node, depth);
  }

  function childrenToMd(el, depth) {
    let out = '';
    for (const child of el.childNodes) out += domToMarkdown(child, depth);
    return out;
  }

  function isInsideThoughtNode(el) {
    if (!el || !el.closest) return false;
    return Boolean(
      el.closest(
        'model-thoughts, thought-chip, [data-test-id*="thought"], [class*="model-thoughts"], [class*="thoughts-content"], [class*="thought-body"], remy-confirmation-card-v2',
      ),
    );
  }

  function autoExpandThoughtsIfCollapsed(container, expandedSet) {
    if (!container) return;
    const toggleBtns = container.querySelectorAll(
      'model-thoughts button[aria-expanded="false"], thought-chip button[aria-expanded="false"], button.thoughts-header-button[aria-expanded="false"], [data-test-id*="thought"] button[aria-expanded="false"], [class*="thought"] button[aria-expanded="false"], [class*="trajectory"] button[aria-expanded="false"], [class*="reasoning"] button[aria-expanded="false"]',
    );
    for (const btn of toggleBtns) {
      if (expandedSet.has(btn) || !isCssVisible(btn)) continue;
      expandedSet.add(btn);
      dispatchRealClick(btn);
    }
  }

  function extractThinkingText(container) {
    if (!container) return '';
    const parts = [];
    const seen = new Set();
    const ignoreLabelRe = /^(show\s*thinking|hide\s*thinking|thinking|thinking\s*it\s*through\.{0,3}|thought\s*for\s*\d+.*|显示思考过程|隐藏思考过程|思考过程|已思考.*|gemini\s*said)$/i;

    const pushLine = (raw) => {
      const txt = normText(raw);
      if (!txt || txt.length < 3 || txt.length > 360 || ignoreLabelRe.test(txt)) return;
      if (seen.has(txt)) return;
      seen.add(txt);
      parts.push(txt);
    };

    const bodyNodes = container.querySelectorAll(
      'model-thoughts .thoughts-content, model-thoughts .markdown, model-thoughts .thought-body, model-thoughts p, [data-test-id="thoughts-content"], [class*="trajectory"] p, [class*="reasoning"] p, [class*="step-detail"]',
    );
    for (const el of bodyNodes) {
      if (el.closest?.('button') || el.closest?.('message-content')) continue;
      pushLine(el.textContent);
    }

    const firstMsg = container.querySelector('message-content, .model-response-text');
    if (firstMsg && typeof firstMsg.compareDocumentPosition === 'function') {
      const preNodes = container.querySelectorAll('li, p, span, div');
      for (const el of preNodes) {
        if (!isCssVisible(el)) continue;
        if (el === firstMsg || firstMsg.contains(el) || el.contains(firstMsg)) continue;
        if ((el.compareDocumentPosition(firstMsg) & 4) === 0) continue; // Node.DOCUMENT_POSITION_FOLLOWING === 4
        if (el.closest?.('remy-confirmation-card-v2, .response-footer, source-footnote, sources-carousel, .action-bar, .feedback, button')) continue;
        if (el.querySelector?.('div, p, li, ul, ol, section, article, button')) continue;
        const clone = el.cloneNode(true);
        clone.querySelectorAll?.('mat-icon, svg').forEach((n) => n.remove());
        pushLine(clone.textContent);
      }
    }

    return parts.join('\n').trim();
  }

  function extractResponseMarkdown(container) {
    if (!container) return '';
    const roots = Array.from(container.querySelectorAll('message-content, .model-response-text'))
      .filter((el) => isCssVisible(el) && !isInsideThoughtNode(el));
    const topRoots = roots.filter((el) => !roots.some((other) => other !== el && other.contains(el)));
    if (!topRoots.length) return '';

    let md = topRoots
      .map((r) => domToMarkdown(r, 0).trim())
      .filter(Boolean)
      .join('\n\n');

    // Append deduplicated Google Search footnote / carousel citation links
    const linksInMd = new Set();
    const linkRe = /https?:\/\/[^\s)]+/g;
    let m;
    while ((m = linkRe.exec(md)) !== null) linksInMd.add(m[0]);

    const extraSources = [];
    const sourceLinks = container.querySelectorAll(
      'source-footnote a[href^="http"], sources-carousel a[href^="http"], .citation-chip a[href^="http"], [data-test-id*="source"] a[href^="http"]',
    );
    for (const a of sourceLinks) {
      const href = a.getAttribute('href');
      if (!href || linksInMd.has(href)) continue;
      linksInMd.add(href);
      const title = normText(a.textContent) || href;
      extraSources.push(`- [${title}](${href})`);
    }
    if (extraSources.length) {
      md = `${md.trimEnd()}\n\n**Sources:**\n${extraSources.join('\n')}`;
    }

    return md.replace(/\n{3,}/g, '\n\n').trim();
  }

  function holdBackStreamingMarkdown(rawMd, isStreaming) {
    let md = String(rawMd || '');
    if (!isStreaming || !md) return md;
    if (/\n```$/.test(md)) {
      return md.slice(0, -4);
    }
    if (/(?:^|\n)\|[^\n]*$/.test(md)) {
      const lines = md.split('\n');
      const lastLine = lines[lines.length - 1];
      if (/^\|(?:\s*:?-{2,}:?\s*\|)+$/.test(lastLine.trim())) {
        lines.pop();
        if (lines.length && /^\|[^\n]*\|?$/.test(lines[lines.length - 1].trim())) {
          lines.pop();
        }
      } else {
        lines.pop();
      }
      md = lines.join('\n').replace(/\n+$/, '');
    }
    return md;
  }

  function computeMarkdownDelta(prevText, nextText) {
    if (!nextText || nextText === prevText) return '';
    if (!prevText) return nextText;
    if (nextText.startsWith(prevText)) return nextText.slice(prevText.length);

    // Reconcile Angular streaming **bold** reflow near the previous plain-text offset
    // so retroactively bolded phrases never duplicate text or skip intermediate paragraphs.
    const plainLast = prevText.replace(/\*\*/g, '');
    const tail = plainLast.slice(-16);
    const plainMd = nextText.replace(/\*\*/g, '');
    const searchFrom = Math.max(0, plainLast.length - 48);
    const tailIdx = tail.length >= 2 ? plainMd.indexOf(tail, searchFrom) : -1;
    if (tailIdx !== -1) {
      const plainAfter = plainMd.slice(tailIdx + tail.length);
      let need = plainAfter.length;
      let cut = nextText.length;
      while (cut > 0 && need > 0) {
        cut -= 1;
        if (nextText[cut] !== '*') need -= 1;
      }
      return nextText.slice(cut);
    }

    let i = 0;
    const max = Math.min(prevText.length, nextText.length);
    while (i < max && prevText.charCodeAt(i) === nextText.charCodeAt(i)) i += 1;
    return nextText.slice(i);
  }

  /* -------------------------------------- Usage / Quota Scraping */

  function scrapeUsageFromText(rawText) {
    const cleaned = normText(rawText);
    if (!cleaned) {
      return {
        ok: true,
        found: false,
        five_hour: { status: 'unavailable' },
        weekly: { status: 'unavailable' },
      };
    }

    const extractSection = (labelRe, stopRe) => {
      const m = cleaned.match(labelRe);
      if (!m) return { pct: null, reset: '' };
      const startIdx = m.index + m[0].length;
      let slice = cleaned.slice(startIdx, startIdx + 150);
      if (stopRe) {
        const sm = slice.match(stopRe);
        if (sm) slice = slice.slice(0, sm.index);
      }
      const pctM = slice.match(/(\d{1,3})\s*%/);
      const resetM = slice.match(/((?:Resets?|重置)[^%\n]{1,50}?)(?=\s+\d{1,3}\s*%|\s+Get\s|\s+Upgrade|\s+Updated|$)/i);
      return {
        pct: pctM ? Math.min(100, Math.max(0, Number(pctM[1]))) : null,
        reset: resetM ? normText(resetM[1]) : '',
      };
    };

    const curSec = extractSection(/(?:Current\s+usage|5-hour(?:\s+window)?|当前用量|当前使用量)/i, /(?:Weekly\s+limit|每周限额|每周用量)/i);
    const wkSec = extractSection(/(?:Weekly\s+limit|每周限额|每周用量)/i, /(?:Get\s+\d+x|Upgrade|升级|AI\s+Ultra)/i);
    const found = curSec.pct !== null || wkSec.pct !== null;

    return {
      ok: true,
      found,
      five_hour: curSec.pct !== null
        ? {
            status: 'ready',
            used_percent: curSec.pct,
            remaining_percent: Math.max(0, 100 - curSec.pct),
            ...(curSec.reset ? { reset_hint: curSec.reset } : {}),
          }
        : { status: 'unavailable' },
      weekly: wkSec.pct !== null
        ? {
            status: 'ready',
            used_percent: wkSec.pct,
            remaining_percent: Math.max(0, 100 - wkSec.pct),
            ...(wkSec.reset ? { reset_hint: wkSec.reset } : {}),
          }
        : { status: 'unavailable' },
      fetchedAt: new Date().toISOString(),
    };
  }

  async function openSettingsAndScrapeUsage({ stepSleepMs = 600, maxPolls = 8 } = {}) {
    const inlineFirst = scrapeUsageFromText(document.body?.innerText || document.body?.textContent || '');
    if (inlineFirst.found) return inlineFirst;

    const clickByPatterns = (patterns) => {
      const nodes = document.querySelectorAll('button, a, [role="menuitem"], [role="button"], [role="listitem"], span, div');
      for (const el of nodes) {
        if (!isCssVisible(el)) continue;
        const txt = normText(el.textContent);
        const aria = normText(el.getAttribute?.('aria-label') || '');
        if ((txt.length + aria.length) > 120) continue;
        if (patterns.some((re) => re.test(txt) || re.test(aria))) {
          const target = el.closest?.('button, a, [role="menuitem"], [role="button"], [role="listitem"]') || el;
          dispatchRealClick(target);
          return true;
        }
      }
      return false;
    };

    const settingsHit = clickByPatterns([/Settings\s*&?\s*help/i, /^Settings$/i, /设置与帮助/, /^设置$/]);
    if (!settingsHit) {
      clickByPatterns([/Main\s+menu/i, /Expand\s+menu/i, /Toggle\s+navigation/i, /主菜单/, /展开菜单/]);
      await sleep(stepSleepMs);
      clickByPatterns([/Settings\s*&?\s*help/i, /^Settings$/i, /设置与帮助/, /^设置$/]);
    }
    await sleep(stepSleepMs);
    clickByPatterns([/Usage\s+limits/i, /用量限制/, /使用限额/, /使用限制/]);

    for (let i = 0; i < maxPolls; i += 1) {
      await sleep(Math.min(450, stepSleepMs));
      const parsed = scrapeUsageFromText(document.body?.innerText || document.body?.textContent || '');
      if (parsed.found) return parsed;
    }

    return scrapeUsageFromText(document.body?.innerText || document.body?.textContent || '');
  }

  /* -------------------------------------- Turn Execution */

  async function runTurn(payload) {
    const {
      turnId,
      sessionId,
      text,
      mode = 'task',
      model = 'default',
      thinkingLevel = '',
      chipAppName = '',
      settleMs = 950,
      ackTimeoutMs = 6000,
      sendWaitMs = 5000,
      timeoutMs = 540000,
    } = payload;

    boundSessionId = sessionId || boundSessionId;
    pulseKeepalivePort();
    if (activeTurn) activeTurn.cancel();

    const state = {
      turnId,
      lastRaw: '',
      lastStreamed: '',
      cancelled: false,
      cleanup: null,
      cancel() {
        this.cancelled = true;
        if (this.cleanup) {
          try { this.cleanup(); } catch {}
        }
      },
    };
    activeTurn = state;

    const emitTurnError = (code, detail) => {
      recordTurnOutcome(turnId, {
        status: 'error',
        code,
        detail,
        conversationUrl: location.href,
      });
      emitEvent({ type: 'TURN_ERROR', turnId, code, detail });
    };

    try {
      const editor = findEditor();
      if (!editor) {
        emitTurnError(
          'ERR_NO_EDITOR',
          'Gemini Web composer not found. Sign into https://gemini.google.com/app in the managed browser.',
        );
        return;
      }

      const beforeResps = getResponseContainers();
      const beforeRespCount = beforeResps.length;
      const lastBeforeResp = beforeRespCount ? beforeResps[beforeRespCount - 1] : null;
      const beforeUserCount = getUserQueryNodes().length;

      // Switch Chat/Task mode on fresh landing page (plan mode uses task mode UI on Gemini Web)
      if (beforeUserCount === 0 && (mode === 'task' || mode === 'plan' || mode === 'chat')) {
        const btns = findChatModeButtons();
        const modeEl = (mode === 'chat') ? btns.chat : btns.task;
        if (modeEl) {
          dispatchRealClick(modeEl);
          await sleep(220);
        }
      }

      if ((model && model !== 'default') || thinkingLevel) {
        await switchModelIfNeeded(model, thinkingLevel);
      }
      if (state.cancelled) return;

      clearEditor(editor);
      if (chipAppName) {
        await injectChipIfRequested(editor, chipAppName);
      }
      await insertText(editor, text);
      if (text && !(editor.innerText ?? editor.textContent ?? '').trim()) {
        emitTurnError('ERR_INPUT_FAILED', 'Could not enter the prompt into the Gemini Web composer.');
        return;
      }
      await sleep(60);
      if (state.cancelled) return;

      let sent = false;
      const sendDeadline = Date.now() + sendWaitMs;
      while (Date.now() < sendDeadline && !state.cancelled) {
        const sendBtn = findSendButton();
        if (sendBtn) {
          dispatchRealClick(sendBtn);
          sent = true;
          break;
        }
        await sleep(100);
      }
      if (!sent && !state.cancelled) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      }

      // Wait for submission acknowledgment & fail fast if Gemini rejected/ignored the submit
      const ackDeadline = Date.now() + ackTimeoutMs;
      while (
        Date.now() < ackDeadline &&
        !state.cancelled &&
        !isStopButtonVisible() &&
        getResponseContainers().length <= beforeRespCount &&
        getUserQueryNodes().length <= beforeUserCount
      ) {
        const earlyErr = detectComposerOrPageError(null);
        if (earlyErr) {
          emitTurnError(earlyErr.code, earlyErr.detail);
          return;
        }
        await sleep(150);
      }

      if (state.cancelled) return;
      if (
        !isStopButtonVisible() &&
        getResponseContainers().length <= beforeRespCount &&
        getUserQueryNodes().length <= beforeUserCount
      ) {
        const pageErr = detectComposerOrPageError(null);
        emitTurnError(
          pageErr?.code || 'ERR_SEND_FAILED',
          pageErr?.detail || 'Gemini Web did not accept the submitted prompt (Send button stayed disabled or ignored).',
        );
        return;
      }

      emitEvent({ type: 'TURN_STAGE', turnId, stage: 'submitted', url: location.href });

      const startedAt = Date.now();
      let targetResp = null;
      let lastStreamed = '';
      let lastRaw = '';
      let lastThought = '';
      let lastChangeAt = Date.now();
      let seenActivity = false;
      const expandedThoughtBtns = new WeakSet();

      const finalText = await new Promise((resolveTurn, rejectTurn) => {
        let finished = false;
        let timer = 0;
        let observer = null;

        const finish = (err, val) => {
          if (finished) return;
          finished = true;
          if (timer) clearInterval(timer);
          if (observer) observer.disconnect();
          if (err) rejectTurn(err);
          else resolveTurn(val);
        };

        state.cleanup = () => {
          finish(Object.assign(new Error('Turn cancelled'), { code: 'ERR_CANCELLED' }));
        };

        const checkProgress = () => {
          if (finished || state.cancelled) return;
          if (Date.now() - startedAt > timeoutMs) {
            finish(Object.assign(new Error('Turn timed out in browser'), { code: 'ERR_TURN_TIMEOUT' }));
            return;
          }

          const resps = getResponseContainers();
          if (!targetResp || !targetResp.isConnected) {
            if (resps.length > beforeRespCount) {
              targetResp = resps[resps.length - 1];
              seenActivity = true;
            } else if (resps.length && resps[resps.length - 1] !== lastBeforeResp) {
              targetResp = resps[resps.length - 1];
              seenActivity = true;
            }
          } else if (resps.length > 0 && resps[resps.length - 1] !== targetResp && resps[resps.length - 1] !== lastBeforeResp) {
            targetResp = resps[resps.length - 1];
            seenActivity = true;
          }

          const stopVis = isStopButtonVisible();
          const pendingCards = getVisibleConfirmationCards().length > 0;
          const spinning = hasActiveToolOrThinkingSpinner(targetResp);
          if (stopVis || pendingCards || spinning) seenActivity = true;

          const pageErr = detectComposerOrPageError(targetResp);
          if (pageErr && !stopVis && !pendingCards) {
            finish(Object.assign(new Error(pageErr.detail), { code: pageErr.code }));
            return;
          }

          if (targetResp && stopVis) {
            autoExpandThoughtsIfCollapsed(targetResp, expandedThoughtBtns);
          }

          if (targetResp) {
            const thought = extractThinkingText(targetResp);
            if (thought && thought !== lastThought) {
              let tDelta = '';
              if (thought.startsWith(lastThought)) {
                tDelta = thought.slice(lastThought.length);
              } else {
                let p = 0;
                const maxP = Math.min(lastThought.length, thought.length);
                while (p < maxP && lastThought.charCodeAt(p) === thought.charCodeAt(p)) p += 1;
                tDelta = thought.slice(p);
                if (lastThought && tDelta && !tDelta.startsWith('\n')) tDelta = `\n${tDelta}`;
              }
              lastThought = thought;
              lastChangeAt = Date.now();
              if (tDelta) {
                emitEvent({ type: 'THOUGHT_DELTA', turnId, delta: tDelta, fullThought: thought });
              }
            }

            const raw = extractResponseMarkdown(targetResp);
            if (raw && raw !== lastRaw) {
              lastRaw = raw;
              state.lastRaw = raw;
              lastChangeAt = Date.now();
            }
            const safeMd = holdBackStreamingMarkdown(raw, stopVis);
            if (safeMd && safeMd !== lastStreamed) {
              const delta = computeMarkdownDelta(lastStreamed, safeMd);
              lastStreamed = safeMd;
              state.lastStreamed = safeMd;
              lastChangeAt = Date.now();
              if (delta) {
                emitEvent({ type: 'STREAM_DELTA', turnId, delta, fullText: safeMd });
              }
            }
          }

          const idleMs = Date.now() - lastChangeAt;
          const elapsed = Date.now() - startedAt;
          if (!stopVis && !pendingCards && (seenActivity || elapsed > 4000) && lastRaw && idleMs >= settleMs) {
            finish(null, extractResponseMarkdown(targetResp) || lastRaw);
          } else if (
            !stopVis &&
            !spinning &&
            !pendingCards &&
            seenActivity &&
            !lastRaw &&
            elapsed > 45000 &&
            idleMs >= 15000
          ) {
            const fallbackTxt = targetResp ? normText(targetResp.innerText || targetResp.textContent || '') : '';
            if (fallbackTxt && !/^gemini\s*(?:说|said)\s*[:：]?$/i.test(fallbackTxt)) {
              finish(null, fallbackTxt);
            }
          }
        };

        if (typeof MutationObserver === 'function' && document.body) {
          observer = new MutationObserver(() => checkProgress());
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
        timer = setInterval(checkProgress, 60);
      });

      if (state.cancelled) return;
      if (finalText && finalText !== lastStreamed) {
        const tail = computeMarkdownDelta(lastStreamed, finalText);
        if (tail) emitEvent({ type: 'STREAM_DELTA', turnId, delta: tail, fullText: finalText });
      }

      const doneOutcome = {
        finalText,
        conversationUrl: location.href,
        title: document.title || null,
        activeModel: getActiveModelLabel(),
        thinkingLevel: getActiveThinkingLevel(),
      };
      recordTurnOutcome(turnId, { status: 'completed', ...doneOutcome });
      emitEvent({
        type: 'TURN_DONE',
        turnId,
        ...doneOutcome,
      });
    } catch (error) {
      if (!state.cancelled) {
        emitTurnError(error?.code || 'ERR_TURN_EXEC', String(error?.message || error));
      }
    } finally {
      if (activeTurn === state) activeTurn = null;
    }
  }

  function scrapeManualTurns(afterMarker) {
    const queries = getUserQueryNodes();
    const resps = getResponseContainers();
    const pairs = [];
    const count = Math.max(queries.length, resps.length);
    for (let i = 0; i < count; i += 1) {
      const p = queries[i] ? normText(queries[i].innerText || queries[i].textContent) : '';
      const r = resps[i] ? extractResponseMarkdown(resps[i]) : '';
      if (p) pairs.push({ prompt: p, reply: r });
    }
    if (!afterMarker) return pairs;
    let anchorIdx = -1;
    for (let i = pairs.length - 1; i >= 0; i -= 1) {
      if (pairs[i].prompt.includes(afterMarker)) {
        anchorIdx = i;
        break;
      }
    }
    if (anchorIdx < 0) return [];
    return pairs.slice(anchorIdx + 1).filter(
      (item) => !item.prompt.startsWith('[Local WebCodex Tool Results]') && !item.prompt.includes('[gwa:'),
    );
  }

  function getDomStatus() {
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      editorReady: Boolean(findEditor()),
      userTurns: getUserQueryNodes().length,
      responseCount: getResponseContainers().length,
      stopVisible: isStopButtonVisible(),
      activeModel: getActiveModelLabel(),
      thinkingLevel: getActiveThinkingLevel(),
    };
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;

      if (msg.type === 'GWA_BIND_SESSION' || msg.type === 'GWA_DOM_STATUS') {
        if (msg.sessionId) {
          boundSessionId = msg.sessionId;
          pulseKeepalivePort();
        }
        sendResponse(getDomStatus());
        return false;
      }

      if (msg.type === 'GWA_TURN_STATE') {
        sendResponse(getTurnState(msg.turnId || null));
        return false;
      }

      if (msg.type === 'GWA_RUN_TURN') {
        sendResponse({ ok: true });
        void runTurn(msg.payload || {});
        return false;
      }

      if (msg.type === 'GWA_STOP_TURN') {
        if (activeTurn) activeTurn.cancel();
        let clickedStop = false;
        for (const el of document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], button.send-button')) {
          if (isStopButtonElement(el)) {
            dispatchRealClick(el);
            clickedStop = true;
            break;
          }
        }
        sendResponse({ ok: true, clickedStop });
        return false;
      }

      if (msg.type === 'GWA_LIST_MODELS') {
        listModels(msg.options || {})
          .then(sendResponse)
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true;
      }

      if (msg.type === 'GWA_SWITCH_THINKING') {
        switchThinkingLevel(msg.target || '', msg.options || {})
          .then(sendResponse)
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true;
      }

      if (msg.type === 'GWA_SCRAPE_USAGE') {
        sendResponse(scrapeUsageFromText(document.body?.innerText || document.body?.textContent || ''));
        return false;
      }

      if (msg.type === 'GWA_OPEN_AND_SCRAPE_USAGE') {
        openSettingsAndScrapeUsage(msg.options || {})
          .then(sendResponse)
          .catch((e) => sendResponse({
            ok: false,
            error: String(e?.message || e),
            five_hour: { status: 'unavailable' },
            weekly: { status: 'unavailable' },
          }));
        return true;
      }

      if (msg.type === 'GWA_SYNC_TURNS') {
        sendResponse({
          ok: true,
          windowTitle: document.title || null,
          turns: scrapeManualTurns(msg.afterMarker || null),
        });
        return false;
      }

      return false;
    });
  }

  root.GeminiWebAcpDOM = {
    findEditor,
    getDomStatus,
    getTurnState,
    ensureKeepalivePort,
    getActiveModelLabel,
    getActiveThinkingLevel,
    listModels,
    switchModelIfNeeded,
    switchThinkingLevel,
    extractTableMarkdown,
    domToMarkdown,
    extractResponseMarkdown,
    extractThinkingText,
    autoExpandThoughtsIfCollapsed,
    holdBackStreamingMarkdown,
    computeMarkdownDelta,
    detectComposerOrPageError,
    scrapeUsageFromText,
    openSettingsAndScrapeUsage,
    scrapeManualTurns,
    runTurn,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
