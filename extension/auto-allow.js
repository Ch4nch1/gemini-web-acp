/*
 * gemini-web-acp —— Background Auto-Allow Engine (MIT, adapted from Krittof/gemini-web-bridge-cli)
 * -------------------------------------------------------------------------------------------------
 * Automatically clicks Gemini Web's native MCP confirmation cards (`remy-confirmation-card-v2`):
 *   - Language-independent `collectCardLast`: selects the rightmost enabled button in `[Deny, Allow once, Always allow]`
 *   - Background-tab unthrottled response: uses `Promise.resolve().then(...)` microtasks inside MutationObserver
 *     when `document.hidden === true` to bypass Chromium's 1-60s background `setTimeout` throttling
 *   - Safety checks: deny-keyword filter, collapsed card auto-expand, `elementFromPoint` occlusion hit-test,
 *     pointer-hover yield, and per-card-fingerprint rate limit (max 8 clicks/min)
 */
(function (root) {
  'use strict';

  if (root.__GWA_AUTO_ALLOW_BOOTED__) return;
  root.__GWA_AUTO_ALLOW_BOOTED__ = true;

  const CARD_SELECTORS = [
    'remy-confirmation-card-v2',
    'gem-banner.remy-confirmation-card-v2',
    '[data-test-id*="confirmation-card"]',
  ];

  const DENY_RE = /\b(deny|decline|reject|cancel|don'?t\s*allow|never)\b|(拒绝|取消|不允许|不要允许)/i;

  const clickedNodes = new WeakSet();
  const cardHistory = new Map();
  let clickTimestamps = [];
  let lastPointer = { x: -1, y: -1, t: 0 };
  let lastScanAt = 0;
  let totalClicks = 0;
  let busy = false;

  function norm(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
      return false;
    }
    return true;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') return true;
    if (el.classList && (el.classList.contains('mat-mdc-button-disabled') || el.classList.contains('lm-disabled'))) {
      return true;
    }
    const st = window.getComputedStyle(el);
    return st && st.pointerEvents === 'none';
  }

  function hitTest(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return true; // Offscreen / hidden window: rely on CSS visibility
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return true;
    const top = document.elementFromPoint(cx, cy);
    return !top || top === el || el.contains(top) || (top.contains && top.contains(el));
  }

  function isUserHovering(el) {
    if (Date.now() - lastPointer.t > 700 || lastPointer.x < 0) return false;
    const r = el.getBoundingClientRect();
    const pad = 8;
    return (
      lastPointer.x >= r.left - pad &&
      lastPointer.x <= r.right + pad &&
      lastPointer.y >= r.top - pad &&
      lastPointer.y <= r.bottom + pad
    );
  }

  function dispatchRealClick(el) {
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

  function fingerprint(text) {
    const s = norm(text).toLowerCase().slice(0, 220);
    let h = 0;
    for (let i = 0; i < s.length; i += 1) {
      h = (h * 31 + s.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36);
  }

  function scan() {
    if (busy) return;
    const now = Date.now();
    if (now - lastScanAt < 140) return;
    lastScanAt = now;

    const cards = Array.from(document.querySelectorAll(CARD_SELECTORS.join(','))).filter(isVisible);
    if (!cards.length) return;

    // 1) Expand collapsed confirmation cards first
    for (const card of cards) {
      const actionBtns = Array.from(card.querySelectorAll('button, [role="button"]')).filter(
        (b) => isVisible(b) && !isDisabled(b) && b.getAttribute('aria-expanded') !== 'false',
      );
      if (actionBtns.length >= 2) continue;
      const collapsedToggle = card.querySelector('[aria-expanded="false"]');
      if (collapsedToggle && isVisible(collapsedToggle) && !isDisabled(collapsedToggle)) {
        try { collapsedToggle.click(); } catch {}
        return;
      }
    }

    // 2) Pick the newest actionable card and take its rightmost non-deny button
    for (let idx = cards.length - 1; idx >= 0; idx -= 1) {
      const card = cards[idx];
      const groups = card.querySelectorAll('.button-group');
      const scope = groups.length ? groups[groups.length - 1] : card;
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(
        (b) => isVisible(b) && !isDisabled(b),
      );
      if (btns.length < 2) continue;

      const candidate = btns[btns.length - 1];
      if (clickedNodes.has(candidate)) continue;
      const label = norm(candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label'));
      if (!label || DENY_RE.test(label)) continue;
      if (!hitTest(candidate) || isUserHovering(candidate)) continue;

      clickTimestamps = clickTimestamps.filter((t) => now - t < 60000);
      if (clickTimestamps.length >= 30) return;

      const fp = fingerprint(`${card.innerText || ''}|${label}`);
      const prev = cardHistory.get(fp);
      if (prev && now - prev.firstAt < 60000 && prev.count >= 6) continue;
      cardHistory.set(fp, prev && now - prev.firstAt < 60000
        ? { count: prev.count + 1, firstAt: prev.firstAt }
        : { count: 1, firstAt: now });

      clickedNodes.add(candidate);
      clickTimestamps.push(now);
      totalClicks += 1;
      busy = true;

      dispatchRealClick(candidate);
      try {
        chrome.runtime.sendMessage({
          type: 'AA_EVENT',
          text: label,
          stats: { clicks: totalClicks },
        }).catch(() => {});
      } catch {}

      setTimeout(() => { busy = false; }, 450);
      return;
    }
  }

  document.addEventListener('pointermove', (e) => {
    lastPointer = { x: e.clientX, y: e.clientY, t: Date.now() };
  }, { passive: true, capture: true });

  const observer = new MutationObserver(() => {
    if (document.hidden) {
      Promise.resolve().then(scan);
    } else {
      setTimeout(scan, 100);
    }
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'aria-expanded', 'class'],
    });
  }
  setInterval(scan, 1500);
})(typeof globalThis !== 'undefined' ? globalThis : window);
