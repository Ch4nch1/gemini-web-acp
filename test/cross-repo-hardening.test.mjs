import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import vm from 'node:vm';
import { createAcpHandler } from '../src/acp.mjs';
import { extensionDir, readUpstreamsLock, repoRoot } from '../src/constants.mjs';
import { runDisconnectJourney } from '../scripts/journeys/disconnect-journey.mjs';
import { runT3Journey } from '../scripts/journeys/t3-journey.mjs';

/* ------------------------- Lightweight DOM Harness for Chinese UI Model & Quota Tests */

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text ?? '');
    this.parentElement = null;
  }
  get textContent() { return this.nodeValue; }
  cloneNode() { return new TextNode(this.nodeValue); }
}

function matchSingle(el, rawSel) {
  let sel = rawSel.trim();
  if (!sel || el.nodeType !== 1) return false;
  const attrs = [];
  sel = sel.replace(/\[([^\]]+)\]/g, (_m, e) => { attrs.push(e.trim()); return ''; });
  const classes = [];
  sel = sel.replace(/\.([a-zA-Z0-9_-]+)/g, (_m, c) => { classes.push(c); return ''; });
  const tag = sel.trim().toLowerCase();
  if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
  const elCls = String(el.className || '').split(/\s+/).filter(Boolean);
  for (const c of classes) if (!elCls.includes(c)) return false;
  for (const expr of attrs) {
    const m = expr.match(/^([a-zA-Z0-9_:-]+)(?:([*^$]?=)"([^"]*)"(\s+i)?)?$/);
    if (!m) return false;
    const [, name, op, exp, ci] = m;
    const val = el.getAttribute(name);
    if (!op) { if (val === null) return false; continue; }
    if (val === null) return false;
    const a = ci ? val.toLowerCase() : val;
    const b = ci ? exp.toLowerCase() : exp;
    if (op === '=' && a !== b) return false;
    if (op === '*=' && !a.includes(b)) return false;
    if (op === '^=' && !a.startsWith(b)) return false;
    if (op === '$=' && !a.endsWith(b)) return false;
  }
  return true;
}

function matchCompound(el, selector) {
  const parts = [];
  let buf = '';
  let depth = 0;
  for (const ch of selector.trim()) {
    if (ch === '[') depth += 1;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) {
      if (buf) { parts.push(buf); buf = ''; }
    } else buf += ch;
  }
  if (buf) parts.push(buf);
  if (!matchSingle(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (cur && !matchSingle(cur, parts[i])) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function matchList(el, list) {
  return list.split(',').map((s) => s.trim()).filter(Boolean).some((s) => matchCompound(el, s));
}

class Elem {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.attributes = new Map();
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.style = { display: 'block', visibility: 'visible', opacity: '1' };
    this.parentElement = null;
    this.childNodes = [];
    this.onclick = null;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') this.className = String(v);
      else if (k === 'disabled') this.disabled = Boolean(v);
      else if (k === 'onclick') this.onclick = v;
      else this.attributes.set(k.toLowerCase(), String(v));
    }
    for (const c of children) this.appendChild(typeof c === 'string' ? new TextNode(c) : c);
  }
  get isConnected() {
    let cur = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur.tagName === 'HTML';
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    this.childNodes = v ? [new TextNode(String(v))] : [];
    for (const c of this.childNodes) c.parentElement = this;
  }
  get innerText() { return this.textContent; }
  appendChild(n) { n.parentElement = this; this.childNodes.push(n); return n; }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.childNodes = this.parentElement.childNodes.filter((n) => n !== this);
    this.parentElement = null;
  }
  getAttribute(k) {
    const key = k.toLowerCase();
    if (key === 'class') return this.className || null;
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }
  setAttribute(k, v) {
    const key = k.toLowerCase();
    if (key === 'class') this.className = String(v);
    else this.attributes.set(key, String(v));
  }
  contains(other) {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  closest(list) {
    for (let cur = this; cur; cur = cur.parentElement) if (matchList(cur, list)) return cur;
    return null;
  }
  querySelectorAll(list) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (matchList(c, list)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(list) { return this.querySelectorAll(list)[0] || null; }
  cloneNode(deep = false) {
    const attrs = Object.fromEntries(this.attributes.entries());
    if (this.className) attrs.class = this.className;
    if (this.disabled) attrs.disabled = true;
    const cp = new Elem(this.tagName, attrs, []);
    if (deep) for (const c of this.childNodes) cp.appendChild(c.cloneNode(true));
    return cp;
  }
  getBoundingClientRect() { return { left: 10, top: 10, width: 80, height: 28 }; }
  dispatchEvent() { return true; }
  click() { if (typeof this.onclick === 'function') this.onclick(this); }
}

const h = (tag, attrs = {}, children = []) => new Elem(tag, attrs, children);

function bootDom() {
  const html = h('html', {}, [h('body', {}, [])]);
  let messageHandler = null;
  const doc = {
    documentElement: html,
    get body() { return html.children[0]; },
    title: 'Gemini',
    createElement: (t) => h(t),
    querySelectorAll: (s) => html.querySelectorAll(s),
    querySelector: (s) => html.querySelector(s),
    dispatchEvent: () => true,
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); id.unref?.(); return id; },
    clearInterval,
    Date,
    Math,
    URL,
    Event: class { constructor(t) { this.type = t; } },
    KeyboardEvent: class { constructor(t) { this.type = t; } },
    MouseEvent: class { constructor(t) { this.type = t; } },
    PointerEvent: class { constructor(t) { this.type = t; } },
    location: { href: ['https:', '', 'gemini.google.com', 'app'].join('/'), pathname: '/app' },
    document: doc,
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { messageHandler = fn; } },
        sendMessage: () => Promise.resolve({ ok: true }),
      },
    },
  };
  sandbox.window = {
    document: doc,
    location: sandbox.location,
    getComputedStyle: (el) => el.style,
    dispatchEvent: () => true,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'content.js'), 'utf8'), sandbox, { filename: 'content.js' });
  return { dom: sandbox.GeminiWebAcpDOM, body: doc.body, sendRuntimeMsg: (msg) => new Promise((r) => messageHandler(msg, {}, r)) };
}

test('Step 1: Chinese Periodic Table 列表视图 toggle, atomic-number card fallback, mode switch, zero-popover match, and post-click verification', async () => {
  // 1a) Chinese 列表视图 mat-button-toggle switches Periodic Table to list items and forwards msg.mode
  {
    const { dom, body, sendRuntimeMsg } = bootDom();
    let switchedToTask = false;
    const chatTab = h('button', { role: 'tab', 'aria-selected': 'true' }, ['对话']);
    const taskTab = h('button', {
      role: 'tab',
      'aria-selected': 'false',
      onclick: () => {
        switchedToTask = true;
        chatTab.setAttribute('aria-selected', 'false');
        taskTab.setAttribute('aria-selected', 'true');
      },
    }, ['任务']);
    body.appendChild(h('div', { class: 'mode-pills' }, [chatTab, taskTab]));

    let menu = null;
    let pickerClicks = 0;
    const picker = h('button', {
      'data-test-id': 'bard-mode-menu-button',
      onclick: () => {
        pickerClicks += 1;
        menu = h('bard-mode-switcher-menu', {}, [
          h('button', {}, ['10', 'Ne']),
          h('mat-button-toggle', {
            onclick: () => {
              menu.childNodes = [];
              menu.appendChild(h('div', { role: 'menuitemradio', 'aria-checked': 'true' }, [
                h('span', {}, ['4 Neon']),
                h('span', {}, ['深度分析']),
              ]));
              menu.appendChild(h('div', {
                role: 'menuitemradio',
                onclick: () => { picker.textContent = '4 Carbon 高'; },
              }, [
                h('span', {}, ['4 Carbon']),
                h('span', {}, ['编程与复杂推理']),
              ]));
              menu.appendChild(h('button', { role: 'menuitem' }, ['思考等级']));
            },
          }, ['列表视图']),
        ]);
        body.appendChild(menu);
      },
    }, ['4 Neon 低']);
    body.appendChild(picker);

    const viaMsg = await sendRuntimeMsg({
      type: 'GWA_LIST_MODELS',
      mode: 'task',
      options: { pollTimeoutMs: 250, pollStepMs: 20, listSwitchWaitMs: 30, switchWaitMs: 20, pickerWaitMs: 0 },
    });
    assert.equal(viaMsg.ok, true);
    assert.equal(switchedToTask, true, 'GWA_LIST_MODELS must apply msg.mode on blank landing page');
    assert.equal(viaMsg.models.length, 2, '思考等级 submenu trigger must be filtered out of model list');
    assert.equal(viaMsg.models[0].label, '4 Neon — 深度分析');
    assert.equal(viaMsg.models[1].label, '4 Carbon — 编程与复杂推理');

    // Zero-popover fast-path: requesting "Neon" or "Gemini 4 Neon" while "4 Neon 低" is active opens ZERO menus
    if (menu) menu.remove();
    const clicksBefore = pickerClicks;
    const fast = await dom.switchModelIfNeeded('Gemini 4 Neon', '', { pollStepMs: 20 });
    assert.equal(fast.ok, true);
    assert.equal(fast.switched, false);
    assert.equal(fast.verifiedVia, 'selector_label');
    assert.equal(pickerClicks, clicksBefore, 'Zero-popover fast-path must not click model picker');

    // Switching to Carbon verifies selector label change after click
    const switched = await dom.switchModelIfNeeded('Carbon', '', {
      pollTimeoutMs: 250,
      pollStepMs: 20,
      listSwitchWaitMs: 30,
      verifyTimeoutMs: 120,
    });
    assert.equal(switched.ok, true);
    assert.equal(switched.switched, true);
    assert.equal(switched.verified, true);
    assert.equal(switched.verifiedVia, 'menu_click_verified');
    assert.equal(dom.getActiveModelLabel(), '4 Carbon');
  }

  // 1b) Direct Periodic-Table element cards WITHOUT any List view toggle still extract cleanly instead of returning []
  {
    const { dom, body } = bootDom();
    const picker = h('button', {
      'data-test-id': 'bard-mode-menu-button',
      onclick: () => {
        const overlay = h('div', { class: 'cdk-overlay-container' }, [
          h('button', { role: 'gridcell', 'aria-selected': 'true' }, [
            h('span', {}, ['10']),
            h('span', {}, ['Ne']),
            h('span', {}, ['4 Neon']),
            h('span', {}, ['深度分析']),
          ]),
          h('button', { role: 'gridcell' }, [
            h('span', {}, ['6']),
            h('span', {}, ['C']),
            h('span', {}, ['4 Carbon']),
            h('span', {}, ['编程与复杂推理']),
          ]),
          h('button', { role: 'gridcell', disabled: true }, [
            h('span', {}, ['79']),
            h('span', {}, ['Au']),
            h('span', {}, ['Ultra']),
          ]),
        ]);
        body.appendChild(overlay);
      },
    }, ['Neon']);
    body.appendChild(picker);

    const listed = await dom.listModels({ pollTimeoutMs: 200, pollStepMs: 20 });
    assert.equal(listed.models.length, 2);
    assert.equal(listed.models[0].label, '4 Neon — 深度分析');
    assert.equal(listed.models[1].label, '4 Carbon — 编程与复杂推理');

    // Unmatched model reports ok: false, reason: 'model_not_found'
    const missing = await dom.switchModelIfNeeded('NonExistentQuantumModel', '', { pollTimeoutMs: 200, pollStepMs: 20 });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'model_not_found');
  }
});

test('Step 1: Chinese & English quota parser distinguishes 剩余 % vs 已使用 % and /sync hydrates cold-start sessions', async () => {
  const { dom, body } = bootDom();

  // Delayed SPA mount + Simplified Chinese "设置和帮助" with mat-icon ligature text
  setTimeout(() => {
    body.appendChild(h('button', {
      onclick: () => {
        body.appendChild(h('button', {
          role: 'menuitem',
          onclick: () => {
            body.appendChild(h('div', {}, [
              '设置和帮助 用量限额 五小时限额 已使用 12% 重置时间：今晚 23:00 每周限额 剩余 90% 重置时间：12月15日',
            ]));
          },
        }, [h('mat-icon', {}, ['data_usage']), h('span', {}, ['用量限额'])]));
      },
    }, [h('mat-icon', {}, ['settings']), h('span', {}, ['设置和帮助'])]));
  }, 30);
  const openedQuota = await dom.openSettingsAndScrapeUsage({ stepSleepMs: 25, maxPolls: 3, bootTimeoutMs: 250 });
  assert.equal(openedQuota.found, true);
  assert.equal(openedQuota.five_hour.used_percent, 12);
  assert.equal(openedQuota.five_hour.remaining_percent, 88);
  assert.equal(openedQuota.weekly.remaining_percent, 90);
  assert.equal(openedQuota.weekly.used_percent, 10);

  // Chinese UI displaying "剩余 82%" (remaining, NOT used!) and "五小时限额"
  const zhRemaining = dom.scrapeUsageFromText(
    '设置 用量限额 五小时限额 剩余 82% 重置时间：今晚 22:30 每周限额 已使用 35% 重置时间：12月15日 周一 使用 AI 点数',
  );
  assert.equal(zhRemaining.found, true);
  assert.equal(zhRemaining.five_hour.remaining_percent, 82);
  assert.equal(zhRemaining.five_hour.used_percent, 18);
  assert.equal(zhRemaining.five_hour.remaining_source, 'displayed');
  assert.equal(zhRemaining.five_hour.reset_display, '今晚 22:30');
  assert.equal(zhRemaining.weekly.used_percent, 35);
  assert.equal(zhRemaining.weekly.remaining_percent, 65);
  assert.equal(zhRemaining.weekly.remaining_source, '100_minus_displayed_used_percent');
  assert.equal(zhRemaining.weekly.reset_display, '12月15日 周一');

  // ACP /sync cold-start hydration & /quota reset rendering
  const out = [];
  let syncCalled = false;
  const handler = createAcpHandler({
    write: (m) => out.push(m),
    backend: {
      async getSession(sid) {
        return {
          ok: true,
          session: {
            session_id: sid,
            cwd: '/tmp',
            roots: ['/tmp'],
            mode: 'task',
            model: 'Carbon',
            turns: 3,
          },
          tasks: [],
        };
      },
      async syncSession() {
        syncCalled = true;
        return {
          ok: true,
          syncedCount: 1,
          windowTitle: 'Gemini - 架构复盘',
          turns: [{ prompt: '手动追问一句', reply: '手动回复内容' }],
        };
      },
      async getQuota() {
        return zhRemaining;
      },
    },
  });

  await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  // Note: session/resume with mocked cold in-memory turns=0 or session/new re-attached to an existing persisted ID:
  await handler({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
  const sid = out.find((m) => m.id === 2).result.sessionId;

  // Before fix, session/new had turns=0 in memory so /sync refused without checking backend.getSession!
  await handler({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: sid, prompt: [{ type: 'text', text: '/sync' }] },
  });
  assert.equal(syncCalled, true, '/sync must hydrate persisted session state before rejecting turns===0');
  const syncCard = out.find((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'tool_call');
  assert.ok(syncCard);
  assert.match(syncCard.params.update.title, /已同步 Gemini Web 手动对话 \(1 轮\) · 架构复盘/);

  const beforeQuotaIdx = out.length;
  await handler({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: sid, prompt: [{ type: 'text', text: '/quota' }] },
  });
  const quotaChunk = out.slice(beforeQuotaIdx).find((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk');
  assert.match(quotaChunk.params.update.content.text, /\*\*82%\*\* remaining \(used 18%\) · resets 今晚 22:30/);
});

test('Step 2: DESIGN.md provenance matrix and Orca 1.4.301 spawnFlags contract are locked', () => {
  const root = repoRoot();
  const designPath = join(root, 'DESIGN.md');
  assert.equal(existsSync(designPath), true);
  const design = readFileSync(designPath, 'utf8');
  assert.match(design, /## 一、保留项/);
  assert.match(design, /## 二、明确延后/);
  assert.match(design, /## 三、已删除的无来源 \/ 无调用项/);
  assert.match(design, /extension\/auto-allow\.js/);

  const lock = readUpstreamsLock();
  assert.deepEqual(lock.hosts.orca.contract.spawnFlags, ['--acp', '--approval-mode', 'default']);
  assert.ok(lock.hosts.orca.contract.acceptedPolymorphicFlags.includes('--experimental-acp'));
});

test('Step 3: Guarded disconnect-journey (close, eof, broken-pipe) and t3-journey enforce CLI safety flags and pass fixture E2E', async () => {
  const root = repoRoot();
  const disconnectScript = join(root, 'scripts', 'journeys', 'disconnect-journey.mjs');
  const t3Script = join(root, 'scripts', 'journeys', 't3-journey.mjs');

  // Without explicit --fixture or --real, CLI must refuse to run with exit code 2
  const noFlagDisconnect = spawnSync(process.execPath, ['--no-warnings', disconnectScript], { encoding: 'utf8' });
  assert.equal(noFlagDisconnect.status, 2);
  const noFlagT3 = spawnSync(process.execPath, ['--no-warnings', t3Script], { encoding: 'utf8' });
  assert.equal(noFlagT3.status, 2);

  for (const mode of ['close', 'eof', 'broken-pipe']) {
    const res = await runDisconnectJourney({ target: '--fixture', mode });
    assert.equal(res.ok, true);
    assert.equal(res.cancelledInSqlite, true);
    assert.equal(res.activeSessionsAfter, 0);
    if (mode === 'close') {
      assert.equal(res.closedSessionRejected, true);
    } else {
      assert.equal(res.turnResponseReceived, false);
    }
  }

  const t3Res = await runT3Journey({ target: '--fixture' });
  assert.equal(t3Res.ok, true);
  assert.equal(t3Res.turns, 2);
  assert.equal(t3Res.sameConversationUrl, true);
  assert.equal(t3Res.recalledCode, true);
  assert.equal(t3Res.modelsProbed, true);
});
