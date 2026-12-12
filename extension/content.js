/*
 * gemini-web-acp —— Content Script DOM Engine
 * -----------------------------------------------------------------
 * Combines:
 *   1. Gemini 4 model switcher (auto-switches Periodic Table "Full table" -> "List view") & Chat/Task mode toggle
 *   2. Unfocused background-tab prompt injection (execCommand + ClipboardEvent('paste') fallback)
 *   3. Optional @CustomApp mention chip injection for native cloud MCP mode
 *   4. Clean Markdown + Thought streaming delta extraction with incomplete code-fence & table-row holdback
 *   5. Incremental manual-turn readback (`GWA_SYNC_TURNS`) for `/sync`
 */
(function (root) {
  'use strict';

  if (root.__GWA_CONTENT_BOOTED__) return;
  root.__GWA_CONTENT_BOOTED__ = true;

  let boundSessionId = null;
  let activeTurn = null;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function normText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function isCssVisible(el) {
    if (!el || !el.isConnected) return false;
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      const st = window.getComputedStyle(cur);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0' || cur.hidden) {
        return false;
      }
    }
    return true;
  }

  function emitEvent(event) {
    try {
      chrome.runtime.sendMessage({
        type: 'GWA_EVENT',
        sessionId: boundSessionId,
        event: { ...event, sessionId: event.sessionId || boundSessionId },
      }).catch(() => {});
    } catch {}
  }

  function dispatchRealClick(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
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

  function findEditor() {
    const selectors = [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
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
    return Boolean(
      el.querySelector('.stop-icon, mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop_circle"]'),
    );
  }

  function isStopButtonVisible() {
    const list = document.querySelectorAll(
      'button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop, .stop-icon, button.send-button',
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
      'button[data-test-id="send-button"]',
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

  /* -------------------------------------- Chat/Task Mode & Model Menu */

  function findChatModeButtons() {
    const out = { chat: null, task: null };
    for (const el of document.querySelectorAll('button, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], span')) {
      if (!isCssVisible(el)) continue;
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.('mat-icon, svg').forEach((n) => n.remove());
      const txt = normText(clone.textContent).toLowerCase();
      if (!['chat', 'task', '对话', '聊天', '任务'].includes(txt)) continue;
      const target = el.closest('button, mat-button-toggle, [role="tab"], [role="radio"], [role="button"]') || el;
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
    ];
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isCssVisible(btn) && normText(btn.textContent).length <= 50) return btn;
      }
    }
    return null;
  }

  function getActiveModelLabel() {
    const btn = findModelPickerButton();
    if (!btn) return '';
    const clone = btn.cloneNode(true);
    clone.querySelectorAll('mat-icon, svg').forEach((n) => n.remove());
    return normText(clone.textContent);
  }

  async function closeMenus() {
    document.querySelectorAll('.cdk-overlay-backdrop').forEach((b) => { try { b.click(); } catch {} });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(140);
  }

  async function openModelItems() {
    const btn = findModelPickerButton();
    if (!btn) return [];
    await closeMenus();
    dispatchRealClick(btn);
    await sleep(360);

    const collect = () => {
      const nodes = Array.from(document.querySelectorAll(
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container button',
      )).filter(isCssVisible);
      const items = [];
      const seen = new Set();
      for (const el of nodes) {
        if (nodes.some((other) => other !== el && el.contains(other))) continue;
        const clone = el.cloneNode(true);
        const icons = Array.from(el.querySelectorAll('mat-icon')).map((i) => normText(i.textContent).toLowerCase());
        const locked = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || icons.includes('lock'));
        const selected = Boolean(
          el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' || icons.includes('check'),
        );
        clone.querySelectorAll('mat-icon, svg').forEach((n) => n.remove());
        const label = normText(clone.textContent).slice(0, 80);
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        items.push({ el, label, locked, selected });
      }
      return items;
    };

    let items = collect();
    const listView = items.find((it) => /^list\s*view$/i.test(it.label));
    if (listView) {
      dispatchRealClick(listView.el);
      await sleep(260);
      items = collect();
    }
    return items.filter((it) => !/^(full table|list view|close|dismiss|upgrade|learn more)/i.test(it.label));
  }

  async function listModels() {
    try {
      const items = await openModelItems();
      const unlocked = items.filter((it) => !it.locked);
      return {
        ok: true,
        selected: getActiveModelLabel(),
        models: unlocked.map((it) => ({ label: it.label, selected: it.selected })),
      };
    } finally {
      await closeMenus();
    }
  }

  async function switchModelIfNeeded(targetModel) {
    if (!targetModel || targetModel === 'default') return;
    const current = getActiveModelLabel();
    if (current && current.toLowerCase().includes(targetModel.toLowerCase())) return;
    const items = await openModelItems();
    const tl = targetModel.toLowerCase();
    const match = items.find((it) => !it.locked && it.label.toLowerCase().includes(tl));
    if (match) {
      dispatchRealClick(match.el);
      await sleep(350);
    }
    await closeMenus();
  }

  /* -------------------------------------- Composer Injection & Chips */

  function clearEditor(editor) {
    editor.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false, null);
    if ((editor.innerText || '').trim()) {
      editor.innerHTML = '<p><br></p>';
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  }

  function insertText(editor, text) {
    const str = String(text || '');
    if (!str) return;
    editor.focus();
    const before = (editor.innerText || '').trim().length;

    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', str);
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch {}

    if ((editor.innerText || '').trim().length <= before) {
      document.execCommand('insertText', false, str);
    }

    if ((editor.innerText || '').trim().length <= before) {
      editor.innerHTML = '';
      for (const line of str.split('\n')) {
        const p = document.createElement('p');
        if (line) p.textContent = line;
        else p.innerHTML = '<br>';
        editor.appendChild(p);
      }
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function injectChipIfRequested(editor, chipAppName) {
    if (!chipAppName) return;
    const shortQuery = chipAppName.split(/\s+/)[0];
    insertText(editor, `@${shortQuery}`);
    const deadline = Date.now() + 700;
    while (Date.now() < deadline) {
      const opt = Array.from(document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container button'))
        .find((el) => isCssVisible(el) && normText(el.textContent).toLowerCase().includes(chipAppName.toLowerCase()));
      if (opt) {
        dispatchRealClick(opt);
        await sleep(180);
        insertText(editor, ' ');
        return;
      }
      await sleep(50);
    }
    clearEditor(editor);
    insertText(editor, `@${chipAppName} `);
  }

  /* -------------------------------------- Clean DOM -> Markdown */

  function isIgnoredNode(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'svg', 'mat-icon', 'button', 'remy-confirmation-card-v2', 'model-thoughts', 'thought-chip'].includes(tag)) {
      return true;
    }
    if (el.getAttribute('aria-hidden') === 'true') return true;
    const cls = String(el.className || '');
    return /(copy-button|feedback|action-bar|response-footer|tts-button|visually-hidden|thoughts-header|code-block-decoration)/i.test(cls);
  }

  function domToMarkdown(node, depth = 0) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
    if (node.nodeType !== Node.ELEMENT_NODE || isIgnoredNode(node)) return '';
    const tag = node.tagName.toLowerCase();

    if (tag === 'code-block' || tag === 'pre') {
      const langEl = node.querySelector('.code-block-decoration span, .language-label, [data-test-id="code-language"]');
      const lang = langEl ? normText(langEl.textContent).toLowerCase().replace(/[^a-z0-9_+-]/g, '') : '';
      const codeEl = node.querySelector('pre code, code, pre') || node;
      const body = (codeEl.textContent || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
      return `\n\`\`\`${lang}\n${body}\n\`\`\`\n`;
    }
    if (tag === 'code') return `\`${(node.textContent || '').replace(/`/g, '\\`')}\``;
    if (tag === 'br') return '\n';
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

  function extractResponseMarkdown(container) {
    if (!container) return '';
    const roots = Array.from(container.querySelectorAll('message-content, .model-response-text'))
      .filter((el) => isCssVisible(el) && !el.closest('model-thoughts, thought-chip, remy-confirmation-card-v2'));
    const topRoots = roots.filter((el) => !roots.some((other) => other !== el && other.contains(el)));
    if (!topRoots.length) return '';
    return topRoots.map((r) => domToMarkdown(r, 0).trim()).filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function computeDelta(prev, next) {
    if (!next || next === prev) return '';
    if (!prev) return next;
    if (next.startsWith(prev)) return next.slice(prev.length);
    let i = 0;
    const max = Math.min(prev.length, next.length);
    while (i < max && prev.charCodeAt(i) === next.charCodeAt(i)) i += 1;
    return next.slice(i);
  }

  /* -------------------------------------- Turn Execution */

  async function runTurn(payload) {
    const {
      turnId,
      sessionId,
      text,
      mode = 'task',
      model = 'default',
      chipAppName = '',
      settleMs = 950,
      timeoutMs = 540000,
    } = payload;

    boundSessionId = sessionId || boundSessionId;
    if (activeTurn) activeTurn.cancel();

    const state = { cancelled: false, cancel() { this.cancelled = true; } };
    activeTurn = state;

    try {
      const editor = findEditor();
      if (!editor) {
        emitEvent({
          type: 'TURN_ERROR',
          turnId,
          code: 'ERR_NO_EDITOR',
          detail: 'Gemini Web composer not found. Sign into https://gemini.google.com/app in the managed browser.',
        });
        return;
      }

      const beforeResps = getResponseContainers();
      const beforeRespCount = beforeResps.length;
      const lastBeforeResp = beforeRespCount ? beforeResps[beforeRespCount - 1] : null;
      const beforeUserCount = getUserQueryNodes().length;

      // Switch Chat/Task mode on fresh landing page
      if (beforeUserCount === 0 && (mode === 'task' || mode === 'chat')) {
        const btns = findChatModeButtons();
        const modeEl = mode === 'task' ? btns.task : btns.chat;
        if (modeEl) {
          dispatchRealClick(modeEl);
          await sleep(220);
        }
      }

      if (model && model !== 'default') {
        await switchModelIfNeeded(model);
      }
      if (state.cancelled) return;

      clearEditor(editor);
      if (chipAppName) {
        await injectChipIfRequested(editor, chipAppName);
      }
      insertText(editor, text);
      await sleep(80);
      if (state.cancelled) return;

      let sent = false;
      const sendDeadline = Date.now() + 5000;
      while (Date.now() < sendDeadline && !state.cancelled) {
        const sendBtn = findSendButton();
        if (sendBtn) {
          dispatchRealClick(sendBtn);
          sent = true;
          break;
        }
        await sleep(120);
      }
      if (!sent && !state.cancelled) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      }

      // Wait for submission acknowledgment
      const ackDeadline = Date.now() + 6000;
      while (
        Date.now() < ackDeadline &&
        !state.cancelled &&
        !isStopButtonVisible() &&
        getResponseContainers().length <= beforeRespCount &&
        getUserQueryNodes().length <= beforeUserCount
      ) {
        await sleep(200);
      }

      emitEvent({ type: 'TURN_STAGE', turnId, stage: 'submitted', url: location.href });

      const startedAt = Date.now();
      let targetResp = null;
      let lastStreamed = '';
      let lastRaw = '';
      let lastChangeAt = Date.now();
      let seenActivity = false;

      const finalText = await new Promise((resolveTurn, rejectTurn) => {
        let timer = 0;
        const finish = (err, val) => {
          if (timer) clearInterval(timer);
          if (err) rejectTurn(err);
          else resolveTurn(val);
        };

        timer = setInterval(() => {
          if (state.cancelled) {
            finish(Object.assign(new Error('Turn cancelled'), { code: 'ERR_CANCELLED' }));
            return;
          }
          if (Date.now() - startedAt > timeoutMs) {
            finish(Object.assign(new Error('Turn timed out in browser'), { code: 'ERR_TURN_TIMEOUT' }));
            return;
          }

          const resps = getResponseContainers();
          if (resps.length > beforeRespCount) {
            targetResp = resps[resps.length - 1];
            seenActivity = true;
          } else if (resps.length && resps[resps.length - 1] !== lastBeforeResp) {
            targetResp = resps[resps.length - 1];
            seenActivity = true;
          }

          const stopVis = isStopButtonVisible();
          const pendingCards = getVisibleConfirmationCards().length > 0;
          if (stopVis || pendingCards) seenActivity = true;

          if (targetResp) {
            const raw = extractResponseMarkdown(targetResp);
            if (raw && raw !== lastRaw) {
              lastRaw = raw;
              lastChangeAt = Date.now();
            }
            let safeMd = raw;
            // Hold back incomplete trailing code fences while streaming so delta prefixes stay monotonic
            if (stopVis && safeMd && /\n```$/.test(safeMd)) {
              safeMd = safeMd.slice(0, -4);
            }
            if (safeMd && safeMd !== lastStreamed) {
              const delta = computeDelta(lastStreamed, safeMd);
              lastStreamed = safeMd;
              lastChangeAt = Date.now();
              if (delta) {
                emitEvent({ type: 'STREAM_DELTA', turnId, delta, fullText: safeMd });
              }
            }
          }

          const idleMs = Date.now() - lastChangeAt;
          if (!stopVis && !pendingCards && (seenActivity || Date.now() - startedAt > 4000) && lastRaw && idleMs >= settleMs) {
            finish(null, extractResponseMarkdown(targetResp) || lastRaw);
          }
        }, 80);
      });

      if (state.cancelled) return;
      if (finalText && finalText !== lastStreamed) {
        const tail = computeDelta(lastStreamed, finalText);
        if (tail) emitEvent({ type: 'STREAM_DELTA', turnId, delta: tail, fullText: finalText });
      }

      emitEvent({
        type: 'TURN_DONE',
        turnId,
        finalText,
        conversationUrl: location.href,
        title: document.title || null,
        activeModel: getActiveModelLabel(),
      });
    } catch (error) {
      if (!state.cancelled) {
        emitEvent({
          type: 'TURN_ERROR',
          turnId,
          code: error?.code || 'ERR_TURN_EXEC',
          detail: String(error?.message || error),
        });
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

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'GWA_BIND_SESSION') {
      boundSessionId = msg.sessionId || boundSessionId;
      sendResponse({
        ok: true,
        url: location.href,
        title: document.title,
        editorReady: Boolean(findEditor()),
        activeModel: getActiveModelLabel(),
      });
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
      for (const el of document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], button.send-button')) {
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
      listModels().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }

    if (msg.type === 'GWA_SCRAPE_USAGE') {
      const txt = normText(document.body?.innerText || '');
      const fh = txt.match(/(?:Current\s+usage|5-hour|当前用量)[^0-9%]{0,40}(\d{1,3})\s*%/i);
      const wk = txt.match(/(?:Weekly\s+limit|每周限额)[^0-9%]{0,40}(\d{1,3})\s*%/i);
      const fhUsed = fh ? Number(fh[1]) : null;
      const wkUsed = wk ? Number(wk[1]) : null;
      sendResponse({
        ok: true,
        five_hour: fhUsed !== null
          ? { status: 'ready', used_percent: fhUsed, remaining_percent: Math.max(0, 100 - fhUsed) }
          : { status: 'unavailable' },
        weekly: wkUsed !== null
          ? { status: 'ready', used_percent: wkUsed, remaining_percent: Math.max(0, 100 - wkUsed) }
          : { status: 'unavailable' },
      });
      return false;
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
})(typeof globalThis !== 'undefined' ? globalThis : window);
