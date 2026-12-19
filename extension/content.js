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
    if (el.matches?.('.stop-icon')) return true;
    const aria = normText(el.getAttribute('aria-label') || el.getAttribute('mattooltip') || '').toLowerCase();
    if (/(^|\b)(stop|cancel)(\s*(response|generating|task))?(\b|$)|停止(生成|回答|任务)?|中断(生成|回答)?|终止(生成|回答)?|取消任务/.test(aria)) {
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

  const STOP_BUTTON_SELECTOR =
    'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], button[aria-label*="中断"], button[aria-label*="终止"], button.stop, .stop-icon, button.send-button';

  function findStopButton() {
    for (const el of document.querySelectorAll(STOP_BUTTON_SELECTOR)) {
      if (isStopButtonElement(el)) return el;
    }
    return null;
  }

  function isStopButtonVisible() {
    return Boolean(findStopButton());
  }

  // Answers without evaluation chrome may only finish by the idle fallback after this grace,
  // which is long enough that a re-render or a model switch cannot end a live answer.
  const DEFAULT_FINISHED_CHROME_GRACE_MS = 8000;
  const DEFAULT_CHROME_SETTLE_MS = 450;
  const DEFAULT_SUBAGENT_HANDOFF_GRACE_MS = 30000;
  const FINISHED_CHROME_EXCLUDED_ANCESTORS =
    'message-content, .model-response-text, code-block, pre, table, .code-block-decoration, model-thoughts, thought-chip, remy-confirmation-card-v2';
  const FINISHED_CHROME_LABEL_RE =
    /^(答得好|答得不好|回答得很好|回答得不好|好回答|不好的回答|重做|重新生成|重新產生|复制|複製|复制回答|複製回答|good\s+response|bad\s+response|regenerate|redo|copy|copy\s+response)$/i;

  // A finished answer gains its response-footer evaluation chrome (good/bad/regenerate/copy).
  // Inline buttons inside message-content (such as a code block's or table's own Copy button)
  // are excluded so a mid-stream code block never triggers premature turn completion.
  function hasFinishedAnswerChrome(container) {
    if (!container) return false;
    const buttons = container.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (!isCssVisible(btn)) continue;
      if (btn.closest?.(FINISHED_CHROME_EXCLUDED_ANCESTORS)) continue;
      const label = normText(
        btn.getAttribute('aria-label') || btn.getAttribute('mattooltip') || btn.innerText || btn.textContent || '',
      );
      if (FINISHED_CHROME_LABEL_RE.test(label)) return true;
    }
    return false;
  }

  const CANCEL_DIALOG_TEXT_RE =
    /(cancel\s+(generating|the\s+response|response|task)|stop\s+(generating|responding|response|task)|取消生成|取消回答|停止生成|停止回答|中断生成|终止生成|要取消|是否取消|是否停止)/i;
  const CANCEL_DIALOG_KEEP_RE =
    /(wait|keep\s+generating|continue|stay|don'?t\s+(cancel|stop)|\bno\b|继续|等待|稍后|保留|关闭|dismiss|d\s*'accord|不(?:要)?(?:取消|停止)|^(?:不要|不用|不了|否|算了)$)/i;
  const CANCEL_DIALOG_CONFIRM_RE =
    /(^(cancel|stop|confirm|yes|ok)$|\byes[,\s]+(?:cancel|stop)\b|\b(cancel\s+(generating|the\s+response|response|task)|stop\s+(generating|responding|response|task)|confirm|discard)\b|取消生成|停止生成|确认取消|确定取消|确定停止|确认停止|终止|中断|^(?:是的?|好的?)[，,\s]*(?:取消|停止|终止|中断)$|^(?:取消|停止|确定|确认)$)/i;

  function findCancelDialog() {
    const nodes = document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-dialog-container');
    for (const node of nodes) {
      if (!isCssVisible(node)) continue;
      const text = normText(node.innerText || node.textContent || '');
      if (CANCEL_DIALOG_TEXT_RE.test(text)) return node;
    }
    return null;
  }

  // Gemini shows this dialog when a stop or new prompt collides with an active generation.
  function hasPendingCancelDialog() {
    return Boolean(findCancelDialog());
  }

  // Closes the cancel dialog by choosing wait/dismiss. It never presses a destructive button.
  function dismissCancelDialog() {
    const node = findCancelDialog();
    if (!node) return { dismissed: false };
    for (const btn of node.querySelectorAll('button')) {
      if (!isCssVisible(btn) || btn.disabled) continue;
      const label = normText(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
      if (CANCEL_DIALOG_KEEP_RE.test(label)) {
        dispatchRealClick(btn);
        return { dismissed: true, label };
      }
    }
    return { dismissed: false };
  }

  // Confirms cancellation in Gemini's two-option cancel dialog. Only called during an explicit
  // user/host stop request (GWA_STOP_TURN) so steering never stalls on the confirmation prompt.
  function confirmCancelDialog() {
    const node = findCancelDialog();
    if (!node) return { confirmed: false };
    for (const btn of node.querySelectorAll('button')) {
      if (!isCssVisible(btn) || btn.disabled) continue;
      const label = normText(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
      if (!label || CANCEL_DIALOG_KEEP_RE.test(label)) continue;
      if (CANCEL_DIALOG_CONFIRM_RE.test(label)) {
        dispatchRealClick(btn);
        return { confirmed: true, label };
      }
    }
    return { confirmed: false };
  }

  // A new turn may start only after the previous answer stops. Passive waits never force a stop;
  // explicit stop requests pass confirmCancel: true to confirm Gemini's cancel dialog.
  async function waitForComposerIdle({ timeoutMs = 20_000, pollMs = 200, confirmCancel = false } = {}) {
    const handleCancelDialog = () => (confirmCancel ? confirmCancelDialog() : dismissCancelDialog());
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (hasPendingCancelDialog()) handleCancelDialog();
      if (!isStopButtonVisible() && !hasPendingCancelDialog()) return { ok: true, reason: '' };
      await sleep(Math.min(pollMs, Math.max(5, deadline - Date.now())));
    }
    if (hasPendingCancelDialog()) handleCancelDialog();
    return {
      ok: !isStopButtonVisible() && !hasPendingCancelDialog(),
      reason: 'still_generating',
    };
  }

  function isSendButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return true;
    const cls = String(btn.className || '');
    return /\b(?:disabled|mat-mdc-button-disabled)\b/i.test(cls);
  }

  function findSendButtonCandidates() {
    const selectors = [
      'button.send-button',
      '.send-button-container button',
      'button[data-test-id="send-button"]',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send prompt" i]',
      'button[aria-label="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button[aria-label*="傳送"]',
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="发送"]',
      'button[mattooltip*="提交"]',
    ];
    const found = [];
    const seen = new Set();
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (seen.has(btn) || !isCssVisible(btn) || isStopButtonElement(btn)) continue;
        const aria = normText(btn.getAttribute?.('aria-label') || btn.getAttribute?.('mattooltip') || '');
        if (/feedback|反馈|意見/i.test(aria)) continue;
        seen.add(btn);
        found.push(btn);
      }
    }
    if (found.length === 0) {
      for (const btn of document.querySelectorAll('input-area-v2 button, .input-area-container button')) {
        if (seen.has(btn) || !isCssVisible(btn) || isStopButtonElement(btn)) continue;
        const icons = btn.querySelectorAll?.('mat-icon, .mat-icon') || [];
        const hasSendIcon = Array.from(icons).some((ic) => {
          const name = normText(
            ic.getAttribute?.('fonticon') || ic.getAttribute?.('data-mat-icon-name') || ic.textContent || '',
          ).toLowerCase();
          return name === 'send' || name === 'arrow_upward';
        });
        if (hasSendIcon) {
          seen.add(btn);
          found.push(btn);
        }
      }
    }
    return found;
  }

  function findSendButton() {
    for (const btn of findSendButtonCandidates()) {
      if (!isSendButtonDisabled(btn)) return btn;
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

  const DENY_LABEL_RE = /\b(deny|decline|reject|cancel|don'?t\s*allow|never)\b|(拒绝|取消|不允许|不要允许)/i;
  const ALLOW_ONCE_LABEL_RE = /^(?:allow once|allow this time|允许一次|仅允许一次|只允许一次|本次允许)$/i;

  function cardFingerprint(card) {
    return String(normText(card.innerText || card.textContent || '').slice(0, 400)).slice(0, 120);
  }

  // The host decides native authorization cards; this only reports what the card offers.
  function describeConfirmationCards() {
    const cards = getVisibleConfirmationCards();
    if (cards.length === 0) return null;
    const card = cards[cards.length - 1];
    const scope = card.querySelector('.button-group') || card;
    const labels = Array.from(scope.querySelectorAll('button')).filter(isCssVisible).map((b) => normText(b.innerText || b.textContent || b.getAttribute('aria-label') || ''));
    const allowLabels = labels.filter((label) => label && !DENY_LABEL_RE.test(label));
    if (allowLabels.length === 0) return null;
    const denyLabels = labels.filter((label) => label && DENY_LABEL_RE.test(label));
    const text = normText(card.innerText || card.textContent || '').slice(0, 400);
    return {
      fingerprint: cardFingerprint(card),
      text,
      allowLabel: allowLabels[allowLabels.length - 1],
      denyLabel: denyLabels[0] || '',
      labels,
    };
  }

  // The newest visible card only when its fingerprint matches the one the host decided on.
  function findMatchingCard(expectedFingerprint) {
    const cards = getVisibleConfirmationCards();
    if (cards.length === 0) return null;
    const card = cards[cards.length - 1];
    if (typeof expectedFingerprint !== 'string' || !expectedFingerprint || cardFingerprint(card) !== expectedFingerprint) return null;
    return card;
  }

  // allow: click the newest non-deny button. deny: click a deny button, or report that none exists.
  function clickConfirmationCard(options = {}) {
    const opts = (options && typeof options === 'object') ? options : {};
    const allow = opts.allow !== false;
    const expectedFingerprint = typeof opts.fingerprint === 'string' ? opts.fingerprint : '';
    const cards = getVisibleConfirmationCards();
    if (cards.length === 0) {
      return { clicked: false, reason: expectedFingerprint ? 'card_changed' : 'no_card' };
    }
    const card = findMatchingCard(expectedFingerprint);
    if (!card) return { clicked: false, reason: 'card_changed' };
    const scope = card.querySelector('.button-group') || card;
    const labelled = Array.from(scope.querySelectorAll('button'))
      .filter((b) => isCssVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
      .map((b) => ({ button: b, label: normText(b.innerText || b.textContent || b.getAttribute('aria-label') || '') }))
      .filter((entry) => entry.label);
    const target = allow
      ? labelled.find((entry) => ALLOW_ONCE_LABEL_RE.test(entry.label))
      : labelled.find((entry) => DENY_LABEL_RE.test(entry.label));
    if (!target) return { clicked: false, reason: allow ? 'no_allow_button' : 'no_deny_button' };
    dispatchRealClick(target.button);
    return { clicked: true, label: target.label, action: allow ? 'allow' : 'deny' };
  }

  function dedupeOutermostNodes(nodes) {
    const list = Array.from(nodes || []);
    if (list.length <= 1) return list;
    return list.filter(
      (el) => !list.some((other) => other !== el && typeof other?.contains === 'function' && other.contains(el)),
    );
  }

  function getResponseContainers() {
    const primary = Array.from(document.querySelectorAll('model-response'));
    if (primary.length) return dedupeOutermostNodes(primary);
    return dedupeOutermostNodes(document.querySelectorAll('.response-container, message-content'));
  }

  function getUserQueryNodes() {
    const primary = Array.from(document.querySelectorAll('user-query'));
    if (primary.length) return dedupeOutermostNodes(primary);
    return dedupeOutermostNodes(document.querySelectorAll('.user-query-container, [data-test-id="user-query"]'));
  }

  function hasActiveToolOrThinkingSpinner(container, { ignoreThoughtShimmer = false } = {}) {
    if (getVisibleConfirmationCards().length > 0) return true;
    const rootEl = container || document;
    const spinners = rootEl.querySelectorAll(
      'mat-progress-bar, mat-progress-spinner, [role="progressbar"], .loading-indicator, .tool-loading, .shimmer, [aria-busy="true"]',
    );
    for (const sp of spinners) {
      if (!isCssVisible(sp)) continue;
      if (container && !container.contains(sp)) continue;
      if (ignoreThoughtShimmer && isInsideThoughtNode(sp)) continue;
      return true;
    }
    return false;
  }

  const SUBAGENT_TERMINAL_TEXT_RE =
    /(所有子智能体均已完成|子智能体已完成|子智能体已取消|子智能体失败|all\s+subagents?\s+(?:are\s+)?(?:completed|finished|done|cancelled|canceled|failed)|subagents?\s+(?:completed|finished|done|cancelled|canceled|failed))/i;

  function inspectSubagentStatus(container) {
    if (!container) return { present: false, running: false, terminal: false, text: '' };
    const row = container.querySelector('remy-subagents-status-row, .subagents-status-row');
    if (!row || !isCssVisible(row)) {
      return { present: false, running: false, terminal: false, text: '' };
    }
    const text = normText(row.innerText || row.textContent || '');
    const terminal = Boolean(text) && SUBAGENT_TERMINAL_TEXT_RE.test(text);
    return { present: true, running: !terminal, terminal, text };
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

  const TRANSIENT_UPSTREAM_REPLY_RE =
    /^(?:i\s+encountered\s+an\s+error\s+doing\s+what\s+you\s+asked\.?\s*(?:could\s+you\s+try\s+again\??)?|something\s+went\s+wrong\.?\s*(?:please\s+try\s+again\.?)?|there\s+was\s+an\s+error\s+generating\s+a\s+response\.?|出了点问题[，,。.\s]*(?:请(?:稍后)?再试(?:一次)?[。.]?)?|遇到错误[，,。.\s]*(?:请(?:稍后)?再试(?:一次)?[。.]?)?)$/i;

  function detectComposerOrPageError(container) {
    const errorNodes = document.querySelectorAll(
      'simple-snack-bar, mat-snack-bar-container, .mat-mdc-snack-bar-container, .mat-mdc-snack-bar-label, [role="alert"], .error-message, .rate-limit-banner, .quota-banner, message-error',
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
      if (/(something\s*went\s*wrong|encountered\s*an\s*error|could\s*you\s*try\s*again|there\s*was\s*an\s*error|couldn'?t\s*generate|unable\s*to\s*process|network\s*error|出了点问题|遇到错误|出错|无法生成|无法处理|请稍后再试|请再试一次)/.test(lower)) {
        return { code: 'ERR_UPSTREAM_PAGE', detail: txt };
      }
    }
    if (container) {
      const errInResp = container.querySelector('.error-container, [data-test-id="error-message"]');
      if (errInResp && isCssVisible(errInResp)) {
        const txt = normText(errInResp.textContent);
        if (txt) return { code: 'ERR_UPSTREAM_PAGE', detail: txt };
      }
      const respTxt = normText(extractResponseMarkdown(container) || container.innerText || container.textContent || '');
      if (respTxt && respTxt.length <= 240 && TRANSIENT_UPSTREAM_REPLY_RE.test(respTxt)) {
        return { code: 'ERR_UPSTREAM_PAGE', detail: respTxt };
      }
    }
    return null;
  }

  /* -------------------------------------- Chat/Task Mode & Model/Thinking Menu */

  const MODE_PILL_EXCLUDED_ANCESTORS =
    'conversations-list, bard-sidenav, mat-sidenav, model-response, user-query, .cdk-overlay-container';
  const ACTIVE_PILL_CLASS_RE =
    /\b(?:selected|active|checked|is-selected|is-active|mat-mdc-tab-active|mdc-tab--active|mat-button-toggle-checked|mdc-segmented-button__segment--selected)\b/i;

  function hasSharedCloseAncestor(a, b, maxDepth = 4) {
    if (!a || !b) return false;
    const ancestors = new Set();
    let cur = a.parentElement;
    for (let i = 0; cur && i < maxDepth; i += 1, cur = cur.parentElement) {
      ancestors.add(cur);
    }
    cur = b.parentElement;
    for (let i = 0; cur && i < maxDepth; i += 1, cur = cur.parentElement) {
      if (ancestors.has(cur)) return true;
    }
    return false;
  }

  function resolvePillControl(el) {
    if (!el) return null;
    if (el.tagName?.toLowerCase() === 'mat-button-toggle') {
      const innerBtn = el.querySelector('button');
      if (innerBtn && isCssVisible(innerBtn)) return innerBtn;
    }
    return el;
  }

  function findChatModeButtons() {
    const chatCandidates = [];
    const taskCandidates = [];
    const seen = new Set();
    const nodes = document.querySelectorAll(
      'button, [role="tab"], [role="radio"], [role="button"], mat-button-toggle, [role="switch"], a, label, [tabindex="0"], span',
    );

    for (const raw of nodes) {
      if (!isCssVisible(raw) || raw.closest?.(MODE_PILL_EXCLUDED_ANCESTORS)) continue;
      const target = resolvePillControl(
        raw.closest?.('button, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], label, a') || raw,
      );
      if (!target || !isCssVisible(target) || seen.has(target) || target.closest?.(MODE_PILL_EXCLUDED_ANCESTORS)) continue;
      const clone = target.cloneNode(true);
      clone.querySelectorAll?.('mat-icon, svg, .mat-icon').forEach((n) => n.remove());
      const txt = normText(clone.textContent || target.getAttribute?.('aria-label') || '').toLowerCase();
      if (!txt || txt.length > 16) continue;
      if (['chat', '对话', '聊天'].includes(txt)) {
        seen.add(target);
        chatCandidates.push(target);
      } else if (['task', 'tasks', '任务', '任务模式'].includes(txt)) {
        seen.add(target);
        taskCandidates.push(target);
      }
    }

    let best = { chat: null, task: null };
    let bestDist = Infinity;
    for (const taskBtn of taskCandidates) {
      const tr = typeof taskBtn.getBoundingClientRect === 'function'
        ? taskBtn.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
      const tcy = tr.top + tr.height / 2;
      const tcx = tr.left + tr.width / 2;
      for (const chatBtn of chatCandidates) {
        if (taskBtn === chatBtn || taskBtn.contains(chatBtn) || chatBtn.contains(taskBtn)) continue;
        if (!hasSharedCloseAncestor(taskBtn, chatBtn, 4)) continue;
        const cr = typeof chatBtn.getBoundingClientRect === 'function'
          ? chatBtn.getBoundingClientRect()
          : { left: 0, top: 0, width: 0, height: 0 };
        const ccy = cr.top + cr.height / 2;
        const ccx = cr.left + cr.width / 2;
        if (Math.abs(tcy - ccy) > 36) continue;
        const horizDist = Math.abs(tcx - ccx);
        if (horizDist > 240) continue;
        if (horizDist < bestDist) {
          bestDist = horizDist;
          best = { chat: chatBtn, task: taskBtn };
        }
      }
    }
    return best;
  }

  function readPillActiveAttr(el) {
    if (!el) return null;
    const targets = [el];
    const wrap = el.closest?.('mat-button-toggle, [role="tab"], [role="radio"]');
    if (wrap && wrap !== el) targets.push(wrap);
    for (const t of targets) {
      for (const attr of ['aria-selected', 'aria-pressed', 'aria-checked', 'aria-current', 'data-selected', 'data-active']) {
        const v = String(t.getAttribute?.(attr) || '').trim().toLowerCase();
        if (v === 'true' || v === 'page' || v === 'step' || v === '1') return true;
        if (v === 'false' || v === '0') return false;
      }
      const st = String(t.getAttribute?.('data-state') || '').trim().toLowerCase();
      if (['on', 'active', 'checked', 'selected'].includes(st)) return true;
      if (['off', 'inactive', 'unchecked'].includes(st)) return false;
    }
    return null;
  }

  function hasActivePillClass(el) {
    if (!el) return false;
    const targets = [el];
    const wrap = el.closest?.('mat-button-toggle, [role="tab"], [role="radio"]');
    if (wrap && wrap !== el) targets.push(wrap);
    return targets.some((t) => ACTIVE_PILL_CLASS_RE.test(String(t.className || '')));
  }

  function isModePillActive(targetEl, peerEl) {
    if (!targetEl) return null;
    const targetAttr = readPillActiveAttr(targetEl);
    const peerAttr = readPillActiveAttr(peerEl);
    if (targetAttr === true) return true;
    if (targetAttr === false && peerAttr === true) return false;
    if (peerAttr === true && targetAttr === null) return false;

    const targetCls = hasActivePillClass(targetEl);
    const peerCls = hasActivePillClass(peerEl);
    if (targetCls && !peerCls) return true;
    if (peerCls && !targetCls) return false;
    return targetAttr;
  }

  async function ensureChatOrTaskMode(desiredMode, { switchWaitMs = 220, pickerWaitMs = 900 } = {}) {
    const pair = findChatModeButtons();
    if (!pair.chat || !pair.task) return { found: false, active: false, switched: false };
    const wantChat = desiredMode === 'chat';
    const targetEl = wantChat ? pair.chat : pair.task;
    const peerEl = wantChat ? pair.task : pair.chat;
    if (isModePillActive(targetEl, peerEl) === true) {
      return { found: true, active: true, switched: false };
    }
    dispatchRealClick(targetEl);
    await sleep(switchWaitMs);
    if (!wantChat && !findModelPickerButton() && pickerWaitMs > 0) {
      const deadline = Date.now() + pickerWaitMs;
      while (Date.now() < deadline && !findModelPickerButton()) {
        await sleep(100);
      }
    }
    return { found: true, active: isModePillActive(targetEl, peerEl) !== false, switched: true };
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
      if (/^(Fast|Thinking|Pro|Flash|2\.5\s*(Pro|Flash)|3\.\d+|4\s*(Hydrogen|Helium|Neon|Carbon)|Gemini\s*\d|快速|思考|专业|日常|氦|氢|碳|氖)/i.test(txt) && txt.length <= 48) {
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

  const INTERACTIVE_MENU_CONTROLS_SELECTOR =
    'button, mat-button-toggle, [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="radio"], [role="gridcell"]';
  const LIST_VIEW_TOGGLE_RE =
    /^(?:list\s*view|列表视图|列表模式|切换(?:到|为)?列表)(?:\s|$|—)/i;
  const NON_MODEL_MENU_CHROME_RE =
    /^(?:full\s*table|periodic\s*table|list\s*view|thinking\s*level|close|dismiss|upgrade|unlock\b|learn\s*more|完整表格|元素周期表|周期表视图|列表视图|列表模式|切换(?:到|为)?列表|思考等级|思考深度|思考级别|关闭|升级|解锁|了解更多)(?:\s|$|—)/i;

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
    if (segments.length === 0) {
      const fallback = normText(
        el.getAttribute?.('aria-label') || el.getAttribute?.('mattooltip') || el.getAttribute?.('title') || '',
      );
      if (fallback) segments.push(fallback);
    }
    return segments;
  }

  // Strips decorative Gemini 4 periodic-table atomic number + symbol prefixes (e.g. ["10", "Ne", "4 Neon", "深度分析"])
  // so element cards remain usable even when the UI stays in Periodic Table view.
  function buildMenuItemLabel(segments, fullText) {
    let effective = Array.isArray(segments) ? segments.slice() : [];
    if (effective.length >= 3 && /^\d{1,3}$/.test(effective[0]) && /^[A-Z][a-z]?$/.test(effective[1])) {
      effective = effective.slice(2);
    } else if (effective.length >= 2 && /^\d{1,3}\s*[—–-]\s*[A-Z][a-z]?$/i.test(effective[0])) {
      effective = effective.slice(1);
    }
    const raw = effective.length >= 2
      ? `${effective[0]} — ${effective[1]}`
      : (effective[0] || fullText);
    return normText(raw).slice(0, 80);
  }

  function collectVisibleMenuItems(beforeButtons) {
    const items = [];
    const seen = new Set();
    const nodes = document.querySelectorAll(
      '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container [role="tab"], .cdk-overlay-container [role="radio"], .cdk-overlay-container [role="gridcell"], .cdk-overlay-container mat-button-toggle, .cdk-overlay-container button, .cdk-overlay-container .mat-mdc-menu-item, .cdk-overlay-container [tabindex="0"], [role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] button, [role="listbox"] [role="option"], [role="dialog"] button, [role="dialog"] [role="tab"], [role="dialog"] [role="gridcell"], [role="dialog"] mat-button-toggle, .mat-mdc-menu-panel button, .mat-mdc-menu-panel [role="menuitem"], .mat-mdc-menu-panel [role="menuitemradio"], bard-mode-switcher-menu button, bard-mode-switcher-menu mat-button-toggle, bard-mode-switcher-menu [role="tab"], bard-mode-switcher-menu [role="gridcell"], bard-mode-switcher-menu [role="menuitem"], bard-mode-switcher-menu [role="menuitemradio"], [data-test-id*="bard-mode-option"]',
    );
    const allCandidates = Array.from(nodes);
    if (beforeButtons) {
      document.querySelectorAll(INTERACTIVE_MENU_CONTROLS_SELECTOR).forEach((el) => {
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
        el.getAttribute('aria-pressed') === 'true' ||
        hasActivePillClass(el) ||
        icons.some((t) => t === 'check' || t === 'done' || t === 'check_circle'),
      );
      const segments = extractMenuItemSegments(el);
      const fullText = normText(segments.join(' '));
      if (!fullText || fullText.length > 220) continue;
      const label = buildMenuItemLabel(segments, fullText);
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
      if (NON_MODEL_MENU_CHROME_RE.test(l)) return false;
      if (/^\d{1,3}\s*[—–-]\s*[A-Z][a-z]?$/i.test(l)) return false;
      return true;
    });
  }

  async function openModelItems({ pollTimeoutMs = 1400, pollStepMs = 110, listSwitchWaitMs = 260 } = {}) {
    const btn = findModelPickerButton();
    if (!btn) return [];
    await closeMenus();
    const before = new Set(document.querySelectorAll(INTERACTIVE_MENU_CONTROLS_SELECTOR));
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

    const listView = rawItems.find(
      (it) => LIST_VIEW_TOGGLE_RE.test(it.label) || LIST_VIEW_TOGGLE_RE.test(it.description),
    );
    if (listView) {
      const clickTarget = resolvePillControl(listView.el) || listView.el;
      dispatchRealClick(clickTarget);
      await sleep(listSwitchWaitMs);
      let afterList = collectVisibleMenuItems(before);
      if (!afterList.length) afterList = collectVisibleMenuItems(null);
      if (afterList.length) rawItems = afterList;
    }

    return filterModelMenuItems(rawItems);
  }

  async function listModels(opts = {}) {
    try {
      if (
        (opts.mode === 'chat' || opts.mode === 'task' || opts.mode === 'plan') &&
        getUserQueryNodes().length === 0
      ) {
        await ensureChatOrTaskMode(opts.mode === 'chat' ? 'chat' : 'task', {
          switchWaitMs: opts.switchWaitMs ?? 180,
          pickerWaitMs: opts.pickerWaitMs ?? 600,
        });
      }
      const items = await openModelItems(opts);
      const unlocked = items.filter((it) => !it.locked);
      return {
        ok: true,
        mode: opts.mode || null,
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

  function stripModelDecoration(raw) {
    return normText(raw)
      .replace(/\s*[，,]\s*(?:选择模型|Select\s+model)\s*$/i, '')
      .replace(/(?:[\s·—–(-]+)(?:Minimal|Low|Medium|High|Max|极简|低|中|高|最高)\)?$/i, '')
      .trim();
  }

  const MODEL_FAMILY_ALIASES = [
    ['helium', ['helium', '氦']],
    ['hydrogen', ['hydrogen', '氢']],
    ['carbon', ['carbon', '碳']],
    ['neon', ['neon', '氖']],
    ['flash', ['flash', '闪电']],
    ['pro', ['pro', '专业']],
  ];
  const FAMILY_ALIAS_RE_CACHE = new Map();

  function familyAliasRegex(alias) {
    let re = FAMILY_ALIAS_RE_CACHE.get(alias);
    if (!re) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      re = new RegExp(`(?:^|[\\s—–·,，、(-])(?:gemini\\s+)?(?:\\d+(?:\\.\\d+)*\\s+)?${escaped}(?:$|[\\s—–·,，、)-])`, 'i');
      FAMILY_ALIAS_RE_CACHE.set(alias, re);
    }
    return re;
  }

  function canonicalModelFamily(raw) {
    const cleaned = stripModelDecoration(raw);
    if (!cleaned) return '';
    const lower = cleaned.toLowerCase();
    for (const [family, aliases] of MODEL_FAMILY_ALIASES) {
      for (const alias of aliases) {
        const needle = alias.toLowerCase();
        if (familyAliasRegex(alias).test(cleaned) || lower.includes(needle)) return family;
      }
    }
    if (/(?:^|[\s—–·,，、(-])(?:auto|自动)(?:$|[\s—–·,，、)-])/i.test(cleaned)) return 'auto';
    return '';
  }

  function modelMatches(candidate, requested) {
    const cleanCand = stripModelDecoration(candidate);
    const cleanReq = stripModelDecoration(requested);
    if (!cleanCand || !cleanReq) return false;
    if (cleanCand.toLowerCase() === cleanReq.toLowerCase()) return true;
    const candFam = canonicalModelFamily(cleanCand);
    const reqFam = canonicalModelFamily(cleanReq);
    if (candFam && reqFam) return candFam === reqFam;
    if (candFam || reqFam) return false;
    return cleanCand.toLowerCase().includes(cleanReq.toLowerCase())
      || cleanReq.toLowerCase().includes(cleanCand.toLowerCase());
  }

  async function switchModelIfNeeded(targetSpec, explicitThinking = '', opts = {}) {
    const { modelTarget, thinkingTarget } = splitModelAndThinkingSpec(targetSpec, explicitThinking);
    let modelOutcome = {
      ok: true,
      switched: false,
      verified: true,
      verifiedVia: 'default',
      activeModel: getActiveModelLabel(),
    };

    if (modelTarget && modelTarget !== 'default') {
      const current = getActiveModelLabel();
      // Zero-popover fast-path: when active selector label already matches requested family/label, skip opening menu.
      if (current && modelMatches(current, modelTarget)) {
        modelOutcome = {
          ok: true,
          switched: false,
          verified: true,
          verifiedVia: 'selector_label',
          activeModel: current,
        };
      } else {
        const items = await openModelItems(opts);
        const unlocked = items.filter((it) => !it.locked);
        const tl = modelTarget.toLowerCase();
        const match = unlocked.find((it) => it.label.toLowerCase() === tl)
          || unlocked.find((it) => modelMatches(it.label, modelTarget))
          || unlocked.find((it) => modelMatches(it.description, modelTarget))
          || unlocked.find((it) => it.label.toLowerCase().includes(tl))
          || unlocked.find((it) => it.description.toLowerCase().includes(tl));
        if (!match) {
          await closeMenus();
          modelOutcome = {
            ok: false,
            switched: false,
            verified: false,
            verifiedVia: 'none',
            reason: 'model_not_found',
            activeModel: getActiveModelLabel(),
            availableModels: unlocked.map((it) => it.label),
          };
        } else {
          dispatchRealClick(match.el);
          await sleep(opts.pollStepMs || 260);
          await closeMenus();
          const verifyTimeoutMs = opts.verifyTimeoutMs ?? 600;
          const verifyStepMs = Math.min(100, opts.pollStepMs || 100);
          const verifyDeadline = Date.now() + verifyTimeoutMs;
          let afterLabel = getActiveModelLabel();
          while (
            Date.now() < verifyDeadline &&
            !modelMatches(afterLabel, modelTarget) &&
            !(afterLabel && afterLabel.toLowerCase().includes(tl))
          ) {
            await sleep(verifyStepMs);
            afterLabel = getActiveModelLabel();
          }
          const verified = Boolean(
            modelMatches(afterLabel, modelTarget) ||
            (afterLabel && afterLabel.toLowerCase().includes(tl)),
          );
          modelOutcome = {
            ok: verified,
            switched: true,
            verified,
            verifiedVia: verified ? 'menu_click_verified' : 'menu_click_unverified',
            ...(verified ? {} : { reason: 'selector_label_unchanged' }),
            activeModel: afterLabel,
          };
        }
      }
    }

    if (thinkingTarget) {
      const currentLevel = getActiveThinkingLevel();
      if (!currentLevel || currentLevel.toLowerCase() !== thinkingTarget.toLowerCase()) {
        const tlRes = await switchThinkingLevel(thinkingTarget, opts);
        modelOutcome.thinking = tlRes;
      }
    }
    return modelOutcome;
  }

  /* -------------------------------------- Composer Injection & Chips */

  function removeQuillBlankClass(editor) {
    if (!editor) return;
    editor.classList?.remove?.('ql-blank');
    if (typeof editor.className === 'string' && /\bql-blank\b/.test(editor.className)) {
      editor.className = editor.className.replace(/\bql-blank\b/g, '').replace(/\s+/g, ' ').trim();
    }
  }

  function clearEditor(editor) {
    if (!editor) return;
    const hasText = () => Boolean((editor.innerText ?? editor.textContent ?? '').trim());
    if (!hasText()) return;
    editor.focus?.();
    try {
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
      const range = document.createRange?.();
      if (sel && range) {
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand?.('delete', false, null);
    } catch {}
    if (hasText()) {
      const firstP = editor.querySelector?.('p');
      if (firstP) {
        for (const child of Array.from(editor.children || [])) {
          if (child !== firstP) child.remove?.();
        }
        firstP.innerHTML = '<br>';
      } else {
        editor.innerHTML = '<p><br></p>';
      }
    }
    try {
      const target = editor.querySelector?.('p') || editor;
      target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
    } catch {}
  }

  function placeCaretAtEnd(editor) {
    if (!editor) return;
    editor.focus?.();
    try {
      const children = editor.children;
      const lastChild = children && children.length ? children[children.length - 1] : null;
      const anchor = lastChild || editor.querySelector?.('p') || editor;
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
      const range = document.createRange?.();
      if (sel && range) {
        range.selectNodeContents(anchor);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {}
  }

  async function insertText(editor, text, { pasteWaitMs = 350, pastePollMs = 25 } = {}) {
    const str = String(text || '');
    if (!str) return;
    placeCaretAtEnd(editor);
    const readLen = () => (editor.innerText ?? editor.textContent ?? '').trim().length;
    const before = readLen();

    try {
      const dt = typeof DataTransfer === 'function'
        ? new DataTransfer()
        : {
            _map: new Map(),
            setData(k, v) { this._map.set(k, String(v)); },
            getData(k) { return this._map.get(k) ?? ''; },
          };
      dt.setData('text/plain', str);
      const pasteEvt = typeof ClipboardEvent === 'function'
        ? new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
        : Object.assign(new Event('paste'), { bubbles: true, cancelable: true, clipboardData: dt });
      editor.dispatchEvent(pasteEvt);
    } catch {}

    // Gemini applies clipboard paste asynchronously; wait before falling back so the prompt is never written twice.
    if (readLen() <= before && pasteWaitMs > 0) {
      const pasteDeadline = Date.now() + pasteWaitMs;
      while (Date.now() < pasteDeadline && readLen() <= before) {
        await sleep(Math.min(pastePollMs, Math.max(5, pasteDeadline - Date.now())));
      }
    }

    if (readLen() > before) {
      removeQuillBlankClass(editor);
      const target = editor.querySelector?.('p') || editor;
      try { target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste' })); } catch {}
      try { target.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
      return;
    }

    placeCaretAtEnd(editor);
    try {
      const lines = str.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i]) {
          document.execCommand?.('insertText', false, lines[i]);
        }
        if (i < lines.length - 1) {
          const brOk = document.execCommand?.('insertLineBreak', false, null);
          if (!brOk) {
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true }));
          }
        }
      }
    } catch {}

    let dispatchTarget = editor.querySelector?.('p') || editor;
    if (readLen() <= before) {
      // Unfocused background window fallback (Quill checkFocus() === false): preserve Quill's
      // existing <p> Block blot in-place and await the MutationObserver microtask BEFORE
      // firing InputEvent('input') so Angular RichTextarea reads Quill's updated Delta.
      const lines = str.split('\n');
      let firstP = editor.querySelector?.('p');
      if (firstP) {
        for (const child of Array.from(editor.children || [])) {
          if (child !== firstP) child.remove?.();
        }
        if (lines[0]) firstP.textContent = lines[0];
        else firstP.innerHTML = '<br>';
      } else {
        editor.innerHTML = '';
        firstP = document.createElement('p');
        if (lines[0]) firstP.textContent = lines[0];
        else firstP.innerHTML = '<br>';
        editor.appendChild(firstP);
      }
      let lastP = firstP;
      for (let i = 1; i < lines.length; i += 1) {
        const p = document.createElement('p');
        if (lines[i]) p.textContent = lines[i];
        else p.innerHTML = '<br>';
        editor.appendChild(p);
        lastP = p;
      }
      dispatchTarget = lastP || firstP || editor;
      removeQuillBlankClass(editor);
      await Promise.resolve();
      await Promise.resolve();
      placeCaretAtEnd(editor);
    } else {
      removeQuillBlankClass(editor);
    }

    try {
      dispatchTarget.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: 'insertText',
        data: str,
      }));
    } catch {}
    try {
      dispatchTarget.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: str,
      }));
    } catch {}
    try { dispatchTarget.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
    try {
      dispatchTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true, composed: true }));
      dispatchTarget.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true, composed: true }));
    } catch {}
  }

  function base64ToFile(dataBase64, mimeType = 'image/png', filename = 'image.png') {
    const clean = String(dataBase64 || '')
      .replace(/^data:[^;,]+;base64,/i, '')
      .replace(/\s+/g, '');
    let bytes;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else if (typeof Buffer === 'function') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      bytes = new Uint8Array(0);
    }
    if (typeof File === 'function') {
      return new File([bytes], filename, { type: mimeType });
    }
    return { name: filename, type: mimeType, size: bytes.byteLength, _bytes: bytes };
  }

  function countAttachmentPreviews() {
    return document.querySelectorAll(
      'uploader-file-preview, file-preview-chip, image-preview, .file-preview, .image-preview, .attachment-preview, [data-test-id="file-preview"], [data-test-id*="file-preview"], [data-test-id*="image-preview"], [data-test-id*="attachment"], input-area-v2 img[src^="blob:"], input-area-v2 img[src^="data:"], .input-area-container img[src^="blob:"], .input-area-container img[src^="data:"], rich-textarea img[src^="blob:"], rich-textarea img[src^="data:"], input-area-v2 button[aria-label*="Remove" i], input-area-v2 button[aria-label*="移除"], input-area-v2 button[aria-label*="删除"], input-area-v2 button[aria-label*="刪除"]',
    ).length;
  }

  function hasUploadSpinner() {
    const scopes = [
      ...document.querySelectorAll('input-area-v2, .input-area-container, rich-textarea, form, uploader-file-preview, .file-preview, .image-preview, .attachment-preview'),
    ];
    for (const scope of scopes) {
      if (scope.matches?.('.uploading, .upload-progress') && isCssVisible(scope)) return true;
      const spinners = scope.querySelectorAll(
        'mat-progress-spinner, mat-progress-bar, [role="progressbar"], .uploading, .upload-progress',
      );
      for (const sp of spinners) {
        if (isCssVisible(sp)) return true;
      }
    }
    return false;
  }

  function buildFileDataTransfer(files) {
    if (typeof DataTransfer === 'function') {
      const dt = new DataTransfer();
      if (dt.items && typeof dt.items.add === 'function') {
        for (const f of files) dt.items.add(f);
      } else if (Array.isArray(dt.files)) {
        for (const f of files) dt.files.push(f);
      } else {
        dt.files = files;
      }
      return dt;
    }
    return {
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      getData: () => '',
      setData: () => {},
    };
  }

  async function attachImages(editor, images, {
    previewWaitMs = 3000,
    previewPollMs = 45,
    uploadTimeoutMs = 15000,
    uploadPollMs = 80,
  } = {}) {
    if (!Array.isArray(images) || images.length === 0) {
      return { attached: 0, method: 'none' };
    }
    const files = images.map((img, idx) => {
      const mimeType = String(img?.mimeType || 'image/png').trim().toLowerCase();
      const ext = mimeType === 'image/jpeg' ? 'jpg' : (mimeType.split('/')[1] || 'png');
      const filename = typeof img?.filename === 'string' && img.filename.trim()
        ? img.filename.trim()
        : `image-${idx + 1}.${ext}`;
      const raw = typeof img?.dataBase64 === 'string' ? img.dataBase64 : (img?.data || '');
      return base64ToFile(raw, mimeType, filename);
    });

    const beforeCount = countAttachmentPreviews();
    let method = 'none';
    editor?.focus?.();

    try {
      const dt = buildFileDataTransfer(files);
      const pasteEvt = typeof ClipboardEvent === 'function'
        ? new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
        : Object.assign(new Event('paste'), { bubbles: true, cancelable: true, clipboardData: dt });
      editor.dispatchEvent(pasteEvt);
    } catch {}

    const pasteDeadline = Date.now() + previewWaitMs;
    while (Date.now() < pasteDeadline) {
      if (countAttachmentPreviews() > beforeCount) {
        method = 'paste';
        break;
      }
      await sleep(Math.min(previewPollMs, Math.max(10, pasteDeadline - Date.now())));
    }

    if (method === 'none') {
      const findImageFileInput = () => {
        const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
        return inputs.find((inp) => {
          const accept = String(inp.getAttribute?.('accept') || '');
          return !accept || /image|\*/i.test(accept);
        }) || inputs[0] || null;
      };

      let fileInput = findImageFileInput();
      if (!fileInput) {
        const composerScope = document.querySelector('input-area-v2, .input-area-container') || document;
        const addBtn = Array.from(composerScope.querySelectorAll('button')).find((btn) => {
          if (!isCssVisible(btn)) return false;
          const label = String(btn.getAttribute?.('aria-label') || btn.getAttribute?.('mattooltip') || btn.textContent || '');
          return /upload|add files|attach|上传|上傳|添加文件|加入檔案/i.test(label);
        });
        if (addBtn) {
          try { addBtn.click(); } catch {}
          await sleep(Math.min(200, Math.max(20, previewPollMs)));
          fileInput = findImageFileInput();
        }
      }

      if (fileInput) {
        const dt2 = buildFileDataTransfer(files);
        const targetFiles = dt2.files || files;
        try {
          fileInput.files = targetFiles;
        } catch {
          try {
            Object.defineProperty(fileInput, 'files', { configurable: true, value: targetFiles });
          } catch {}
        }
        try { fileInput.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
        try { fileInput.dispatchEvent(new Event('change', { bubbles: true })); } catch {}

        const inputDeadline = Date.now() + Math.min(previewWaitMs, 1500);
        while (Date.now() < inputDeadline) {
          if (countAttachmentPreviews() > beforeCount) {
            method = 'file_input';
            break;
          }
          await sleep(Math.min(previewPollMs, Math.max(10, inputDeadline - Date.now())));
        }
        if (method === 'none' && fileInput.files && fileInput.files.length >= files.length) {
          method = 'file_input';
        }
      }
    }

    if (method === 'none') {
      const fileInputCount = document.querySelectorAll('input[type="file"]').length;
      const afterCount = countAttachmentPreviews();
      const hasInputArea = Boolean(document.querySelector('input-area-v2, .input-area-container'));
      throw Object.assign(
        new Error(
          `Gemini Web composer did not accept image attachment via paste or file input (previews=${beforeCount}->${afterCount}, fileInputs=${fileInputCount}, inputArea=${hasInputArea}).`,
        ),
        { code: 'ERR_IMAGE_UPLOAD_FAILED' },
      );
    }

    if (uploadPollMs > 0) {
      await sleep(Math.min(60, uploadPollMs));
    }
    const uploadDeadline = Date.now() + uploadTimeoutMs;
    while (hasUploadSpinner()) {
      if (Date.now() >= uploadDeadline) {
        throw Object.assign(
          new Error('Timed out waiting for Gemini Web image upload to finish.'),
          { code: 'ERR_IMAGE_UPLOAD_TIMEOUT' },
        );
      }
      await sleep(Math.min(uploadPollMs, Math.max(15, uploadDeadline - Date.now())));
    }
    return { attached: files.length, method };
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
      const href = (node.getAttribute('href') || '').trim();
      const label = normText(childrenToMd(node, depth));
      if (/^https?:\/\//i.test(href)) {
        const unwrapped = unwrapGoogleWrappedUrl(href);
        if (unwrapped) {
          if (unwrapped.kind === 'code' && label && label.startsWith('`') && label.endsWith('`')) return label;
          return `[${label || unwrapped.target}](${unwrapped.target})`;
        }
        return `[${label || href}](${href})`;
      }
      if (isSafeCustomSchemeUri(href)) {
        return `[${label || href}](${href})`;
      }
      return label;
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

  // Gemini rewrites a thought line while it streams. A pure append is a delta; when a line
  // is rewritten, emit from the first changed line boundary with replace=true so words are
  // never split mid-token and earlier unchanged paragraphs are not repeated.
  function computeThoughtUpdate(previous, next) {
    const prev = String(previous || '');
    const cur = String(next || '');
    if (!cur || cur === prev) return { delta: '', replace: false };
    if (!prev) return { delta: cur, replace: false };
    if (cur.startsWith(prev)) return { delta: cur.slice(prev.length), replace: false };
    // Lines that match are kept. Only the rewritten tail is replaced, so a long reasoning
    // block that Gemini rewrites once does not repeat every earlier line in a new bubble.
    const prevLines = prev.split('\n');
    const curLines = cur.split('\n');
    let shared = 0;
    while (shared < prevLines.length && shared < curLines.length && prevLines[shared] === curLines[shared]) {
      shared += 1;
    }
    // Start at the first changed line, so unchanged lines are never sent again.
    const changedTail = curLines.slice(shared).join('\n');
    return { delta: changedTail || cur, replace: true };
  }

  function extractThinkingText(container) {
    if (!container) return '';
    const parts = [];
    const seen = new Set();
    const ignoreLabelRe = /^(show\s*thinking|hide\s*thinking|thinking|thinking\s*it\s*through\.{0,3}|thought\s*for\s*\d+.*|显示思考过程|隐藏思考过程|思考过程|已思考.*|gemini\s*(?:said|说)\s*[:：]?)$/i;

    const pushLine = (raw) => {
      const txt = normText(String(raw || '').split(/\r?\n/).filter((line) => !ignoreLabelRe.test(normText(line))).join('\n'));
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
      if (el.querySelector?.('p')) continue;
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

  const CODE_HREF_EXT_RE =
    /\.(mjs|cjs|js|ts|tsx|jsx|py|rs|go|java|kt|swift|c|cc|cpp|cxx|h|hpp|cs|rb|php|lua|sh|zsh|ps1|toml|yaml|yml|json|jsonc|jsonl|sql|proto|md|mdc|html|css|scss|vue|svelte)(?:(?:#L?|:)\d+(?:-L?\d+)?(?:C\d+)?)?$/i;
  const STRICT_NON_TLD_CODE_HOST_RE =
    /^(?:[a-zA-Z0-9_-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|java|kt|swift|c|cc|cpp|cxx|h|hpp|cs|rb|lua|toml|yaml|yml|json|jsonc|jsonl|sql|proto|vue|svelte)(?:(?:#L?|:)\d+(?:-L?\d+)?)?|[a-zA-Z0-9_.-]+\.(?:md|mdc)(?:#L?\d+(?:-L?\d+)?|:\d+(?:-L?\d+)?)|(?:README|CLAUDE|AGENTS|DESIGN|STATE|SKILL|CONTRIBUTING|CHANGELOG|LICENSE)\.(?:md|mdc))$/i;
  const UNSAFE_OR_WEB_SCHEMES = new Set([
    'http',
    'https',
    'javascript',
    'data',
    'vbscript',
    'blob',
    'about',
    'chrome',
    'chrome-extension',
  ]);
  const GOOGLE_WRAPPER_HOST_RE = /^(?:www\.)?google\.(?:com|[a-z]{2,3}(?:\.[a-z]{2})?)$/i;
  const GOOGLE_OUTER_PARAM_RE =
    /&(?:sa|sntz|usg|ust|ved|hl|gl|udm|tbm|sca_esv|source|ei|oq|gs_lp|sclient|bih|biw)=/i;

  function isSafeCustomSchemeUri(rawHref) {
    const s = String(rawHref || '').trim();
    if (!s || /\s/.test(s)) return false;
    const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]{1,31}):\/\/\S+$/);
    if (!m) return false;
    return !UNSAFE_OR_WEB_SCHEMES.has(m[1].toLowerCase());
  }

  function extractGoogleQueryCandidate(u) {
    const rawSearch = String(u.search || '');
    const rawKeyMatch = rawSearch.match(/(?:^\?|&)(?:q|url)=([^]*)$/);
    if (rawKeyMatch) {
      let rest = rawKeyMatch[1];
      const hasLiteralScheme = /^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:\/\//.test(rest);
      const hasEncodedScheme = /^[a-zA-Z][a-zA-Z0-9+.-]{1,31}%3A%2F%2F/i.test(rest);
      if (hasLiteralScheme) {
        const outerIdx = rest.search(GOOGLE_OUTER_PARAM_RE);
        const includeHash = outerIdx === -1 && u.hash ? u.hash : '';
        if (outerIdx !== -1) rest = rest.slice(0, outerIdx);
        const rawFull = `${rest}${includeHash}`;
        try {
          return decodeURIComponent(rawFull).trim();
        } catch {
          return rawFull.trim();
        }
      }
      if (hasEncodedScheme) {
        const ampIdx = rest.indexOf('&');
        const token = ampIdx === -1 ? rest : rest.slice(0, ampIdx);
        try {
          return decodeURIComponent(token).trim();
        } catch {
          return token.trim();
        }
      }
    }
    return (u.searchParams.get('q') || u.searchParams.get('url') || '').trim();
  }

  function classifyInnerLinkCandidate(rawCand) {
    const cand = String(rawCand || '').replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!cand || /\s/.test(cand)) return null;

    if (/^https?:\/\//i.test(cand)) {
      const strippedScheme = cand.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const slashIdx = strippedScheme.indexOf('/');
      const hostPart = slashIdx === -1 ? strippedScheme : strippedScheme.slice(0, slashIdx);
      if (!hostPart.includes('.') && slashIdx !== -1 && CODE_HREF_EXT_RE.test(strippedScheme)) {
        return { target: strippedScheme, kind: 'code' };
      }
      if (slashIdx === -1 && STRICT_NON_TLD_CODE_HOST_RE.test(hostPart)) {
        return { target: strippedScheme, kind: 'code' };
      }
      try {
        const parsed = new URL(cand);
        const hn = parsed.hostname.toLowerCase();
        if (
          !hn ||
          hn.includes('+') ||
          (!hn.includes('.') && hn !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(hn) && !hn.startsWith('['))
        ) {
          return null;
        }
        return { target: cand, kind: 'http' };
      } catch {
        return null;
      }
    }

    if (isSafeCustomSchemeUri(cand)) {
      return { target: cand, kind: 'custom_uri' };
    }

    if (!cand.includes('://') && !cand.startsWith('//') && CODE_HREF_EXT_RE.test(cand)) {
      return { target: cand, kind: 'code' };
    }
    return null;
  }

  function unwrapGoogleWrappedUrl(rawHref) {
    let current = String(rawHref || '').trim();
    if (!/^https?:\/\//i.test(current)) return null;
    let unwrapped = null;

    for (let depth = 0; depth < 3; depth += 1) {
      let u;
      try {
        u = new URL(current);
      } catch {
        break;
      }
      const host = u.hostname.toLowerCase();
      if (GOOGLE_WRAPPER_HOST_RE.test(host) && (u.pathname === '/search' || u.pathname === '/url')) {
        const cand = extractGoogleQueryCandidate(u);
        const classified = classifyInnerLinkCandidate(cand);
        if (!classified) break;
        unwrapped = { target: classified.target, kind: classified.kind };
        if (classified.kind === 'http') {
          current = classified.target;
          continue;
        }
        return unwrapped;
      }
      if (host === 'gemini.google.com') {
        const rawPath = `${u.pathname}${u.hash || ''}`.replace(/^\/+/, '');
        if (!/^(?:app|usage|settings|gems|updates|download|share)(?:\/[a-zA-Z0-9_-]{6,})?\/?$/i.test(rawPath)) {
          let cand = rawPath.replace(/^app\//i, '');
          try { cand = decodeURIComponent(cand); } catch {}
          const classified = classifyInnerLinkCandidate(cand);
          if (classified?.kind === 'code') {
            return { target: classified.target, kind: 'code' };
          }
        }
      }
      break;
    }
    return unwrapped;
  }

  function unwrapMangledWebCodeUrl(rawHref) {
    const res = unwrapGoogleWrappedUrl(rawHref);
    return res?.kind === 'code' ? res.target : '';
  }

  function hasUnclosedFence(md) {
    const lines = String(md || '').split(/\r?\n/);
    let openFenceLen = 0;
    for (const line of lines) {
      if (openFenceLen === 0) {
        const m = line.match(/^[ \t]*(`{3,})([^`]*)$/);
        if (m) openFenceLen = m[1].length;
      } else {
        const m = line.match(/^[ \t]*(`{3,})[ \t]*$/);
        if (m && m[1].length >= openFenceLen) openFenceLen = 0;
      }
    }
    return openFenceLen > 0;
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

    // Append deduplicated Google Search footnote / carousel citation links (skipping mangled local code & custom deep links)
    const linksInMd = new Set();
    const linkRe = /https?:\/\/[^\s)]+/g;
    let m;
    while ((m = linkRe.exec(md)) !== null) linksInMd.add(m[0]);

    const extraSources = [];
    const sourceLinks = container.querySelectorAll(
      'source-footnote a[href^="http"], sources-carousel a[href^="http"], .citation-chip a[href^="http"], [data-test-id*="source"] a[href^="http"]',
    );
    for (const a of sourceLinks) {
      const rawHref = a.getAttribute('href');
      if (!rawHref) continue;
      const unwrapped = unwrapGoogleWrappedUrl(rawHref);
      if (unwrapped?.kind === 'code' || unwrapped?.kind === 'custom_uri') continue;
      const href = unwrapped?.kind === 'http' ? unwrapped.target : rawHref;
      if (linksInMd.has(href)) continue;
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

    const fiveHourHeadingRe =
      /(?:五小时限额|5\s*小时(?:限额|窗口|用量)?|Current\s+usage|5[- ]hour(?:\s+(?:window|limit|limits|usage))?|five[- ]hour(?:\s+(?:window|limit|limits|usage))?|当前用量|当前使用量)\s*[:：]?/i;
    const weeklyHeadingRe =
      /(?:每周限额|每周用量|周限额|Weekly\s+(?:limit|limits|usage))\s*[:：]?/i;
    const footerBoundaryRe =
      /(?:使用\s*AI\s*点数|高级设置|Get\s+\d+x|Upgrade|升级|AI\s+(?:Ultra|points|credits)|advanced\s+settings|learn\s+more)/i;

    const extractSection = (labelRe, stopRes) => {
      const m = cleaned.match(labelRe);
      if (!m) return null;
      const startIdx = m.index + m[0].length;
      let slice = cleaned.slice(startIdx, startIdx + 200);
      for (const stopRe of stopRes) {
        const sm = slice.match(stopRe);
        if (sm && sm.index >= 0) {
          slice = slice.slice(0, sm.index);
        }
      }

      const clampPct = (v) => Math.min(100, Math.max(0, Number(v)));
      const pctNum = '(\\d{1,3}(?:\\.\\d+)?)';
      const usedM = slice.match(
        new RegExp(`(?:已使用|已用)\\s*${pctNum}\\s*%|${pctNum}\\s*%\\s*(?:used|已使用|已用)|\\bused\\s*${pctNum}\\s*%`, 'i'),
      );
      const remM = slice.match(
        new RegExp(`(?:剩余|还剩|可用)\\s*${pctNum}\\s*%|${pctNum}\\s*%\\s*(?:remaining|left|剩余|还剩)`, 'i'),
      );
      const bareM = (!usedM && !remM) ? slice.match(/(\d{1,3}(?:\.\d+)?)\s*%/) : null;

      let usedPct = usedM ? clampPct(usedM[1] ?? usedM[2] ?? usedM[3]) : null;
      let remPct = remM ? clampPct(remM[1] ?? remM[2]) : null;
      let remainingSource = 'unavailable';
      if (remPct !== null) {
        remainingSource = 'displayed';
        if (usedPct === null) usedPct = Math.round(Math.max(0, 100 - remPct) * 100) / 100;
      } else if (usedPct !== null) {
        remPct = Math.round(Math.max(0, 100 - usedPct) * 100) / 100;
        remainingSource = '100_minus_displayed_used_percent';
      } else if (bareM) {
        usedPct = clampPct(bareM[1]);
        remPct = Math.round(Math.max(0, 100 - usedPct) * 100) / 100;
        remainingSource = 'inferred_from_bare_percent';
      }

      if (usedPct === null && remPct === null) return null;

      const resetM = slice.match(
        /(?:重置时间\s*[:：]?|恢复时间\s*[:：]?|Reset\s+time\s*:?|Resets?\s*(?:at|on|in|:)?)\s*([^%\n]{2,60}?)(?=\s+(?:已使用|已用|剩余|还剩|可用|\d{1,3}(?:\.\d+)?\s*%|Get\s|Upgrade|升级|使用\s*AI|高级设置|Updated)|$)/i,
      );
      const resetDisplay = resetM ? normText(resetM[1]) : '';
      const rawResetHint = resetM ? normText(resetM[0]) : '';

      return {
        status: 'ready',
        used_percent: usedPct,
        remaining_percent: remPct,
        remaining_source: remainingSource,
        ...(rawResetHint ? { reset_hint: rawResetHint } : {}),
        ...(resetDisplay ? { reset_display: resetDisplay } : {}),
      };
    };

    const curSec = extractSection(fiveHourHeadingRe, [weeklyHeadingRe, footerBoundaryRe]);
    const wkSec = extractSection(weeklyHeadingRe, [fiveHourHeadingRe, footerBoundaryRe]);
    const found = Boolean(curSec || wkSec);

    return {
      ok: true,
      found,
      five_hour: curSec || { status: 'unavailable' },
      weekly: wkSec || { status: 'unavailable' },
      fetchedAt: new Date().toISOString(),
    };
  }

  async function openSettingsAndScrapeUsage({ stepSleepMs = 600, maxPolls = 12, bootTimeoutMs = 5000 } = {}) {
    const readBodyText = () => document.body?.innerText || document.body?.textContent || '';
    const currentPathname = () =>
      (typeof location !== 'undefined' && typeof location.pathname === 'string') ? location.pathname : '';
    const isUsageRoute = () => /^\/usage\b/i.test(currentPathname());
    const attachRouteDiag = (res) => {
      if (res.found) return res;
      const path = currentPathname();
      return path ? { ...res, page_path: path } : res;
    };

    const inlineFirst = scrapeUsageFromText(readBodyText());
    if (inlineFirst.found) return inlineFirst;

    // Direct /usage route: wait for Angular SPA to render async quota sections without clicking away.
    if (isUsageRoute()) {
      for (let i = 0; i < maxPolls; i += 1) {
        await sleep(Math.min(450, stepSleepMs));
        const parsed = scrapeUsageFromText(readBodyText());
        if (parsed.found) return parsed;
        if (!isUsageRoute()) break;
      }
      if (isUsageRoute()) {
        return attachRouteDiag(scrapeUsageFromText(readBodyText()));
      }
    }

    const settingsPatterns = [/Settings\s*(?:&|and)?\s*help/i, /^Settings$/i, /设置[和与及]帮助/, /^设置$/];
    const menuPatterns = [/Main\s+menu/i, /Expand\s+menu/i, /Toggle\s+navigation/i, /主菜单/, /展开菜单/];
    const usagePatterns = [/Usage\s+limits?/i, /^Usage$/i, /用量限额/, /用量限制/, /使用限额/, /使用限制/, /^用量$/];

    const findControlByPatterns = (patterns) => {
      const interactive = document.querySelectorAll(
        'button, a, [role="menuitem"], [role="button"], [role="listitem"], mat-list-item, [tabindex="0"]',
      );
      const candidates = interactive.length > 0
        ? interactive
        : document.querySelectorAll('span, div');
      for (const el of candidates) {
        if (!isCssVisible(el)) continue;
        const clone = el.cloneNode(true);
        clone.querySelectorAll?.('mat-icon, svg, .mat-icon').forEach((n) => n.remove());
        const txt = normText(clone.textContent);
        const aria = normText(
          el.getAttribute?.('aria-label') || el.getAttribute?.('mattooltip') || el.getAttribute?.('title') || '',
        );
        if ((txt.length + aria.length) > 120) continue;
        if (patterns.some((re) => (txt && re.test(txt)) || (aria && re.test(aria)))) {
          return el.closest?.('button, a, [role="menuitem"], [role="button"], [role="listitem"], mat-list-item') || el;
        }
      }
      return null;
    };

    const clickByPatterns = (patterns) => {
      const target = findControlByPatterns(patterns);
      if (!target) return false;
      dispatchRealClick(target);
      return true;
    };

    if (bootTimeoutMs > 0) {
      const bootDeadline = Date.now() + bootTimeoutMs;
      while (
        Date.now() < bootDeadline &&
        !findEditor() &&
        !findControlByPatterns(settingsPatterns) &&
        !findControlByPatterns(menuPatterns)
      ) {
        await sleep(Math.min(150, Math.max(20, stepSleepMs)));
      }
    }

    const settingsHit = clickByPatterns(settingsPatterns);
    if (!settingsHit) {
      clickByPatterns(menuPatterns);
      await sleep(stepSleepMs);
      clickByPatterns(settingsPatterns);
    }
    await sleep(stepSleepMs);
    if (!clickByPatterns(usagePatterns)) {
      await sleep(Math.min(400, stepSleepMs));
      clickByPatterns(usagePatterns);
    }

    for (let i = 0; i < maxPolls; i += 1) {
      await sleep(Math.min(450, stepSleepMs));
      const parsed = scrapeUsageFromText(readBodyText());
      if (parsed.found) return parsed;
    }

    return attachRouteDiag(scrapeUsageFromText(readBodyText()));
  }

  /* -------------------------------------- Turn Execution */

  function parseConvIdFromHref(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const m = rawUrl.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
    if (m && !/^(?:settings|usage|download|gems|updates|share)$/i.test(m[1])) {
      return m[1];
    }
    return null;
  }

  function extractCleanUserQueryText(userNode) {
    if (!userNode) return '';
    const target = userNode.querySelector?.('.query-text, .user-query-text') || userNode;
    const clone = target.cloneNode(true);
    clone.querySelectorAll?.('button, mat-icon, svg, script, style, .visually-hidden, .cdk-visually-hidden').forEach((n) => n.remove());
    return normText(String(clone.innerText || clone.textContent || '').replace(/^(?:你说|You said)\s*/i, ''));
  }

  function findNewResponseContainer(beforeRespCount, lastBeforeResp = null) {
    const resps = getResponseContainers();
    if (resps.length === 0) return null;
    const latest = resps[resps.length - 1];
    if (
      lastBeforeResp &&
      (latest === lastBeforeResp || lastBeforeResp.contains?.(latest) || latest.contains?.(lastBeforeResp))
    ) {
      return null;
    }
    if (resps.length > beforeRespCount || latest !== lastBeforeResp) {
      return latest;
    }
    return null;
  }

  function inspectPromptSubmission(beforeUserCount, promptText, { lastBeforeUserNode = null } = {}) {
    const queries = getUserQueryNodes();
    if (queries.length <= beforeUserCount) {
      return { hasNewQuery: false, matched: false, foreign: false, userCount: queries.length };
    }
    const latestNode = queries[queries.length - 1];
    if (
      lastBeforeUserNode &&
      (latestNode === lastBeforeUserNode || lastBeforeUserNode.contains?.(latestNode) || latestNode.contains?.(lastBeforeUserNode))
    ) {
      return { hasNewQuery: false, matched: false, foreign: false, userCount: queries.length };
    }
    const latest = extractCleanUserQueryText(latestNode);
    const compactLatest = latest.replace(/\s+/g, '').toLowerCase();
    if (!compactLatest) {
      return { hasNewQuery: true, matched: true, foreign: false, userCount: queries.length };
    }
    const rawPrompt = String(promptText || '');
    const marker = (rawPrompt.trimStart().match(/^\[(gwa:[a-f0-9]{6,32})\]/i) || [])[1]?.toLowerCase() || '';
    if (marker) {
      if (compactLatest.includes(marker)) {
        return { hasNewQuery: true, matched: true, foreign: false, marker, userCount: queries.length };
      }
      if (/gwa:[a-f0-9]{6,32}/i.test(compactLatest)) {
        return { hasNewQuery: true, matched: false, foreign: true, reason: 'foreign_marker', marker, userCount: queries.length, latest };
      }
    }
    const compactPrompt = rawPrompt.replace(/\s+/g, '').toLowerCase();
    const head = compactPrompt.slice(0, 24);
    const tail = compactPrompt.slice(-24);
    if (
      (head.length >= 4 && compactLatest.includes(head)) ||
      (tail.length >= 4 && compactLatest.includes(tail)) ||
      (compactPrompt && compactPrompt.includes(compactLatest.slice(0, 24)))
    ) {
      return { hasNewQuery: true, matched: true, foreign: false, marker, userCount: queries.length };
    }
    if (compactLatest.length >= 8) {
      return { hasNewQuery: true, matched: false, foreign: true, reason: 'text_mismatch', marker, userCount: queries.length, latest };
    }
    return { hasNewQuery: true, matched: true, foreign: false, marker, userCount: queries.length };
  }

  async function runTurn(payload) {
    const {
      turnId,
      sessionId,
      text,
      images = [],
      mode = 'task',
      model = 'default',
      thinkingLevel = '',
      chipAppName = '',
      newChat = false,
      conversationUrl = null,
      pasteWaitMs = 350,
      editorWaitMs = 12000,
      imagePreviewWaitMs = 3000,
      imageUploadTimeoutMs = 15000,
      resendAfterMs,
      maxUnclosedFenceWaitMs = 8000,
      settleMs = 4000,
      chromeSettleMs = DEFAULT_CHROME_SETTLE_MS,
      finishedChromeGraceMs = DEFAULT_FINISHED_CHROME_GRACE_MS,
      subagentHandoffGraceMs = DEFAULT_SUBAGENT_HANDOFF_GRACE_MS,
      ackTimeoutMs = 6000,
      sendWaitMs = 5000,
      idleWaitMs = 20000,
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
      tick: null,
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
      // A replacement turn must wait until the previous answer stops, or Gemini opens its
      // "cancel generating?" dialog and the new prompt lands mid-answer.
      const idle = await waitForComposerIdle({ timeoutMs: idleWaitMs, pollMs: 200 });
      if (state.cancelled) return;
      if (!idle.ok) {
        emitTurnError(
          'ERR_COMPOSER_BUSY',
          'The previous Gemini Web answer is still generating; the new prompt was not submitted.',
        );
        return;
      }

      let editor = findEditor();
      if (!editor && editorWaitMs > 0) {
        const editorDeadline = Date.now() + editorWaitMs;
        while (!editor && !state.cancelled && Date.now() < editorDeadline) {
          await sleep(Math.min(150, Math.max(10, editorDeadline - Date.now())));
          editor = findEditor();
        }
      }
      if (state.cancelled) return;
      if (!editor) {
        emitTurnError(
          'ERR_NO_EDITOR',
          'Gemini Web composer not found. Sign into https://gemini.google.com/app in the managed browser.',
        );
        return;
      }

      const baselineConvId = parseConvIdFromHref(location.href);
      let boundConvId = newChat ? null : (parseConvIdFromHref(conversationUrl || '') || baselineConvId);

      const beforeResps = getResponseContainers();
      const beforeRespCount = beforeResps.length;
      const lastBeforeResp = beforeRespCount ? beforeResps[beforeRespCount - 1] : null;
      const beforeUserNodes = getUserQueryNodes();
      const beforeUserCount = beforeUserNodes.length;
      const lastBeforeUserNode = beforeUserCount ? beforeUserNodes[beforeUserCount - 1] : null;

      // Switch Chat/Task mode on fresh landing page only when paired pills exist and target pill is inactive
      if (beforeUserCount === 0 && (mode === 'task' || mode === 'plan' || mode === 'chat')) {
        await ensureChatOrTaskMode(mode === 'chat' ? 'chat' : 'task');
      }

      if ((model && model !== 'default') || thinkingLevel) {
        // Model-switch outcome is surfaced to the user as a leading note in the
        // prompt itself (daemon prepends it); a missing model no longer fails
        // silently -- the requested model label travels with the turn.
        const modelOutcome = await switchModelIfNeeded(model, thinkingLevel);
        if (modelOutcome && modelOutcome.ok === false && !state.cancelled) {
          const reason = modelOutcome.reason || 'model_switch_failed';
          const available = Array.isArray(modelOutcome.availableModels) && modelOutcome.availableModels.length > 0
            ? modelOutcome.availableModels.join(', ')
            : 'unknown';
          emitEvent({
            type: 'TURN_WARNING',
            turnId,
            code: 'MODEL_NOT_SWITCHED',
            detail: `Model "${model}" could not be selected (${reason}). Continuing with ${modelOutcome.activeModel || 'current model'}. Available: ${available}`,
          });
        }
      }
      if (state.cancelled) return;

      // Switching mode or closing the model menu overlay can re-mount rich-textarea or move focus to body.
      editor = findEditor() || editor;
      clearEditor(editor);
      if (Array.isArray(images) && images.length > 0) {
        await attachImages(editor, images, {
          previewWaitMs: imagePreviewWaitMs,
          uploadTimeoutMs: imageUploadTimeoutMs,
        });
      }
      if (state.cancelled) return;
      if (chipAppName) {
        await injectChipIfRequested(editor, chipAppName);
      }
      await insertText(editor, text, { pasteWaitMs });
      if (text && !(editor.innerText ?? editor.textContent ?? '').trim()) {
        emitTurnError('ERR_INPUT_FAILED', 'Could not enter the prompt into the Gemini Web composer.');
        return;
      }
      await sleep(60);
      if (state.cancelled) return;

      const triggerSubmit = () => {
        const sendBtn = findSendButton();
        if (sendBtn) {
          dispatchRealClick(sendBtn);
          return true;
        }
        return false;
      };
      const nudgeComposerInput = () => {
        const target = editor.querySelector?.('p') || editor;
        removeQuillBlankClass(editor);
        try {
          target.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'insertText',
            data: text,
          }));
          target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true, composed: true }));
        } catch {}
      };
      const dispatchEnterSubmit = () => {
        const enterTarget = editor.querySelector?.('p') || editor;
        const enterOpts = {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        };
        try { enterTarget.dispatchEvent(new KeyboardEvent('keydown', enterOpts)); } catch {}
        try { enterTarget.dispatchEvent(new KeyboardEvent('keypress', enterOpts)); } catch {}
        try { enterTarget.dispatchEvent(new KeyboardEvent('keyup', enterOpts)); } catch {}
      };

      let sent = false;
      let pollAttempts = 0;
      const sendDeadline = Date.now() + sendWaitMs;
      while (Date.now() < sendDeadline && !state.cancelled) {
        if (triggerSubmit()) {
          sent = true;
          break;
        }
        pollAttempts += 1;
        if (pollAttempts % 3 === 0 && (editor.innerText ?? editor.textContent ?? '').trim().length > 0) {
          nudgeComposerInput();
        }
        await sleep(100);
      }
      if (!sent && !state.cancelled) {
        dispatchEnterSubmit();
      }

      // Wait for submission acknowledgment, auto-resend once if first click was dropped, & prevent foreign chat crosstalk
      const submitStartedAt = Date.now();
      const effectiveResendAfterMs = resendAfterMs !== undefined
        ? Number(resendAfterMs)
        : (ackTimeoutMs >= 500 ? Math.min(2500, Math.floor(ackTimeoutMs * 0.5)) : Infinity);
      let resendTried = false;
      let acceptedSubmission = false;
      const ackDeadline = submitStartedAt + ackTimeoutMs;

      const formatForeignDiag = (sub) => {
        const snippet = String(sub.latest || '').replace(/\s+/g, ' ').slice(0, 80);
        return ` [diag: reason=${sub.reason || 'unknown'}, beforeUsers=${beforeUserCount}, users=${sub.userCount ?? '?'}, marker=${sub.marker || 'none'}, latest=${JSON.stringify(snippet)}]`;
      };

      while (Date.now() < ackDeadline && !state.cancelled) {
        const sub = inspectPromptSubmission(beforeUserCount, text, { lastBeforeUserNode });
        if (sub.foreign) {
          emitTurnError(
            'ERR_FOREIGN_CONVERSATION',
            `Detected another conversation rendered in this tab; aborted to prevent session crosstalk.${formatForeignDiag(sub)}`,
          );
          return;
        }
        if (isStopButtonVisible() || Boolean(findNewResponseContainer(beforeRespCount, lastBeforeResp)) || sub.matched) {
          acceptedSubmission = true;
          break;
        }
        const earlyErr = detectComposerOrPageError(null);
        if (earlyErr) {
          emitTurnError(earlyErr.code, earlyErr.detail);
          return;
        }
        if (!resendTried && Date.now() - submitStartedAt >= effectiveResendAfterMs) {
          resendTried = true;
          if ((editor.innerText ?? editor.textContent ?? '').trim().length > 0) {
            editor.focus?.();
            nudgeComposerInput();
            await sleep(30);
            if (!triggerSubmit()) {
              dispatchEnterSubmit();
            }
          }
        }
        await sleep(120);
      }

      if (state.cancelled) return;
      if (!acceptedSubmission) {
        const sub = inspectPromptSubmission(beforeUserCount, text, { lastBeforeUserNode });
        if (sub.foreign) {
          emitTurnError(
            'ERR_FOREIGN_CONVERSATION',
            `Detected another conversation rendered in this tab; aborted to prevent session crosstalk.${formatForeignDiag(sub)}`,
          );
          return;
        }
        acceptedSubmission = isStopButtonVisible() || Boolean(findNewResponseContainer(beforeRespCount, lastBeforeResp)) || sub.matched;
      }
      if (!acceptedSubmission) {
        const pageErr = detectComposerOrPageError(null);
        const rawCandidates = findSendButtonCandidates();
        const diag = pageErr
          ? ''
          : ` [diag: sent=${sent}, editorChars=${(editor.innerText ?? editor.textContent ?? '').trim().length}, sendBtns=${rawCandidates.length}, disabled=${rawCandidates.map((b) => isSendButtonDisabled(b)).join('/') || 'none'}, hidden=${Boolean(document.hidden)}, focus=${Boolean(document.hasFocus?.())}]`;
        emitTurnError(
          pageErr?.code || 'ERR_SEND_FAILED',
          `${pageErr?.detail || 'Gemini Web did not accept the submitted prompt (Send button stayed disabled or ignored).'}${diag}`,
        );
        return;
      }

      const postSubmitConvId = parseConvIdFromHref(location.href);
      if (!boundConvId && postSubmitConvId && (!newChat || postSubmitConvId !== baselineConvId)) {
        boundConvId = postSubmitConvId;
      }
      emitEvent({ type: 'TURN_STAGE', turnId, stage: 'submitted', url: location.href });

      const startedAt = Date.now();
      let targetResp = null;
      let lastStreamed = '';
      let lastRaw = '';
      let lastThought = '';
      let lastReportedCard = '';
      let lastChangeAt = Date.now();
      let seenActivity = false;
      let committedPrefix = '';
      let subagentTerminalAt = 0;
      const expandedThoughtBtns = new WeakSet();

      const finalText = await new Promise((resolveTurn, rejectTurn) => {
        let finished = false;
        let timer = 0;
        let observer = null;

        const finish = (err, val) => {
          if (finished) return;
          finished = true;
          state.tick = null;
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

          const curConvId = parseConvIdFromHref(location.href);
          if (!boundConvId && curConvId && (!newChat || curConvId !== baselineConvId)) {
            boundConvId = curConvId;
          }
          if (boundConvId && curConvId && curConvId !== boundConvId) {
            finish(Object.assign(
              new Error(`Tab switched from conversation ${boundConvId} to ${curConvId} mid-turn; aborted to prevent crosstalk.`),
              { code: 'ERR_TAB_NAVIGATED' },
            ));
            return;
          }

          const latestNewResp = findNewResponseContainer(beforeRespCount, lastBeforeResp);
          if (!targetResp || !targetResp.isConnected) {
            if (latestNewResp) {
              targetResp = latestNewResp;
              subagentTerminalAt = 0;
              seenActivity = true;
            }
          } else if (latestNewResp && latestNewResp !== targetResp) {
            const priorText = (lastStreamed || lastRaw || '').trim();
            if (priorText) {
              committedPrefix = `${priorText}\n\n`;
            }
            targetResp = latestNewResp;
            lastThought = '';
            subagentTerminalAt = 0;
            lastChangeAt = Date.now();
            seenActivity = true;
          }

          const stopVis = isStopButtonVisible();
          const pendingCard = describeConfirmationCards();
          const pendingCards = Boolean(pendingCard);
          const spinning = hasActiveToolOrThinkingSpinner(targetResp);
          const subagentStatus = inspectSubagentStatus(targetResp);
          if (subagentStatus.present && subagentStatus.terminal) {
            if (!subagentTerminalAt) subagentTerminalAt = Date.now();
          } else {
            subagentTerminalAt = 0;
          }
          if (stopVis || pendingCards || spinning || subagentStatus.present) seenActivity = true;

          // Report each card once. The daemon asks the ACP host; the click arrives as a command.
          if (pendingCard && pendingCard.fingerprint !== lastReportedCard) {
            lastReportedCard = pendingCard.fingerprint;
            emitEvent({
              type: 'APPROVAL_REQUEST',
              turnId,
              fingerprint: pendingCard.fingerprint,
              label: pendingCard.allowLabel,
              text: pendingCard.text,
            });
          } else if (!pendingCard) {
            if (lastReportedCard) {
              emitEvent({
                type: 'APPROVAL_CARD_CLEARED',
                turnId,
                fingerprint: lastReportedCard,
              });
            }
            lastReportedCard = '';
          }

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
              const update = computeThoughtUpdate(lastThought, thought);
              lastThought = thought;
              lastChangeAt = Date.now();
              if (update.delta) {
                emitEvent({
                  type: 'THOUGHT_DELTA',
                  turnId,
                  delta: update.delta,
                  fullThought: thought,
                  replace: update.replace,
                });
              }
            }

            const stageRaw = extractResponseMarkdown(targetResp);
            const raw = stageRaw ? `${committedPrefix}${stageRaw}` : committedPrefix.trimEnd();
            if (raw && raw !== lastRaw) {
              lastRaw = raw;
              state.lastRaw = raw;
              lastChangeAt = Date.now();
            }
            const stageSafeMd = holdBackStreamingMarkdown(stageRaw, stopVis);
            const safeMd = stageSafeMd ? `${committedPrefix}${stageSafeMd}` : '';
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
          const fenceHold = hasUnclosedFence(lastRaw) && idleMs < Math.max(settleMs, maxUnclosedFenceWaitMs);
          const bodySpinning = hasActiveToolOrThinkingSpinner(targetResp, { ignoreThoughtShimmer: true });
          const hasFooterChrome = hasFinishedAnswerChrome(targetResp);
          const subagentHandoffHold = subagentStatus.present && subagentStatus.terminal && !hasFooterChrome &&
            subagentTerminalAt > 0 && (Date.now() - subagentTerminalAt) < subagentHandoffGraceMs;
          const subagentHold = subagentStatus.running || subagentHandoffHold;
          const baseReady = !stopVis && !pendingCards && !subagentHold && (seenActivity || elapsed > 4000) && Boolean(lastRaw) && !fenceHold;
          // The evaluation chrome is the real evidence that the answer ended, paired with a brief
          // DOM-quiet flush window and no active body spinner (ignoring only collapsed thought shimmer).
          const chromeSettled = baseReady && !bodySpinning && hasFooterChrome && idleMs >= Math.min(settleMs, chromeSettleMs);
          const idleSettled = baseReady && !spinning && idleMs >= settleMs && idleMs >= finishedChromeGraceMs;
          const settled = chromeSettled || idleSettled;
          if (settled) {
            const finalStage = extractResponseMarkdown(targetResp);
            const finalCombined = finalStage ? `${committedPrefix}${finalStage}` : (committedPrefix.trimEnd() || lastRaw);
            finish(null, finalCombined);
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

        state.tick = checkProgress;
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

  function cleanImportedPromptText(rawPrompt) {
    let text = String(rawPrompt || '').trim();
    text = text.replace(/^\[gwa:[a-f0-9]{6,32}\]\s*/i, '').trim();
    const userReqMatch = text.match(/<user_request>([\s\S]*?)<\/user_request>/i);
    if (userReqMatch && userReqMatch[1].trim()) {
      return userReqMatch[1].trim();
    }
    return text;
  }

  function cleanImportedReplyText(rawReply) {
    const text = String(rawReply || '');
    if (!text.includes('gwa_mcp_call')) return text.trim();
    return text
      .replace(/```(?:json)?\s*\{[\s\S]*?"gwa_mcp_call"[\s\S]*?```/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isIntermediateHarnessPrompt(promptText) {
    const p = String(promptText || '').trim();
    return (
      p.startsWith('[Local WebCodex Tool Results]') ||
      p.startsWith('[Local Tool Protocol Error]') ||
      p.startsWith('[Tool Step Budget Reached') ||
      p.includes('[Context Window Rollover Handoff')
    );
  }

  function isNodeBeforeInDom(a, b) {
    if (!a || !b || a === b) return null;
    if (typeof a.compareDocumentPosition === 'function') {
      const pos = a.compareDocumentPosition(b);
      if (pos & 4) return true;
      if (pos & 2) return false;
      return null;
    }
    if (!a.parentElement || !b.parentElement) return null;
    const chainA = [];
    for (let cur = a; cur; cur = cur.parentElement) chainA.push(cur);
    const setA = new Set(chainA);
    const chainB = [];
    for (let cur = b; cur; cur = cur.parentElement) chainB.push(cur);
    let lca = null;
    for (const node of chainB) {
      if (setA.has(node)) {
        lca = node;
        break;
      }
    }
    if (!lca || !Array.isArray(lca.childNodes)) return null;
    const idxA = chainA.indexOf(lca);
    const idxB = chainB.indexOf(lca);
    if (idxA === 0) return true;
    if (idxB === 0) return false;
    const childA = chainA[idxA - 1];
    const childB = chainB[idxB - 1];
    const posA = lca.childNodes.indexOf(childA);
    const posB = lca.childNodes.indexOf(childB);
    if (posA < 0 || posB < 0) return null;
    return posA < posB;
  }

  function isManualTurnInProgress(entry) {
    if (!entry) return false;
    const stopVis = isStopButtonVisible();
    const respNodes = Array.isArray(entry.respNodes) ? entry.respNodes : [];
    const lastResp = respNodes.length ? respNodes[respNodes.length - 1] : null;
    const subagentStatus = inspectSubagentStatus(lastResp);
    const spinning = lastResp
      ? hasActiveToolOrThinkingSpinner(lastResp)
      : (stopVis || hasActiveToolOrThinkingSpinner(null));
    const hasReply = Boolean(String(entry.reply || '').trim());
    const hasFooter = lastResp ? hasFinishedAnswerChrome(lastResp) : false;

    if (stopVis || subagentStatus.running) return true;
    if (spinning && !hasFooter) return true;
    if (!hasReply && !hasFooter) {
      if (respNodes.length === 0) return true;
      if (subagentStatus.present) return true;
      if (lastResp && extractThinkingText(lastResp)) return true;
    }
    return false;
  }

  function scrapeManualTurnsWithStatus(afterMarker, options = {}) {
    const cleanPulledHistory = Boolean(options && options.cleanPulledHistory);
    const queries = getUserQueryNodes();
    const resps = getResponseContainers();
    const canOrderByDom = queries.length > 0 && resps.length > 0 && isNodeBeforeInDom(queries[0], resps[0]) !== null;
    const pairs = [];

    if (canOrderByDom) {
      for (let i = 0; i < queries.length; i += 1) {
        const q = queries[i];
        const nextQ = queries[i + 1] || null;
        const p = extractCleanUserQueryText(q);
        if (!p) continue;
        const matchedResps = resps.filter((r) => (
          isNodeBeforeInDom(q, r) === true &&
          (!nextQ || isNodeBeforeInDom(r, nextQ) === true)
        ));
        const r = matchedResps
          .map((node) => extractResponseMarkdown(node))
          .filter(Boolean)
          .join('\n\n');
        pairs.push({ prompt: p, reply: r, respNodes: matchedResps });
      }
    } else {
      const count = Math.max(queries.length, resps.length);
      for (let i = 0; i < count; i += 1) {
        const p = queries[i] ? extractCleanUserQueryText(queries[i]) : '';
        const respNode = resps[i] || null;
        const r = respNode ? extractResponseMarkdown(respNode) : '';
        if (p) pairs.push({ prompt: p, reply: r, respNodes: respNode ? [respNode] : [] });
      }
    }

    const lastOverall = pairs.length > 0 ? pairs[pairs.length - 1] : null;
    let candidates = [];
    if (!afterMarker) {
      if (!cleanPulledHistory) {
        candidates = pairs;
      } else {
        candidates = pairs
          .filter((item) => !isIntermediateHarnessPrompt(item.prompt))
          .map((item) => ({
            ...item,
            prompt: cleanImportedPromptText(item.prompt),
            reply: cleanImportedReplyText(item.reply),
          }))
          .filter((item) => Boolean(item.prompt));
      }
    } else {
      let anchorIdx = -1;
      for (let i = pairs.length - 1; i >= 0; i -= 1) {
        if (pairs[i].prompt.includes(afterMarker)) {
          anchorIdx = i;
          break;
        }
      }
      if (anchorIdx >= 0) {
        candidates = pairs.slice(anchorIdx + 1).filter(
          (item) => !isIntermediateHarnessPrompt(item.prompt) && !item.prompt.includes('[gwa:'),
        );
      }
    }

    let inProgress = false;
    let pendingPrompt = null;
    if (candidates.length > 0) {
      const tail = candidates[candidates.length - 1];
      const isTailOfConversation = tail === lastOverall || (lastOverall && tail.respNodes === lastOverall.respNodes);
      if (isTailOfConversation && isManualTurnInProgress(tail)) {
        inProgress = true;
        pendingPrompt = tail.prompt;
        candidates = candidates.slice(0, -1);
      }
    }

    return {
      turns: candidates.map(({ prompt, reply }) => ({ prompt, reply })),
      inProgress,
      pendingPrompt,
    };
  }

  function scrapeManualTurns(afterMarker, options = {}) {
    return scrapeManualTurnsWithStatus(afterMarker, options).turns;
  }

  function scrapeSidebarRecentConversations({ limit = 20 } = {}) {
    const maxItems = Math.max(1, Math.min(Number(limit) || 20, 50));
    const anchors = document.querySelectorAll(
      'conversations-list a[href*="/app/"], bard-sidenav a[href*="/app/"], mat-sidenav a[href*="/app/"], nav a[href*="/app/"], aside a[href*="/app/"], a[data-test-id*="conversation"][href*="/app/"]',
    );
    const seen = new Set();
    const items = [];
    for (const el of anchors) {
      const href = el.getAttribute?.('href') || el.href || '';
      const convId = parseConvIdFromHref(href);
      if (!convId || seen.has(convId)) continue;
      seen.add(convId);
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.('mat-icon, svg, button, .visually-hidden, .cdk-visually-hidden').forEach((n) => n.remove());
      const title = normText(clone.textContent || el.getAttribute?.('aria-label') || el.getAttribute?.('title') || '') || convId;
      items.push({
        conversationId: convId,
        conversationUrl: ['https:', '', 'gemini.google.com', 'app', convId].join('/'),
        title,
      });
      if (items.length >= maxItems) break;
    }
    return items;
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

      if (msg.type === 'GWA_TICK_TURN') {
        const running = Boolean(activeTurn && !activeTurn.cancelled && (!msg.turnId || activeTurn.turnId === msg.turnId));
        if (running) {
          try { activeTurn.tick?.(); } catch {}
        }
        sendResponse({ ok: true, running });
        return false;
      }

      if (msg.type === 'GWA_RUN_TURN') {
        sendResponse({ ok: true });
        void runTurn(msg.payload || {});
        return false;
      }

      if (msg.type === 'GWA_APPROVE_CARD' || msg.type === 'GWA_REJECT_CARD') {
        if (!activeTurn || !msg.turnId || activeTurn.turnId !== msg.turnId) {
          sendResponse({ clicked: false, reason: 'turn_changed' });
          return false;
        }
        sendResponse(clickConfirmationCard({
          allow: msg.type === 'GWA_APPROVE_CARD' && msg.allow !== false,
          fingerprint: msg.fingerprint || '',
        }));
        return false;
      }

      if (msg.type === 'GWA_STOP_TURN') {
        if (activeTurn) activeTurn.cancel();
        let clickedStop = false;
        const stopBtn = findStopButton();
        if (stopBtn) {
          dispatchRealClick(stopBtn);
          clickedStop = true;
        }
        // Confirm Gemini's "cancel generating?" dialog when stopping explicitly, and report only
        // after the page leaves the generating state so a steering prompt can submit immediately.
        waitForComposerIdle({ timeoutMs: 8000, pollMs: 150, confirmCancel: true })
          .then((idle) => sendResponse({ ok: true, clickedStop, settled: idle.ok, reason: idle.reason }))
          .catch(() => sendResponse({ ok: true, clickedStop, settled: false }));
        return true;
      }

      if (msg.type === 'GWA_LIST_MODELS') {
        const mergedOpts = { ...(msg.options || {}), ...(msg.mode ? { mode: msg.mode } : {}) };
        listModels(mergedOpts)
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
        const scraped = scrapeManualTurnsWithStatus(msg.afterMarker || null, {
          cleanPulledHistory: Boolean(msg.cleanPulledHistory),
        });
        sendResponse({
          ok: true,
          windowTitle: document.title || null,
          conversationUrl: location.href || null,
          turns: scraped.turns,
          inProgress: scraped.inProgress,
          pendingPrompt: scraped.pendingPrompt,
        });
        return false;
      }

      if (msg.type === 'GWA_LIST_RECENT_CONVERSATIONS') {
        sendResponse({
          ok: true,
          conversations: scrapeSidebarRecentConversations({ limit: msg.limit }),
        });
        return false;
      }

      return false;
    });
  }

  root.GeminiWebAcpDOM = {
    findEditor,
    findChatModeButtons,
    isModePillActive,
    ensureChatOrTaskMode,
    getDomStatus,
    getTurnState,
    isStopButtonVisible,
    hasFinishedAnswerChrome,
    hasPendingCancelDialog,
    dismissCancelDialog,
    confirmCancelDialog,
    waitForComposerIdle,
    ensureKeepalivePort,
    getActiveModelLabel,
    getActiveThinkingLevel,
    canonicalModelFamily,
    modelMatches,
    listModels,
    switchModelIfNeeded,
    switchThinkingLevel,
    base64ToFile,
    countAttachmentPreviews,
    hasUploadSpinner,
    attachImages,
    isSafeCustomSchemeUri,
    unwrapGoogleWrappedUrl,
    unwrapMangledWebCodeUrl,
    hasUnclosedFence,
    extractTableMarkdown,
    domToMarkdown,
    extractResponseMarkdown,
    extractThinkingText,
    computeThoughtUpdate,
    describeConfirmationCards,
    clickConfirmationCard,
    autoExpandThoughtsIfCollapsed,
    holdBackStreamingMarkdown,
    computeMarkdownDelta,
    detectComposerOrPageError,
    getUserQueryNodes,
    getResponseContainers,
    scrapeUsageFromText,
    openSettingsAndScrapeUsage,
    scrapeManualTurns,
    scrapeManualTurnsWithStatus,
    scrapeSidebarRecentConversations,
    runTurn,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
