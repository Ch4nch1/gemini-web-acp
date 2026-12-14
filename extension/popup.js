(function (root) {
  'use strict';

  function renderStatus(state) {
    const dot = document.getElementById('statusDot');
    const text = document.getElementById('statusText');
    const toggle = document.getElementById('autoLaunchToggle');
    const lockHint = document.getElementById('envLockHint');
    const poolMeta = document.getElementById('poolMeta');

    const online = Boolean(state && state.wsConnected);
    if (dot) dot.className = online ? 'dot online' : 'dot';
    if (text) text.textContent = online ? '已连接 Daemon' : '等待连接';

    const prefs = (state && state.preferences) || {};
    const lockedByEnv = Boolean(prefs.lockedByEnv);
    const effective = typeof prefs.autoLaunchBrowser === 'boolean' ? prefs.autoLaunchBrowser : true;
    if (toggle) {
      toggle.checked = effective;
      toggle.disabled = lockedByEnv;
    }
    if (lockHint) {
      lockHint.style.display = lockedByEnv ? 'block' : 'none';
    }
    if (poolMeta) {
      const tabs = Number(state?.managedTabCount || 0);
      const gen = Number(state?.generatingCount || 0);
      poolMeta.textContent = gen > 0 ? `受管标签页：${tabs}（生成中 ${gen}）` : `受管标签页：${tabs}`;
    }
  }

  async function refreshStatus(forceReconnect = false) {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'GWA_POPUP_GET_STATUS',
        reconnect: Boolean(forceReconnect),
      });
      if (res?.ok) renderStatus(res);
    } catch {}
  }

  async function onToggleChange(evt) {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    const desired = Boolean(evt?.target?.checked);
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'GWA_POPUP_SET_PREFERENCES',
        autoLaunchBrowser: desired,
      });
      if (res?.ok) await refreshStatus(false);
    } catch {}
  }

  function initPopup() {
    const toggle = document.getElementById('autoLaunchToggle');
    const btn = document.getElementById('reconnectBtn');
    toggle?.addEventListener('change', onToggleChange);
    btn?.addEventListener('click', () => { void refreshStatus(true); });
    void refreshStatus(false);
  }

  if (typeof document !== 'undefined' && document.getElementById('autoLaunchToggle')) {
    initPopup();
  }

  root.GeminiWebAcpPopup = { renderStatus, refreshStatus, onToggleChange, initPopup };
})(typeof globalThis !== 'undefined' ? globalThis : self);
