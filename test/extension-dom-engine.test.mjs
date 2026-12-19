import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { computeMonotonicStreamDelta, extensionDir } from '../src/constants.mjs';

test('Google wrappers preserve custom and HTTP targets and ordinary searches', () => {
  const { dom } = loadContentEngine();
  const target = 't3-thread://open/command%3Amcp?x=1&y=2#part';
  const wrapped = 'https://www.google.com/search?q=' + encodeURI(target);
  const http = 'https://example.org/a?x=1&y=2#part';
  assert.equal(dom.unwrapGoogleWrappedUrl(wrapped).target, target);
  assert.equal(dom.unwrapGoogleWrappedUrl('https://www.google.com/search?q=' + encodeURI(http)).target, http);
  for (const query of ['Effect+TS+Stream', 'WebCodex', 'node:sqlite+transactions']) {
    assert.equal(dom.unwrapGoogleWrappedUrl('https://www.google.com/search?q=' + query), null);
  }
  assert.equal(dom.domToMarkdown(h('a', { href: target }, ['Open'])), `[Open](${target})`);
  assert.equal(dom.domToMarkdown(h('a', { href: 'javascript:alert(1)' }, ['Bad'])), 'Bad');
});

/* ------------------------------------------- Minimal Zero-Dep DOM Mock */

class MockTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text ?? '');
    this.parentElement = null;
  }
  get textContent() {
    return this.nodeValue;
  }
  cloneNode() {
    return new MockTextNode(this.nodeValue);
  }
}

function matchesSingleSelector(el, rawSel) {
  let sel = rawSel.trim();
  if (!sel || el.nodeType !== 1) return false;

  const attrMatches = [];
  sel = sel.replace(/\[([^\]]+)\]/g, (_m, expr) => {
    attrMatches.push(expr.trim());
    return '';
  });

  const classes = [];
  sel = sel.replace(/\.([a-zA-Z0-9_-]+)/g, (_m, cls) => {
    classes.push(cls);
    return '';
  });

  const tag = sel.trim().toLowerCase();
  if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;

  const elClasses = String(el.className || '').split(/\s+/).filter(Boolean);
  for (const c of classes) {
    if (!elClasses.includes(c)) return false;
  }

  for (const expr of attrMatches) {
    const m = expr.match(/^([a-zA-Z0-9_:-]+)(?:([*^$]?=)"([^"]*)"(\s+i)?)?$/);
    if (!m) return false;
    const [, attrName, op, expectedRaw, caseFlag] = m;
    const actualRaw = el.getAttribute(attrName);
    if (!op) {
      if (actualRaw === null) return false;
      continue;
    }
    if (actualRaw === null) return false;
    const ci = Boolean(caseFlag);
    const actual = ci ? actualRaw.toLowerCase() : actualRaw;
    const expected = ci ? expectedRaw.toLowerCase() : expectedRaw;
    if (op === '=' && actual !== expected) return false;
    if (op === '*=' && !actual.includes(expected)) return false;
    if (op === '^=' && !actual.startsWith(expected)) return false;
    if (op === '$=' && !actual.endsWith(expected)) return false;
  }

  return true;
}

function splitDescendantParts(selector) {
  const parts = [];
  let buf = '';
  let bracketDepth = 0;
  for (const ch of selector.trim()) {
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (/\s/.test(ch) && bracketDepth === 0) {
      if (buf) { parts.push(buf); buf = ''; }
    } else {
      buf += ch;
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

function matchesCompoundSelector(el, selector) {
  const parts = splitDescendantParts(selector);
  if (!matchesSingleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (cur && !matchesSingleSelector(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return selectorList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((sel) => matchesCompoundSelector(el, sel));
}

class MockElement {
  constructor(tagName, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.attributes = new Map();
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.style = { display: 'block', visibility: 'visible', opacity: '1' };
    this.parentElement = null;
    this.childNodes = [];
    this.onclick = null;

    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class' || k === 'className') this.className = String(v);
      else if (k === 'disabled') this.disabled = Boolean(v);
      else if (k === 'hidden') this.hidden = Boolean(v);
      else if (k === 'onclick') this.onclick = v;
      else this.attributes.set(k.toLowerCase(), String(v));
    }

    for (const child of children) {
      this.appendChild(typeof child === 'string' ? new MockTextNode(child) : child);
    }
  }

  get isConnected() {
    let cur = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur.tagName === 'HTML';
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this.childNodes = val ? [new MockTextNode(String(val))] : [];
    for (const c of this.childNodes) c.parentElement = this;
  }

  get innerText() {
    return this.textContent;
  }

  set innerHTML(val) {
    if (!val || val === '<p><br></p>') {
      this.childNodes = [];
      return;
    }
    this.textContent = String(val);
  }

  appendChild(node) {
    node.parentElement = this;
    this.childNodes.push(node);
    return node;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.childNodes = this.parentElement.childNodes.filter((n) => n !== this);
    this.parentElement = null;
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this.className || null;
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    if (key === 'class') this.className = String(value);
    else this.attributes.set(key, String(value));
  }

  contains(other) {
    for (let cur = other; cur; cur = cur.parentElement) {
      if (cur === this) return true;
    }
    return false;
  }

  closest(selectorList) {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (matchesSelectorList(cur, selectorList)) return cur;
    }
    return null;
  }

  querySelectorAll(selectorList) {
    const results = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSelectorList(child, selectorList)) results.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }

  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] || null;
  }

  cloneNode(deep = false) {
    const attrs = Object.fromEntries(this.attributes.entries());
    if (this.className) attrs.class = this.className;
    if (this.disabled) attrs.disabled = true;
    if (this.hidden) attrs.hidden = true;
    const copy = new MockElement(this.tagName, attrs, []);
    copy.style = { ...this.style };
    if (deep) {
      for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
    }
    return copy;
  }

  matches(selectorList) {
    return matchesSelectorList(this, selectorList);
  }

  getBoundingClientRect() {
    return { left: 10, top: 10, width: 100, height: 32 };
  }

  focus() {}
  addEventListener(type, listener) {
    if (!this._listeners) this._listeners = new Map();
    const arr = this._listeners.get(type) || [];
    arr.push(listener);
    this._listeners.set(type, arr);
  }
  dispatchEvent(evt) {
    let cur = this;
    while (cur) {
      const arr = cur._listeners?.get(evt?.type) || [];
      for (const fn of arr) fn(evt);
      cur = evt?.bubbles ? cur.parentElement : null;
    }
    return true;
  }
  click() {
    if (typeof this.onclick === 'function') this.onclick(this);
  }
}

function h(tag, attrs = {}, children = []) {
  return new MockElement(tag, attrs, children);
}

function loadContentEngine({ freezeSetInterval = false } = {}) {
  const html = h('html', {}, [h('body', {}, [])]);
  const events = [];
  const connectedPorts = [];
  const messageListeners = [];
  const doc = {
    documentElement: html,
    get body() {
      return html.children[0];
    },
    title: 'Google Gemini',
    hidden: false,
    hasFocus: () => true,
    createElement: (tag) => h(tag),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    querySelector: (sel) => html.querySelector(sel),
    dispatchEvent: () => true,
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: freezeSetInterval ? (() => 0) : setInterval,
    clearInterval,
    Date,
    Math,
    URL,
    Uint8Array,
    Buffer,
    atob,
    Blob,
    File,
    Event: class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init?.bubbles); } },
    InputEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
        this.composed = Boolean(init?.composed);
        this.inputType = init?.inputType || '';
        this.data = init?.data ?? null;
      }
    },
    KeyboardEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
        this.composed = Boolean(init?.composed);
        this.key = init?.key || '';
      }
    },
    MouseEvent: class { constructor(type) { this.type = type; } },
    PointerEvent: class { constructor(type) { this.type = type; } },
    ClipboardEvent: class { constructor(type, init = {}) { this.type = type; this.clipboardData = init.clipboardData || null; } },
    DataTransfer: class {
      constructor() {
        this._data = new Map();
        this.files = [];
        this.items = {
          add: (file) => { this.files.push(file); },
        };
      }
      setData(kind, value) { this._data.set(kind, String(value)); }
      getData(kind) { return this._data.get(kind) ?? ''; }
    },
    location: { href: ['https:', '', 'gemini.google.com', 'app'].join('/'), pathname: '/app' },
    document: doc,
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { messageListeners.push(fn); } },
        connect({ name }) {
          const disconnectListeners = [];
          const port = {
            name,
            messages: [],
            postMessage(m) { this.messages.push(m); },
            onDisconnect: {
              addListener(fn) { disconnectListeners.push(fn); },
            },
            simulateDisconnect() {
              for (const fn of disconnectListeners) fn();
            },
          };
          connectedPorts.push(port);
          return port;
        },
        sendMessage(payload) {
          if (payload?.type === 'GWA_EVENT') events.push(payload.event);
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.window = {
    document: doc,
    location: sandbox.location,
    getComputedStyle: (el) => el.style || { display: 'block', visibility: 'visible', opacity: '1' },
    dispatchEvent: () => true,
  };
  sandbox.globalThis = sandbox;

  const code = readFileSync(join(extensionDir(), 'content.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'content.js' });
  return {
    dom: sandbox.GeminiWebAcpDOM,
    doc,
    body: doc.body,
    win: sandbox.window,
    events,
    connectedPorts,
    messageListeners,
    sendRuntimeMessage(msg) {
      let response = null;
      for (const listener of messageListeners) {
        listener(msg, {}, (res) => { response = res; });
      }
      return response;
    },
    location: sandbox.location,
  };
}

test('DOM engine extracts tables, blockquotes, language-* code fences, and deduplicated Google Search citations while excluding thoughts', () => {
  const { dom, body } = loadContentEngine();
  const citeA = ['https:', '', 'docs.example.org', 'spec'].join('/');
  const citeB = ['https:', '', 'research.example.org', 'paper'].join('/');

  const resp = h('model-response', {}, [
    h('model-thoughts', {}, [
      h('button', { 'aria-expanded': 'false' }, ['Show thinking']),
      h('div', { class: 'thoughts-content' }, [
        h('p', {}, ['Inspecting project layout and verifying table schema first.']),
        h('p', {}, ['Gemini 说']),
        h('p', {}, ['Another thought.\nGemini 说']),
      ]),
    ]),
    h('message-content', {}, [
      h('h2', {}, ['Audit Overview']),
      h('blockquote', {}, ['Zero regression on schema contracts.']),
      h('table', {}, [
        h('tr', {}, [h('th', {}, ['Feature']), h('th', {}, ['Rule | Scope'])]),
        h('tr', {}, [h('td', {}, ['Tables']), h('td', {}, ['Full Markdown'])]),
      ]),
      h('pre', {}, [
        h('code', { class: 'language-typescript' }, ['const ok: boolean = true;\n']),
      ]),
      h('p', {}, [
        'Inline reference ',
        h('a', { href: citeA }, ['Spec']),
        '.',
      ]),
    ]),
    h('sources-carousel', {}, [
      h('a', { href: citeA }, ['Duplicate Spec']),
      h('a', { href: citeB }, ['Research Paper']),
    ]),
  ]);
  body.appendChild(resp);

  const expanded = new WeakSet();
  const toggleBtn = resp.querySelector('model-thoughts button');
  let toggleClicked = false;
  toggleBtn.onclick = () => {
    toggleClicked = true;
    toggleBtn.setAttribute('aria-expanded', 'true');
  };
  dom.autoExpandThoughtsIfCollapsed(resp, expanded);
  assert.equal(toggleClicked, true);

  const thought = dom.extractThinkingText(resp);
  assert.equal(thought, 'Inspecting project layout and verifying table schema first.\nAnother thought.');

  const md = dom.extractResponseMarkdown(resp);
  assert.ok(!md.includes('Inspecting project layout'));
  assert.ok(md.includes('## Audit Overview'));
  assert.ok(md.includes('> Zero regression on schema contracts.'));
  assert.ok(md.includes('| Feature | Rule \\| Scope |\n| --- | --- |\n| Tables | Full Markdown |'));
  assert.ok(md.includes('```typescript\nconst ok: boolean = true;\n```'));
  assert.ok(md.includes(`**Sources:**\n- [Research Paper](${citeB})`));
  assert.ok(!md.includes('Duplicate Spec'));
});

test('Streaming holdback withholds incomplete code fences & table rows, and computeMarkdownDelta reconciles bold reflow', () => {
  const { dom } = loadContentEngine();

  const partialFence = 'Reading config:\n```json\n{"a":1}\n```';
  assert.equal(dom.holdBackStreamingMarkdown(partialFence, true), 'Reading config:\n```json\n{"a":1}');
  assert.equal(dom.holdBackStreamingMarkdown(partialFence, false), partialFence);

  const headerOnlyTable = 'Results:\n| Col A | Col B |\n| --- | --- |';
  assert.equal(dom.holdBackStreamingMarkdown(headerOnlyTable, true), 'Results:');

  const growingBodyTable = 'Results:\n| Col A | Col B |\n| --- | --- |\n| Done | 100 |\n| Typing | 4';
  assert.equal(
    dom.holdBackStreamingMarkdown(growingBodyTable, true),
    'Results:\n| Col A | Col B |\n| --- | --- |\n| Done | 100 |',
  );

  // Retroactive Angular bold reflow: "Key finding" becomes "**Key finding**: verified"
  // Emits ": verified" without stray unmatched "**" so previously streamed text concatenates cleanly.
  const prev = 'Summary: Key finding';
  const next = 'Summary: **Key finding**: verified';
  assert.equal(dom.computeMarkdownDelta(prev, next), ': verified');
  assert.equal(computeMonotonicStreamDelta(prev, next), ': verified');
  assert.equal(
    computeMonotonicStreamDelta('Summary: Key finding: verified', 'Summary: **Key finding**: verified.'),
    '.',
  );

  // Mid-document Google Search linkification / colon reflow before trailing Chinese inline-code span
  // (exact reproduction of acp-56faf459-e8c1f906 truncation at "生成的" -> "`app-modules.ts`")
  const reflowPrev =
    '前文双线交汇**的关键节点。\n- **边界（`adr-51.md:317-323`）**：：`bff/generate-modules.ts`（含 `b955da16b`）生成的';
  const reflowNextWithSpace =
    '前文**双线交汇**的关键节点。\n- **边界（[`adr-51.md:317-323`](https://www.google.com/search?q=adr-51)）**：`bff/generate-modules.ts`（含 `b955da16b`）生成的 `app-modules.ts` 与 `mfg-modules.ts` 尾段。';
  const reflowNextZeroSpace =
    '前文**双线交汇**的关键节点。\n- **边界（[`adr-51.md:317-323`](https://www.google.com/search?q=adr-51)）**：`bff/generate-modules.ts`（含 `b955da16b`）生成的`app-modules.ts` 与 `mfg-modules.ts` 尾段。';
  assert.equal(
    computeMonotonicStreamDelta(reflowPrev, reflowNextWithSpace),
    ' `app-modules.ts` 与 `mfg-modules.ts` 尾段。',
  );
  assert.equal(
    computeMonotonicStreamDelta(reflowPrev, reflowNextZeroSpace),
    '`app-modules.ts` 与 `mfg-modules.ts` 尾段。',
  );
  // Terminal ACP deduplication: when streamedText already reached the end despite earlier formatting drift, remaining delta is ''
  assert.equal(
    computeMonotonicStreamDelta(`${reflowPrev} \`app-modules.ts\` 与 \`mfg-modules.ts\` 尾段。`, reflowNextWithSpace),
    '',
  );

  // Bare .md:line-range and repo doc filenames unwrap from Google Search shells without misclassifying .md web domains
  assert.deepEqual(
    { ...dom.unwrapGoogleWrappedUrl('https://www.google.com/search?q=http://adr-51-package-by-feature-annotated.md:317-323') },
    { target: 'adr-51-package-by-feature-annotated.md:317-323', kind: 'code' },
  );
  assert.deepEqual(
    { ...dom.unwrapGoogleWrappedUrl('https://www.google.com/search?q=http://CLAUDE.md') },
    { target: 'CLAUDE.md', kind: 'code' },
  );
  assert.deepEqual(
    { ...dom.unwrapGoogleWrappedUrl('https://www.google.com/url?q=https://gov.md/en') },
    { target: 'https://gov.md/en', kind: 'http' },
  );
});

test('1400ms model discovery handles non-CDK menu diff, switches periodic table to List view, and switches Thinking Level', async () => {
  const { dom, body } = loadContentEngine();

  let menuContainer = null;
  const pickerBtn = h('button', {
    'data-test-id': 'bard-mode-menu-button',
    onclick: () => {
      // Simulate delayed custom menu outside .cdk-overlay-container opening initially in Periodic Table view
      setTimeout(() => {
        menuContainer = h('bard-mode-switcher-menu', {}, [
          h('button', {}, ['6 — C']),
          h('button', {
            onclick: () => {
              menuContainer.childNodes = [];
              menuContainer.appendChild(
                h('div', {
                  role: 'menuitemradio',
                  'aria-checked': 'true',
                }, [h('span', {}, ['Deeper analysis']), h('span', {}, ['4 Neon'])]),
              );
              menuContainer.appendChild(
                h('div', {
                  role: 'menuitemradio',
                  onclick: () => { pickerBtn.textContent = '4 Carbon Medium'; },
                }, [h('span', {}, ['Code & complex']), h('span', {}, ['4 Carbon'])]),
              );
              menuContainer.appendChild(
                h('div', { role: 'menuitemradio', 'aria-disabled': 'true' }, [
                  h('mat-icon', {}, ['lock']),
                  h('span', {}, ['Ultra tier']),
                ]),
              );
            },
          }, ['List view']),
        ]);
        body.appendChild(menuContainer);
      }, 40);
    },
  }, ['4 Neon Low']);
  body.appendChild(pickerBtn);

  assert.equal(dom.getActiveModelLabel(), '4 Neon');
  assert.equal(dom.getActiveThinkingLevel(), 'Low');

  const listed = await dom.listModels({ pollTimeoutMs: 400, pollStepMs: 25 });
  assert.equal(listed.ok, true);
  assert.equal(listed.models.length, 2);
  assert.equal(listed.models[0].label, 'Deeper analysis — 4 Neon');
  assert.equal(listed.models[1].label, 'Code & complex — 4 Carbon');

  // Dedicated thinking button switches thinking level cleanly
  if (menuContainer) menuContainer.remove();
  const thinkingBtn = h('button', {
    'aria-label': 'Thinking level',
    onclick: () => {
      const panel = h('div', { class: 'mat-mdc-menu-panel' }, [
        h('button', { role: 'menuitemradio', onclick: () => { pickerBtn.textContent = '4 Carbon High'; } }, ['High']),
        h('button', { role: 'menuitemradio' }, ['Low']),
      ]);
      body.appendChild(panel);
    },
  }, ['Medium']);
  body.appendChild(thinkingBtn);

  const switchedTl = await dom.switchThinkingLevel('high', { pollStepMs: 20 });
  assert.equal(switchedTl.ok, true);
  assert.equal(switchedTl.switched, true);
  assert.equal(dom.getActiveThinkingLevel(), 'High');
});

test('Page error detection, usage quota parser, and fast ERR_SEND_FAILED guard work deterministically', async () => {
  const { dom, body, events } = loadContentEngine();

  const quotaParsed = dom.scrapeUsageFromText(
    'Settings Usage limits Current usage 18% used Resets at 6:00 PM Weekly limit 42% used Resets Mon, Dec 15 Upgrade',
  );
  assert.equal(quotaParsed.found, true);
  assert.equal(quotaParsed.five_hour.used_percent, 18);
  assert.equal(quotaParsed.five_hour.remaining_percent, 82);
  assert.equal(quotaParsed.weekly.used_percent, 42);
  assert.equal(quotaParsed.weekly.remaining_percent, 58);

  const alertBanner = h('div', { role: 'alert' }, ['Conversation is too long. Context length exceeded.']);
  body.appendChild(alertBanner);
  assert.deepEqual({ ...dom.detectComposerOrPageError(null) }, {
    code: 'ERR_CONTEXT_LIMIT',
    detail: 'Conversation is too long. Context length exceeded.',
  });
  alertBanner.remove();

  // Disabled Send button triggers fast ERR_SEND_FAILED instead of hanging
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  const disabledSend = h('button', { class: 'send-button', disabled: true }, ['Send']);
  body.appendChild(editor);
  body.appendChild(disabledSend);

  await dom.runTurn({
    turnId: 't_fast_fail',
    sessionId: 's_fast_fail',
    text: 'hello',
    sendWaitMs: 60,
    ackTimeoutMs: 80,
    timeoutMs: 500,
  });

  const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_fast_fail');
  assert.ok(errEvt);
  assert.equal(errEvt.code, 'ERR_SEND_FAILED');
});

test('Composer injection waits for the async paste to land and never writes the prompt twice', async () => {
  const { dom, doc, body, events } = loadContentEngine();

  // Real Gemini applies a paste asynchronously; a sync length check sees nothing yet.
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  const pendingPastes = [];
  editor.dispatchEvent = (evt) => {
    if (evt?.type === 'paste' && evt.clipboardData) {
      pendingPastes.push(evt.clipboardData.getData?.('text/plain') ?? '');
    }
    return true;
  };
  body.appendChild(editor);

  const inserted = [];
  doc.execCommand = (cmd, _ui, text) => {
    if (cmd === 'insert-text') {
      inserted.push(text);
      editor.textContent = (editor.textContent || '') + text;
    } else if (cmd === 'delete') {
      editor.textContent = '';
    }
    return true;
  };

  const turn = dom.runTurn({
    turnId: 't_once',
    sessionId: 's_once',
    text: 'PROMPT_ONCE',
    sendWaitMs: 40,
    ackTimeoutMs: 60,
    timeoutMs: 400,
  });

  // Paste lands only after the composer's first check, and inserts at the caret.
  await new Promise((r) => setTimeout(r, 40));
  for (const text of pendingPastes) editor.textContent = (editor.textContent || '') + text;
  await turn;

  const occurrences = (editor.textContent.match(/PROMPT_ONCE/g) || []).length;
  assert.equal(
    occurrences,
    1,
    `prompt written ${occurrences} times: paste=${JSON.stringify(pendingPastes)} exec=${JSON.stringify(inserted)}`,
  );
  assert.ok(!events.some((e) => e.type === 'TURN_ERROR' && e.code === 'ERR_INPUT_FAILED'));
});

test('Background worker hot-reinjects content scripts, guards last-tab browser exit, and isolates stale /app SPA tabs', async () => {
  let nextTabId = 10;
  const tabs = new Map([[10, { id: 10, windowId: 1, url: ['https:', '', 'gemini.google.com', 'app', 'oldchat123'].join('/'), status: 'complete' }]]);
  const injectedTabs = new Set();
  const createdTabs = [];
  let staleMode = false;

  const chromeMock = {
    runtime: {
      getURL: (p) => p,
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
    },
    storage: {
      local: { async get() { return {}; } },
      session: { async get() { return {}; }, async set() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    windows: {
      async get(id) { return { id }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
      async create({ url }) {
        const id = ++nextTabId;
        const t = { id, windowId: 1, url, status: 'complete' };
        tabs.set(id, t);
        return { id: 1, tabs: [t] };
      },
    },
    scripting: {
      async executeScript({ target }) {
        injectedTabs.add(target.tabId);
      },
    },
    tabs: {
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {} },
      async get(id) {
        if (!tabs.has(id)) throw new Error('No tab');
        return tabs.get(id);
      },
      async query() {
        return [...tabs.values()];
      },
      async create({ windowId = 1, url, active = true }) {
        const id = ++nextTabId;
        const t = { id, windowId, url, active, status: 'complete' };
        tabs.set(id, t);
        createdTabs.push(t);
        injectedTabs.add(id);
        return t;
      },
      async update(id, patch) {
        const cur = tabs.get(id);
        if (!cur) throw new Error('No tab');
        Object.assign(cur, patch);
        return cur;
      },
      async remove(id) {
        tabs.delete(id);
      },
      async sendMessage(tabId, msg) {
        if (!injectedTabs.has(tabId)) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        if (msg.type === 'GWA_DOM_STATUS') {
          const isStale = staleMode && tabId === 10;
          return {
            ok: true,
            url: tabs.get(tabId)?.url || '',
            editorReady: true,
            userTurns: isStale ? 3 : 0,
            responseCount: isStale ? 3 : 0,
            stopVisible: false,
          };
        }
        return { ok: true, echoed: msg.type };
      },
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const bgCode = readFileSync(join(extensionDir(), 'background.js'), 'utf8');
  vm.runInNewContext(bgCode, sandbox, { filename: 'background.js' });
  const bg = sandbox.GeminiWebAcpBackground;

  bg.sessionTabs.set('unbound', { sessionId: 'unbound', tabId: 10, conversationUrl: null, generating: false, activeTurnId: null });
  bg.tabSessions.set(10, 'unbound');
  bg.managedTabIds.add(10);
  await bg.ensureSessionTab({ sessionId: 'unbound' });
  assert.equal(tabs.get(10).url, 'https://gemini.google.com/app');
  tabs.get(10).url = ['https:', '', 'gemini.google.com', 'app', 'oldchat123'].join('/');
  bg.sessionTabs.delete('unbound');

  // 1) Hot reinjection when tab 10 existed prior to extension load
  const pingRes = await bg.sendTabMessageWithRetry(10, { type: 'GWA_PING' }, {
    maxWaitMs: 600,
    retryIntervalMs: 20,
    reinjectWaitMs: 20,
  });
  assert.equal(pingRes.ok, true);
  assert.equal(injectedTabs.has(10), true);

  // 2) Stale /app SPA DOM on newChat: true isolates into a brand-new tab & closes stale tab 10
  bg.sessionTabs.set('sess_1', {
    sessionId: 'sess_1',
    tabId: 10,
    conversationUrl: tabs.get(10).url,
    activeTurnId: null,
    generating: false,
    updatedAt: Date.now(),
  });
  bg.tabSessions.set(10, 'sess_1');
  bg.managedTabIds.add(10);
  staleMode = true;

  const isolated = await bg.ensureSessionTab({
    sessionId: 'sess_1',
    newChat: true,
    blankTimeoutMs: 120,
  });
  assert.notEqual(isolated.tabId, 10);
  assert.equal(tabs.has(10), false);
  assert.equal(tabs.has(isolated.tabId), true);

  // 3) safeCloseTab creates chrome://newtab/ before closing the sole remaining tab in the browser
  assert.equal(tabs.size, 1);
  const closedLast = await bg.safeCloseTab(isolated.tabId);
  assert.equal(closedLast, true);
  assert.equal(tabs.size, 1);
  assert.equal([...tabs.values()][0].url, 'chrome://newtab/');
});

test('MV3 gwa-keepalive port reconnects after SW disconnect and getTurnState caches settled outcomes', async () => {
  const { dom, body, connectedPorts } = loadContentEngine();

  const port1 = dom.ensureKeepalivePort();
  assert.equal(port1.name, 'gwa-keepalive');
  assert.equal(connectedPorts.length, 1);
  port1.simulateDisconnect();
  const port2 = dom.ensureKeepalivePort();
  assert.equal(connectedPorts.length, 2);
  assert.notEqual(port2, port1);

  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  const disabledSend = h('button', { class: 'send-button', disabled: true }, ['Send']);
  body.appendChild(editor);
  body.appendChild(disabledSend);

  await dom.runTurn({
    turnId: 't_cached_err',
    sessionId: 's_cached',
    text: 'probe',
    sendWaitMs: 40,
    ackTimeoutMs: 50,
    timeoutMs: 300,
  });

  const cached = dom.getTurnState('t_cached_err');
  assert.equal(cached.status, 'error');
  assert.equal(cached.code, 'ERR_SEND_FAILED');
  assert.equal(dom.getTurnState('t_nonexistent').status, 'unknown');
});

test('Task/Chat pill pairing ignores sidebar chat titles and skips clicking an already-active Task pill', async () => {
  const { dom, body } = loadContentEngine();

  let sidebarClicked = false;
  const sidebar = h('conversations-list', {}, [
    h('a', { onclick: () => { sidebarClicked = true; } }, ['Task']),
    h('a', { onclick: () => { sidebarClicked = true; } }, ['Chat']),
  ]);
  body.appendChild(sidebar);

  // Lone sidebar links must never pair as mode pills
  assert.equal(dom.findChatModeButtons().task, null);
  assert.equal(sidebarClicked, false);

  let taskClicks = 0;
  const chatBtn = h('button', { role: 'tab', 'aria-selected': 'false' }, ['Chat']);
  const taskBtn = h('button', {
    role: 'tab',
    'aria-selected': 'true',
    onclick: () => {
      taskClicks += 1;
      chatBtn.setAttribute('aria-selected', 'false');
      taskBtn.setAttribute('aria-selected', 'true');
    },
  }, ['Task']);
  const toggleGroup = h('div', { class: 'mode-toggle-bar' }, [chatBtn, taskBtn]);
  body.appendChild(toggleGroup);

  const alreadyActive = await dom.ensureChatOrTaskMode('task', { switchWaitMs: 10, pickerWaitMs: 0 });
  assert.equal(alreadyActive.found, true);
  assert.equal(alreadyActive.active, true);
  assert.equal(alreadyActive.switched, false);
  assert.equal(taskClicks, 0);

  // When Chat is currently active, ensureChatOrTaskMode('task') clicks Task exactly once
  chatBtn.setAttribute('aria-selected', 'true');
  taskBtn.setAttribute('aria-selected', 'false');
  const switched = await dom.ensureChatOrTaskMode('task', { switchWaitMs: 10, pickerWaitMs: 0 });
  assert.equal(switched.switched, true);
  assert.equal(taskClicks, 1);
  assert.equal(sidebarClicked, false);
});

test('Async paste lands without double-writing and dropped first Send click auto-resends cleanly', async () => {
  const { dom, doc, body, events } = loadContentEngine();

  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  const pendingPastes = [];
  editor.dispatchEvent = (evt) => {
    if (evt?.type === 'paste' && evt.clipboardData) {
      const txt = evt.clipboardData.getData?.('text/plain') ?? '';
      pendingPastes.push(txt);
      setTimeout(() => {
        editor.textContent = (editor.textContent || '') + txt;
      }, 35);
    }
    return true;
  };
  doc.execCommand = (cmd, _ui, txt) => {
    if (cmd === 'insertText' || cmd === 'insert-text') {
      editor.textContent = (editor.textContent || '') + txt;
    } else if (cmd === 'delete') {
      editor.textContent = '';
    }
    return true;
  };

  let sendClicks = 0;
  const sendBtn = h('button', {
    class: 'send-button',
    onclick: () => {
      sendClicks += 1;
      // Drop the 1st synthetic click; accept on the automatic resend click!
      if (sendClicks >= 2) {
        const submittedText = editor.textContent;
        editor.textContent = '';
        body.appendChild(h('user-query', {}, [submittedText]));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['Delivered on auto-resend'])]),
        ]));
      }
    },
  }, ['Send']);
  body.appendChild(editor);
  body.appendChild(sendBtn);

  await dom.runTurn({
    turnId: 't_async_resend',
    sessionId: 's_async_resend',
    text: '[gwa:11223344aabb]\nASYNC_PASTE_ONCE',
    pasteWaitMs: 110,
    sendWaitMs: 50,
    resendAfterMs: 70,
    ackTimeoutMs: 400,
    finishedChromeGraceMs: 50,
    settleMs: 50,
    timeoutMs: 1500,
  });

  assert.equal(pendingPastes.length, 1);
  assert.equal(sendClicks, 2);
  const userBubble = body.querySelector('user-query');
  assert.equal((userBubble.textContent.match(/ASYNC_PASTE_ONCE/g) || []).length, 1);
  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_async_resend');
  assert.ok(doneEvt);
  assert.equal(doneEvt.finalText, 'Delivered on auto-resend');
});

test('Foreign conversation marker and mid-stream tab navigation abort immediately to prevent crosstalk', async () => {
  // 1) Foreign [gwa:...] bubble detected during submit acknowledgment
  {
    const { dom, body, events } = loadContentEngine();
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        // Tab unexpectedly hydrated a different session's bubble
        body.appendChild(h('user-query', {}, ['[gwa:ffff9999eeee]\nOther session question']));
      },
    }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_foreign_guard',
      sessionId: 's_guard_1',
      text: '[gwa:aaaa1111bbbb]\nMy prompt',
      pasteWaitMs: 15,
      sendWaitMs: 40,
      ackTimeoutMs: 250,
      timeoutMs: 800,
    });

    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_foreign_guard');
    assert.ok(errEvt);
    assert.equal(errEvt.code, 'ERR_FOREIGN_CONVERSATION');
    assert.match(errEvt.detail, /reason=foreign_marker/);
  }

  // 2) Mid-stream navigation to another /app/<id> aborts with ERR_TAB_NAVIGATED
  {
    const { dom, body, events, location } = loadContentEngine();
    const urlA = ['https:', '', 'gemini.google.com', 'app', 'chat_alpha_001'].join('/');
    const urlB = ['https:', '', 'gemini.google.com', 'app', 'chat_beta_002'].join('/');
    location.href = urlA;

    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const stopBtn = h('button', { 'aria-label': 'Stop response' }, ['Stop']);
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        body.appendChild(h('user-query', {}, ['[gwa:1234abcd5678]\nContinue']));
        body.appendChild(stopBtn);
        setTimeout(() => {
          location.href = urlB;
        }, 50);
      },
    }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_nav_guard',
      sessionId: 's_guard_2',
      conversationUrl: urlA,
      newChat: false,
      text: '[gwa:1234abcd5678]\nContinue',
      pasteWaitMs: 15,
      sendWaitMs: 40,
      ackTimeoutMs: 300,
      finishedChromeGraceMs: 50,
    settleMs: 80,
      timeoutMs: 1200,
    });

    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_nav_guard');
    assert.ok(errEvt);
    assert.equal(errEvt.code, 'ERR_TAB_NAVIGATED');
  }

  // 3) Follow-up tool-result prompt mentioning [gwa:...] in body (no leading marker) must not false-positive
  {
    const { dom, body, events } = loadContentEngine();
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        body.appendChild(h('user-query', {}, ['[Local WebCodex Tool Results]\n[Tool #1: run_shell | status=ok]\nstdout: ok']));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['All good from follow-up'])]),
        ]));
      },
    }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_body_marker_safe',
      sessionId: 's_guard_3',
      text: '[Local WebCodex Tool Results]\n[Tool #1: run_shell | status=ok]\nstdout: [gwa:deadbeef0001] old log line',
      pasteWaitMs: 15,
      sendWaitMs: 40,
      ackTimeoutMs: 300,
      finishedChromeGraceMs: 40,
      settleMs: 40,
      timeoutMs: 1000,
    });

    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_body_marker_safe');
    assert.equal(errEvt, undefined);
    const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_body_marker_safe');
    assert.ok(doneEvt);
    assert.equal(doneEvt.finalText, 'All good from follow-up');
  }

  // 4) Lazy history prepending BOTH older user-query and older model-response above lastBefore* must not
  // trigger ERR_FOREIGN_CONVERSATION or bind targetResp to the previous reply
  {
    const { dom, body, events } = loadContentEngine();
    const prevQuery = h('user-query', {}, ['[gwa:111122223333]\nPrevious turn prompt']);
    body.appendChild(prevQuery);
    body.appendChild(h('model-response', {}, [h('message-content', {}, [h('p', {}, ['Previous reply'])])]));
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        const olderQuery = h('user-query', {}, ['[gwa:000011112222]\nOlder history prompt']);
        const olderResp = h('model-response', {}, [h('message-content', {}, [h('p', {}, ['Older history reply'])])]);
        body.children.unshift(olderQuery, olderResp);
        olderQuery.parentNode = body;
        olderResp.parentNode = body;
        setTimeout(() => {
          body.appendChild(h('user-query', {}, ['[Local WebCodex Tool Results]\nCurrent follow-up prompt']));
          body.appendChild(h('model-response', {}, [
            h('message-content', {}, [h('p', {}, ['Fresh reply after lazy hydration'])]),
          ]));
        }, 40);
      },
    }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_lazy_history_safe',
      sessionId: 's_guard_4',
      text: '[Local WebCodex Tool Results]\nCurrent follow-up prompt',
      pasteWaitMs: 15,
      sendWaitMs: 40,
      ackTimeoutMs: 400,
      finishedChromeGraceMs: 40,
      settleMs: 40,
      timeoutMs: 1200,
    });

    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_lazy_history_safe');
    assert.equal(errEvt, undefined);
    const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_lazy_history_safe');
    assert.ok(doneEvt);
    assert.equal(doneEvt.finalText, 'Fresh reply after lazy hydration');
  }

  // 5) Dropped send + lazy history prepending older user-query/model-response must fail with ERR_SEND_FAILED
  // instead of falsely accepting submission and returning the previous turn's reply
  {
    const { dom, body, events } = loadContentEngine();
    body.appendChild(h('user-query', {}, ['[gwa:111122223333]\nPrevious turn prompt']));
    body.appendChild(h('model-response', {}, [h('message-content', {}, [h('p', {}, ['Previous reply'])])]));
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        const olderQuery = h('user-query', {}, ['[gwa:000011112222]\nOlder history prompt']);
        const olderResp = h('model-response', {}, [h('message-content', {}, [h('p', {}, ['Older history reply'])])]);
        body.children.unshift(olderQuery, olderResp);
        olderQuery.parentNode = body;
        olderResp.parentNode = body;
      },
    }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_lazy_history_dropped_send',
      sessionId: 's_guard_5',
      text: '[Local WebCodex Tool Results]\nDropped follow-up prompt',
      pasteWaitMs: 15,
      sendWaitMs: 40,
      ackTimeoutMs: 180,
      resendAfterMs: 10_000,
      finishedChromeGraceMs: 40,
      settleMs: 40,
      timeoutMs: 800,
    });

    const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_lazy_history_dropped_send');
    assert.equal(doneEvt, undefined);
    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_lazy_history_dropped_send');
    assert.ok(errEvt);
    assert.equal(errEvt.code, 'ERR_SEND_FAILED');
  }
});

test('Mangled Google code-filename links unwrap cleanly and unclosed code fences hold completion until closed', async () => {
  const { dom, body, events } = loadContentEngine();

  const googleSearchPy = `${['https:', '', 'www.google.com', 'search'].join('/')}?q=${encodeURIComponent(['http:', '', 'server.py'].join('/'))}`;
  const googleUrlTs = `${['https:', '', 'www.google.com', 'url'].join('/')}?q=${encodeURIComponent(['http:', '', 'src', 'daemon.mjs:191'].join('/'))}`;
  const geminiRelCode = ['https:', '', 'gemini.google.com', 'app', 'src', 'harness.mjs#L42'].join('/');
  const realDocsUrl = ['https:', '', 'docs.example.org', 'guide.html'].join('/');

  assert.equal(dom.unwrapMangledWebCodeUrl(googleSearchPy), 'server.py');
  assert.equal(dom.unwrapMangledWebCodeUrl(googleUrlTs), 'src/daemon.mjs:191');
  assert.equal(dom.unwrapMangledWebCodeUrl(geminiRelCode), 'src/harness.mjs#L42');
  assert.equal(dom.unwrapMangledWebCodeUrl(realDocsUrl), '');

  const resp = h('model-response', {}, [
    h('message-content', {}, [
      h('p', {}, [
        'Edited ',
        h('a', { href: googleSearchPy }, ['server.py']),
        ', ',
        h('a', { href: googleUrlTs }, ['src/daemon.mjs:191']),
        ', and ',
        h('a', { href: geminiRelCode }, [h('code', {}, ['src/harness.mjs#L42'])]),
        '. See ',
        h('a', { href: realDocsUrl }, ['Guide']),
        '.',
      ]),
    ]),
    h('sources-carousel', {}, [
      h('a', { href: googleSearchPy }, ['server.py']),
    ]),
  ]);
  body.appendChild(resp);

  const md = dom.extractResponseMarkdown(resp);
  assert.ok(md.includes('[server.py](server.py)'));
  assert.ok(md.includes('[src/daemon.mjs:191](src/daemon.mjs:191)'));
  assert.ok(md.includes('`src/harness.mjs#L42`'));
  assert.ok(md.includes(`[Guide](${realDocsUrl})`));
  assert.ok(!md.includes('google.com/search'));
  assert.ok(!md.includes('**Sources:**'));
  resp.remove();

  // Unclosed fence holds completion after Stop disappears until closing ``` arrives
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  const msgParagraph = h('p', {}, ['Here is the config:\n```json\n{"ok":true}']);
  const sendBtn = h('button', {
    class: 'send-button',
    onclick: () => {
      body.appendChild(h('user-query', {}, ['Show config']));
      body.appendChild(h('model-response', {}, [
        h('message-content', {}, [msgParagraph]),
      ]));
      // Closing fence flushes 130ms after Stop is already gone (> settleMs=50ms, < maxUnclosedFenceWaitMs=400ms)
      setTimeout(() => {
        msgParagraph.textContent = 'Here is the config:\n```json\n{"ok":true}\n```';
      }, 130);
    },
  }, ['Send']);
  body.appendChild(editor);
  body.appendChild(sendBtn);

  await dom.runTurn({
    turnId: 't_fence_hold',
    sessionId: 's_fence_hold',
    text: 'Show config',
    pasteWaitMs: 15,
    sendWaitMs: 40,
    ackTimeoutMs: 250,
    finishedChromeGraceMs: 50,
    settleMs: 50,
    maxUnclosedFenceWaitMs: 400,
    timeoutMs: 1500,
  });

  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_fence_hold');
  assert.ok(doneEvt);
  assert.equal(dom.hasUnclosedFence(doneEvt.finalText), false);
  assert.ok(doneEvt.finalText.endsWith('```'));
});

test('Image attachment pastes File via DataTransfer, waits for upload spinner before clicking Send, and falls back to <input type="file">', async () => {
  const TINY_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  // 1) Primary DataTransfer ClipboardEvent('paste') path + upload spinner wait + prompt text preservation
  {
    const { dom, body, events } = loadContentEngine();
    const composerBox = h('div', { class: 'input-area-container' }, []);
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    composerBox.appendChild(editor);

    const pastedFiles = [];
    let spinnerClearedBeforeSend = false;
    let spinnerEl = null;

    editor.addEventListener('paste', (evt) => {
      const files = evt.clipboardData?.files || [];
      if (files.length > 0) {
        for (const f of files) pastedFiles.push(f);
        spinnerEl = h('mat-progress-spinner', {}, []);
        const preview = h('uploader-file-preview', {}, [spinnerEl]);
        composerBox.appendChild(preview);
        setTimeout(() => {
          spinnerEl.remove();
        }, 70);
      }
      const plain = evt.clipboardData?.getData?.('text/plain') || '';
      if (plain) {
        editor.textContent = (editor.textContent || '') + plain;
      }
    });

    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        spinnerClearedBeforeSend = !dom.hasUploadSpinner();
        const submittedText = editor.textContent;
        editor.textContent = '';
        body.appendChild(h('user-query', {}, [submittedText]));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['Inspected pasted UI screenshot.'])]),
        ]));
      },
    }, ['Send']);
    body.appendChild(composerBox);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_img_paste',
      sessionId: 's_img_paste',
      text: '[gwa:aabbcc112233]\nCheck layout alignment',
      images: [{ mimeType: 'image/png', dataBase64: TINY_PNG_B64, filename: 'shot.png' }],
      imagePreviewWaitMs: 250,
      imageUploadTimeoutMs: 600,
      pasteWaitMs: 60,
      sendWaitMs: 80,
      ackTimeoutMs: 300,
      finishedChromeGraceMs: 50,
    settleMs: 50,
      timeoutMs: 1500,
    });

    assert.equal(pastedFiles.length, 1);
    assert.equal(pastedFiles[0].name, 'shot.png');
    assert.equal(pastedFiles[0].type, 'image/png');
    assert.equal(pastedFiles[0].size, 8);
    assert.equal(spinnerClearedBeforeSend, true, 'Send must wait until composer upload spinner disappears');
    assert.match(body.querySelector('user-query').textContent, /Check layout alignment/);
    const done = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_img_paste');
    assert.ok(done);
    assert.equal(done.finalText, 'Inspected pasted UI screenshot.');
  }

  // 2) Fallback <input type="file"> path when paste produces no preview chip
  {
    const { dom, body, events } = loadContentEngine();
    const composerBox = h('div', { class: 'input-area-container' }, []);
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const fileInput = h('input', { type: 'file', accept: 'image/*' }, []);
    let inputChangeCount = 0;
    fileInput.addEventListener('change', () => {
      inputChangeCount += 1;
      composerBox.appendChild(h('div', { class: 'file-preview' }, []));
    });
    composerBox.appendChild(editor);
    composerBox.appendChild(fileInput);

    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        const submittedText = editor.textContent;
        editor.textContent = '';
        body.appendChild(h('user-query', {}, [submittedText]));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['Uploaded via file input fallback.'])]),
        ]));
      },
    }, ['Send']);
    body.appendChild(composerBox);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_img_input_fallback',
      sessionId: 's_img_input_fallback',
      text: '[gwa:ccdd44556677]\nDescribe fallback image',
      images: [{ mimeType: 'image/jpeg', dataBase64: TINY_PNG_B64, filename: 'photo.jpg' }],
      imagePreviewWaitMs: 90,
      imageUploadTimeoutMs: 400,
      pasteWaitMs: 25,
      sendWaitMs: 80,
      ackTimeoutMs: 300,
      finishedChromeGraceMs: 50,
      settleMs: 50,
      timeoutMs: 1500,
    });

    assert.equal(inputChangeCount, 1);
    assert.equal(fileInput.files.length, 1);
    assert.equal(fileInput.files[0].name, 'photo.jpg');
    const done = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_img_input_fallback');
    assert.ok(done);
    assert.equal(done.finalText, 'Uploaded via file input fallback.');
  }

  // 3) Counterexample: when neither paste preview nor <input type="file"> accepts the attachment, fail closed with ERR_IMAGE_UPLOAD_FAILED
  {
    const { dom, body, events } = loadContentEngine();
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', { class: 'send-button' }, ['Send']);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_img_fail_closed',
      sessionId: 's_img_fail_closed',
      text: 'Should not send silently without image',
      images: [{ mimeType: 'image/png', dataBase64: TINY_PNG_B64 }],
      imagePreviewWaitMs: 60,
      imageUploadTimeoutMs: 150,
      timeoutMs: 600,
    });

    const errEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_img_fail_closed');
    assert.ok(errEvt);
    assert.equal(errEvt.code, 'ERR_IMAGE_UPLOAD_FAILED');
  }
});

test('native confirmation cards verify fingerprint and click allow or deny accurately', () => {
  const { dom, body } = loadContentEngine();
  const allow = h('button', {}, ['Allow once']);
  const deny = h('button', {}, ['Deny']);
  allow.onclick = () => { allow.clicked = true; };
  deny.onclick = () => { deny.clicked = true; };
  const card = h('remy-confirmation-card-v2', {}, [
    h('div', { class: 'button-group' }, [deny, allow]),
  ]);
  body.appendChild(card);

  const described = dom.describeConfirmationCards();
  assert.equal(described.allowLabel, 'Allow once');
  assert.equal(described.denyLabel, 'Deny');
  assert.ok(described.labels.includes('Deny'));

  // Mismatched fingerprint refuses to click a swapped card
  const mismatched = dom.clickConfirmationCard({ allow: true, fingerprint: 'stale-other-card' });
  assert.equal(mismatched.clicked, false);
  assert.equal(mismatched.reason, 'card_changed');
  assert.equal(allow.clicked, undefined);

  const clickedAllow = dom.clickConfirmationCard({ allow: true, fingerprint: described.fingerprint });
  assert.equal(clickedAllow.clicked, true);
  assert.equal(clickedAllow.label, 'Allow once');
  assert.equal(allow.clicked, true);
  assert.equal(deny.clicked, undefined);

  const clickedDeny = dom.clickConfirmationCard({ allow: false, fingerprint: described.fingerprint });
  assert.equal(clickedDeny.clicked, true);
  assert.equal(clickedDeny.label, 'Deny');
  assert.equal(deny.clicked, true);
});

test('a card with only a deny button is never clicked for allow and reports nothing', () => {
  const { dom, body } = loadContentEngine();
  const onlyDeny = h('button', {}, ['拒绝']);
  onlyDeny.onclick = () => { onlyDeny.clicked = true; };
  body.appendChild(h('remy-confirmation-card-v2', {}, [
    h('div', { class: 'button-group' }, [h('button', {}, ['不允许']), onlyDeny]),
  ]));

  assert.equal(dom.describeConfirmationCards(), null);
  const clicked = dom.clickConfirmationCard({ allow: true });
  assert.equal(clicked.clicked, false);
  assert.equal(onlyDeny.clicked, undefined);
});

test('allow once never clicks an always-allow or unrecognized button', () => {
  const { dom, body } = loadContentEngine();
  const always = h('button', {}, ['Always allow']);
  always.onclick = () => { always.clicked = true; };
  body.appendChild(h('remy-confirmation-card-v2', {}, [h('div', { class: 'button-group' }, [h('button', {}, ['Deny']), always])]));
  const card = dom.describeConfirmationCards();
  const result = dom.clickConfirmationCard({ allow: true, fingerprint: card.fingerprint });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, 'no_allow_button');
  assert.equal(always.clicked, undefined);
});

test('a rewritten thought emits only from the changed line boundary without splitting words or repeating prior lines', () => {
  const { dom } = loadContentEngine();
  const first = 'Initiated a request.\nListing your T3 projects to locate';
  const second = 'Initiated a request.\nListing your T3 projects to locate demo-app and local test samples';
  const appended = dom.computeThoughtUpdate(first, second);
  assert.equal(appended.replace, false);
  assert.equal(`${first}${appended.delta}`, second);

  // A rewrite of only the last line resends that line, not the whole unchanged block.
  const rewritten = dom.computeThoughtUpdate(second, 'Initiated a request.\nListing projects in demo-app, sample-lib, and docs');
  assert.equal(rewritten.replace, true);
  assert.equal(rewritten.delta, 'Listing projects in demo-app, sample-lib, and docs');
  assert.ok(!rewritten.delta.startsWith('emo-app'));
  assert.ok(!rewritten.delta.includes('Initiated a request'), 'unchanged lines must not repeat');

  // A single-line rewrite never resends the earlier lines either.
  const single = dom.computeThoughtUpdate('step one\nstep two\nstep three', 'step one\nstep two\nstep 3');
  assert.equal(single.replace, true);
  assert.equal(single.delta, 'step 3');
});

test('a stale card fingerprint never clicks, and a deny click picks a deny button', () => {
  const { dom, body } = loadContentEngine();
  const allow = h('button', {}, ['Allow once']);
  const deny = h('button', {}, ['Deny']);
  allow.onclick = () => { allow.clicked = true; };
  deny.onclick = () => { deny.clicked = true; };
  body.appendChild(h('remy-confirmation-card-v2', {}, [
    h('div', { class: 'button-group' }, [deny, allow]),
  ]));
  const fp = dom.describeConfirmationCards().fingerprint;

  const stale = dom.clickConfirmationCard({ allow: true, fingerprint: 'a-different-card' });
  assert.equal(stale.clicked, false);
  assert.equal(stale.reason, 'card_changed');
  assert.equal(allow.clicked, undefined);
  assert.equal(dom.clickConfirmationCard({ allow: true }).clicked, false);

  const rejected = dom.clickConfirmationCard({ allow: false, fingerprint: fp });
  assert.equal(rejected.clicked, true);
  assert.equal(rejected.action, 'deny');
  assert.equal(deny.clicked, true);
  assert.equal(allow.clicked, undefined);
});

function loadBackground({ tabs, onUpdatedListeners }) {
  const injectedTabs = new Set(tabs.keys());
  const sentEvents = [];
  const chromeMock = {
    runtime: { id: 'test-extension', getURL: (p) => p, onMessage: { addListener() {} }, onInstalled: { addListener() {} } },
    storage: {
      local: { async get() { return {}; } },
      session: { async get() { return {}; }, async set() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    windows: {
      async get(id) { return { id }; },
      async getAll() { return [{ id: 1, tabs: [...tabs.values()] }]; },
      async create({ url }) { const t = { id: 99, windowId: 1, url, status: 'complete' }; tabs.set(99, t); return { id: 1, tabs: [t] }; },
    },
    scripting: { async executeScript({ target }) { injectedTabs.add(target.tabId); } },
    tabs: {
      onUpdated: { addListener(fn) { onUpdatedListeners.push(fn); }, removeListener() {} },
      onRemoved: { addListener() {} },
      async get(id) { if (!tabs.has(id)) throw new Error('No tab'); return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async create({ windowId = 1, url, active = true }) {
        const id = 99;
        if (active) {
          for (const sibling of tabs.values()) {
            if (sibling.windowId === windowId) sibling.active = false;
          }
        }
        const t = { id, windowId, url, active, status: 'complete' };
        tabs.set(id, t);
        injectedTabs.add(id);
        return t;
      },
      async update(id, patch) {
        const cur = tabs.get(id);
        if (!cur) throw new Error('No tab');
        if (patch?.active) {
          for (const sibling of tabs.values()) {
            if (sibling.windowId === cur.windowId && sibling.id !== id) sibling.active = false;
          }
        }
        Object.assign(cur, patch);
        return cur;
      },
      async remove(id) { tabs.delete(id); },
      async sendMessage(tabId, msg) {
        if (!injectedTabs.has(tabId)) throw new Error('Receiving end does not exist.');
        if (msg.type === 'GWA_DOM_STATUS') {
          return { ok: true, url: tabs.get(tabId)?.url || '', editorReady: true, userTurns: 0, responseCount: 0, stopVisible: false };
        }
        return { ok: true, echoed: msg.type };
      },
    },
  };
  // Keep the auto-started rotation loop and reconnect timers from holding the test process open.
  const unrefSetInterval = (fn, ms) => { const h = setInterval(fn, ms); h.unref?.(); return h; };
  const unrefSetTimeout = (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; };
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor() {
      this.readyState = FakeWebSocket.OPEN;
      FakeWebSocket.last = this;
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) { sentEvents.push(JSON.parse(String(raw))); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
  }
  const sandbox = {
    console,
    fetch: async () => ({ ok: true, json: async () => ({ wsUrl: 'ws://127.0.0.1:1/ws/extension', token: 'test' }) }),
    setTimeout: unrefSetTimeout,
    clearTimeout,
    setInterval: unrefSetInterval,
    clearInterval,
    Date,
    Math,
    WebSocket: FakeWebSocket,
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'background.js'), 'utf8'), sandbox, { filename: 'background.js' });
  const bg = sandbox.GeminiWebAcpBackground;
  // The module connects on load; let that settle so wsSend has an open socket to write to.
  const ready = new Promise((r) => setTimeout(r, 0));
  return { bg, chromeMock, sentEvents, injectedTabs, ready };
}

test('Tab URL updates rebind only the first /app -> /app/<id> migration and report other navigation as drift', async () => {
  const tabs = new Map([[10, { id: 10, windowId: 1, url: 'https://gemini.google.com/app', status: 'complete' }]]);
  const listeners = [];
  const { bg, sentEvents, ready } = loadBackground({ tabs, onUpdatedListeners: listeners });
  await ready;

  bg.sessionTabs.set('sess', { sessionId: 'sess', tabId: 10, conversationUrl: 'https://gemini.google.com/app', activeTurnId: 'turn_1', generating: true, allowUrlMigration: true, updatedAt: 0 });
  bg.tabSessions.set(10, 'sess');
  bg.managedTabIds.add(10);
  assert.equal(listeners.length, 1);
  const fire = (url) => listeners[0](10, { url }, { ...tabs.get(10), url });

  // Expected first-turn migration: /app -> /app/<new id> rebinds and announces TAB_URL_MIGRATED.
  fire('https://gemini.google.com/app/first0001');
  assert.equal(bg.sessionTabs.get('sess').conversationUrl, 'https://gemini.google.com/app/first0001');
  assert.ok(sentEvents.some((e) => e.type === 'TAB_URL_MIGRATED' && e.conversationId === 'first0001'));

  // A later navigation to a different conversation is drift even while a turn runs: the binding
  // must not move, because that turn no longer owns a migration.
  fire('https://gemini.google.com/app/other0002');
  assert.equal(bg.sessionTabs.get('sess').conversationUrl, 'https://gemini.google.com/app/first0001');
  const drift = sentEvents.find((e) => e.type === 'TAB_CONVERSATION_DRIFT');
  assert.ok(drift, 'drift event expected');
  assert.equal(drift.boundConversationId, 'first0001');
  assert.equal(drift.actualConversationId, 'other0002');
  assert.equal(drift.turnId, 'turn_1');

  // Re-opening the bound conversation is a no-op, not drift.
  const before = sentEvents.length;
  fire('https://gemini.google.com/app/first0001');
  assert.equal(sentEvents.length, before);
});

test('ensureSessionTab refuses a managed tab that left its bound conversation', async () => {
  const tabs = new Map([[10, { id: 10, windowId: 1, url: 'https://gemini.google.com/app/other0002', status: 'complete' }]]);
  const { bg } = loadBackground({ tabs, onUpdatedListeners: [] });
  bg.sessionTabs.set('sess', { sessionId: 'sess', tabId: 10, conversationUrl: 'https://gemini.google.com/app/bound0001', activeTurnId: null, generating: false, updatedAt: 0 });
  bg.tabSessions.set(10, 'sess');
  bg.managedTabIds.add(10);

  await assert.rejects(
    () => bg.ensureSessionTab({ sessionId: 'sess' }),
    (err) => err.code === 'ERR_TAB_CONVERSATION_DRIFT',
  );
  // The binding is preserved rather than adopted from the drifted tab.
  assert.equal(bg.sessionTabs.get('sess').conversationUrl, 'https://gemini.google.com/app/bound0001');
});

test('a new turn never submits while the previous answer is still stopping', async () => {
  const { dom, doc, body } = loadContentEngine();
  // The page still shows Stop, and a pending confirmation dialog asks whether to cancel.
  const stop = h('button', { 'aria-label': 'Stop response', class: 'send-button' }, []);
  body.appendChild(stop);
  const dismiss = h('button', {}, ['Wait']);
  dismiss.onclick = () => { dismiss.clicked = true; };
  body.appendChild(h('div', { role: 'dialog' }, [
    h('p', {}, ['Cancel generating a response?']),
    dismiss,
  ]));

  assert.equal(dom.isStopButtonVisible(), true);
  assert.equal(dom.hasPendingCancelDialog(), true);

  const idle = await dom.waitForComposerIdle({ timeoutMs: 300, pollMs: 20 });
  assert.equal(idle.ok, false);
  assert.equal(idle.reason, 'still_generating');
  assert.equal(dismiss.clicked, true, 'the cancel dialog must be dismissed safely');
  assert.equal(stop.clicked, undefined, 'the stop button itself is never pressed to force idle');
});

test('an idle composer starts immediately and the cancel dialog is never force-confirmed', async () => {
  const { dom, body } = loadContentEngine();
  const started = Date.now();
  const idle = await dom.waitForComposerIdle({ timeoutMs: 5000, pollMs: 20 });
  assert.equal(idle.ok, true);
  assert.ok(Date.now() - started < 1000, 'idle page must not wait out the timeout');

  // Only a destructive "Cancel" button: the dialog must not be clicked by the bridge.
  const destructive = h('button', {}, ['Cancel']);
  destructive.onclick = () => { destructive.clicked = true; };
  body.appendChild(h('div', { role: 'dialog' }, [
    h('p', {}, ['Cancel generating a response?']),
    destructive,
  ]));
  assert.equal(dom.hasPendingCancelDialog(), true);
  const closed = dom.dismissCancelDialog();
  assert.equal(closed.dismissed, false);
  assert.equal(destructive.clicked, undefined);
});

test('a mid-answer re-render without the stop button never ends the turn early', async () => {
  const { dom, body, events } = loadContentEngine();
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  body.appendChild(editor);

  const paragraph = h('p', {}, ['第一行']);
  const sendBtn = h('button', {
    class: 'send-button',
    onclick: () => {
      body.appendChild(h('user-query', {}, ['写两行']));
      const response = h('model-response', {}, [h('message-content', {}, [paragraph])]);
      body.appendChild(response);
      // The stop button is gone for a beat while the page re-renders, and the second line has
      // not been written yet. The old idle window (50ms) would have finished here.
      setTimeout(() => {
        paragraph.textContent = '第一行\n第二行';
        // Only now does Gemini attach its evaluation chrome.
        response.appendChild(h('button', { 'aria-label': '复制' }, []));
      }, 300);
    },
  }, ['Send']);
  body.appendChild(sendBtn);

  await dom.runTurn({
    turnId: 't_no_early_end',
    sessionId: 's_no_early_end',
    text: '写两行',
    pasteWaitMs: 15,
    sendWaitMs: 40,
    ackTimeoutMs: 250,
    // Keep the default 8s grace: the point is that a 50ms idle window cannot end the answer.
    settleMs: 50,
    timeoutMs: 2000,
  });

  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_no_early_end');
  assert.ok(doneEvt, 'turn should finish');
  assert.ok(doneEvt.finalText.includes('第二行'), `answer was cut short: ${JSON.stringify(doneEvt.finalText)}`);
});

test('post-reload multi-tab window adoption and minimized/active tab guards never spawn extra windows or unminimize Dock windows', async () => {
  const appBase = ['https:', '', 'gemini.google.com', 'app'].join('/');
  const extUrl = ['chrome:', '', 'extensions'].join('/');
  let windowCreateCalls = 0;
  let windowState = 'normal';
  let nextId = 50;
  const tabUpdatePatches = [];
  const tabs = new Map([
    [11, { id: 11, windowId: 7, url: `${appBase}/existing_conv_01`, active: false, status: 'complete' }],
    [12, { id: 12, windowId: 7, url: extUrl, active: true, status: 'complete' }],
  ]);
  const injected = new Set([11, 12]);

  const chromeMock = {
    runtime: { getURL: (p) => p, onMessage: { addListener() {} }, onInstalled: { addListener() {} } },
    storage: { local: { async get() { return {}; } }, session: { async get() { return {}; }, async set() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    windows: {
      async get(id) { return { id, state: windowState, focused: false }; },
      async getAll() { return [{ id: 7, state: windowState, focused: false, tabs: [...tabs.values()] }]; },
      async create({ url }) {
        windowCreateCalls += 1;
        const id = ++nextId;
        const t = { id, windowId: 99, url, active: true, status: 'complete' };
        tabs.set(id, t);
        return { id: 99, focused: false, tabs: [t] };
      },
      async update(id, patch) { return { id, ...patch }; },
    },
    scripting: { async executeScript({ target }) { injected.add(target.tabId); } },
    tabs: {
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {} },
      async get(id) { if (!tabs.has(id)) throw new Error('No tab'); return tabs.get(id); },
      async query({ active } = {}) {
        const list = [...tabs.values()];
        return active === undefined ? list : list.filter((t) => Boolean(t.active) === active);
      },
      async create({ windowId = 7, url, active = true }) {
        const id = ++nextId;
        if (active) {
          for (const item of tabs.values()) item.active = false;
        }
        const t = { id, windowId, url, active, status: 'complete' };
        tabs.set(id, t);
        injected.add(id);
        return t;
      },
      async update(id, patch) {
        const cur = tabs.get(id);
        if (!cur) throw new Error('No tab');
        tabUpdatePatches.push({ id, patch: { ...patch } });
        if (patch.active) {
          for (const item of tabs.values()) item.active = false;
        }
        Object.assign(cur, patch);
        return cur;
      },
      async remove(id) { tabs.delete(id); },
      async sendMessage(tabId, msg) {
        if (!injected.has(tabId)) throw new Error('No content script');
        if (msg.type === 'GWA_DOM_STATUS') {
          return { ok: true, url: tabs.get(tabId)?.url || '', editorReady: true, userTurns: 0, responseCount: 0, stopVisible: false };
        }
        return { ok: true, echoed: msg.type };
      },
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    chrome: chromeMock,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(extensionDir(), 'background.js'), 'utf8'), sandbox, { filename: 'background.js' });
  const bg = sandbox.GeminiWebAcpBackground;

  // 1) After extension reload, managedTabIds is empty while window 7 has 2 tabs (Gemini + chrome://extensions).
  // Opening a new session must adopt window 7 instead of calling chrome.windows.create, and must preserve tab 11.
  const sessA = await bg.ensureSessionTab({ sessionId: 'sess_after_reload', newChat: false });
  assert.equal(windowCreateCalls, 0, 'existing multi-tab window must be adopted without spawning a new window');
  assert.equal(tabs.get(11).url, `${appBase}/existing_conv_01`, 'existing conversation tab must not be clobbered');
  assert.equal(tabs.get(sessA.tabId).windowId, 7);
  assert.equal(tabs.get(sessA.tabId).active, true);

  // 2) Calling activateTabQuietly on an already-active tab performs zero chrome.tabs.update calls.
  const updatesBefore = tabUpdatePatches.length;
  const activatedAgain = await bg.activateTabQuietly(sessA.tabId);
  assert.equal(activatedAgain, false);
  assert.equal(tabUpdatePatches.length, updatesBefore);

  // 3) When the user minimizes window 7 to the Dock, opening another session creates a background tab (active: false)
  // and activateTabQuietly refuses to unminimize the window.
  windowState = 'minimized';
  const sessB = await bg.ensureSessionTab({ sessionId: 'sess_while_minimized', newChat: false });
  assert.equal(windowCreateCalls, 0);
  assert.equal(tabs.get(sessB.tabId).active, false, 'new tab in minimized window must stay active: false');
  assert.equal(await bg.activateTabQuietly(sessB.tabId), false, 'minimized window must not be activated');
});

test('inline code-block Copy button inside message-content never triggers premature TURN_DONE when Stop flickers', async () => {
  const { dom, body, events } = loadContentEngine();
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  body.appendChild(editor);

  const codeCopyBtn = h('button', { 'aria-label': '复制' }, ['Copy']);
  const codeBlock = h('code-block', {}, [
    h('div', { class: 'code-block-decoration' }, [h('span', {}, ['js']), codeCopyBtn]),
    h('pre', {}, [h('code', {}, ['const a = 1;'])]),
  ]);
  const msgContent = h('message-content', {}, [codeBlock]);
  const response = h('model-response', {}, [msgContent]);

  // Direct predicate check: inline code-block Copy button is NOT response-footer evaluation chrome.
  assert.equal(dom.hasFinishedAnswerChrome(response), false);

  const sendBtn = h('button', {
    class: 'send-button',
    onclick: () => {
      body.appendChild(h('user-query', {}, ['给出代码并解释']));
      body.appendChild(response);
      // Stop button is absent for 220ms while Gemini streams the post-code explanation paragraph;
      // the inline code-block Copy button is already visible inside message-content!
      setTimeout(() => {
        msgContent.appendChild(h('p', {}, ['代码之后的完整结论段落。']));
        response.appendChild(h('div', { class: 'response-footer' }, [
          h('button', { 'aria-label': '回答得很好' }, []),
        ]));
      }, 220);
    },
  }, ['Send']);
  body.appendChild(sendBtn);

  await dom.runTurn({
    turnId: 't_code_copy_no_truncate',
    sessionId: 's_code_copy_no_truncate',
    text: '给出代码并解释',
    pasteWaitMs: 15,
    sendWaitMs: 40,
    ackTimeoutMs: 250,
    settleMs: 40,
    chromeSettleMs: 40,
    timeoutMs: 2000,
  });

  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_code_copy_no_truncate');
  assert.ok(doneEvt, 'turn should finish after footer evaluation chrome settles');
  assert.ok(doneEvt.finalText.includes('const a = 1;'));
  assert.ok(
    doneEvt.finalText.includes('代码之后的完整结论段落。'),
    `inline code-block Copy button truncated the answer: ${JSON.stringify(doneEvt.finalText)}`,
  );
});

test('keep-awake.js MAIN-world tampering is permanently removed while ISOLATED-world GWA_TICK_TURN IPC drives background turns and APPROVAL_CARD_CLEARED', async () => {
  // 1) Zero MAIN-world script injection in manifest.json or background.js
  const manifest = JSON.parse(readFileSync(join(extensionDir(), 'manifest.json'), 'utf8'));
  const backgroundSrc = readFileSync(join(extensionDir(), 'background.js'), 'utf8');
  assert.equal(existsSync(join(extensionDir(), 'keep-awake.js')), false);
  assert.ok(manifest.content_scripts.every((entry) => entry.world !== 'MAIN'));
  assert.ok(manifest.content_scripts.every((entry) => !entry.js.includes('keep-awake.js')));
  assert.equal(backgroundSrc.includes('keep-awake.js'), false);
  assert.equal(backgroundSrc.includes("world: 'MAIN'"), false);

  // 2) Even when page setInterval is completely frozen (occluded/minimized tab without MutationObserver),
  // Service Worker GWA_TICK_TURN IPC advances checkProgress(), reports APPROVAL_REQUEST + APPROVAL_CARD_CLEARED,
  // and settles TURN_DONE cleanly!
  const { dom, body, events, sendRuntimeMessage } = loadContentEngine({ freezeSetInterval: true });
  const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
  let cardEl = null;
  let respEl = null;
  const sendBtn = h('button', {
    class: 'send-button',
    onclick: () => {
      const submitted = editor.textContent;
      editor.textContent = '';
      body.appendChild(h('user-query', {}, [submitted]));
      cardEl = h('remy-confirmation-card-v2', {}, [
        h('div', { class: 'button-group' }, [
          h('button', {}, ['Deny']),
          h('button', {}, ['Allow once']),
        ]),
      ]);
      body.appendChild(cardEl);
    },
  }, ['Send']);
  body.appendChild(editor);
  body.appendChild(sendBtn);

  const turnPromise = dom.runTurn({
    turnId: 't_isolated_tick',
    sessionId: 's_isolated_tick',
    text: '[gwa:887766554433]\nRun background tick test',
    pasteWaitMs: 15,
    sendWaitMs: 40,
    ackTimeoutMs: 250,
    settleMs: 30,
    chromeSettleMs: 20,
    timeoutMs: 2000,
  });

  await new Promise((r) => setTimeout(r, 90));
  // Frozen setInterval means no progress poll ran yet; trigger ISOLATED-world GWA_TICK_TURN IPC!
  const tick1 = sendRuntimeMessage({ type: 'GWA_TICK_TURN', turnId: 't_isolated_tick' });
  assert.deepEqual({ ...tick1 }, { ok: true, running: true });
  const approvalEvt = events.find((e) => e.type === 'APPROVAL_REQUEST' && e.turnId === 't_isolated_tick');
  assert.ok(approvalEvt, 'GWA_TICK_TURN should detect pending native confirmation card');

  // User clicks directly on the webpage -> card disappears and final answer + footer chrome render
  cardEl.remove();
  respEl = h('model-response', {}, [
    h('message-content', {}, [h('p', {}, ['Completed via ISOLATED-world IPC tick.'])]),
    h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy response' }, [])]),
  ]);
  body.appendChild(respEl);

  sendRuntimeMessage({ type: 'GWA_TICK_TURN', turnId: 't_isolated_tick' });
  assert.ok(
    events.some((e) => e.type === 'APPROVAL_CARD_CLEARED' && e.fingerprint === approvalEvt.fingerprint),
    'clearing a reported native confirmation card must emit APPROVAL_CARD_CLEARED',
  );

  await new Promise((r) => setTimeout(r, 45));
  sendRuntimeMessage({ type: 'GWA_TICK_TURN', turnId: 't_isolated_tick' });
  await turnPromise;

  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_isolated_tick');
  assert.ok(doneEvt);
  assert.equal(doneEvt.finalText, 'Completed via ISOLATED-world IPC tick.');
  assert.deepEqual(
    { ...sendRuntimeMessage({ type: 'GWA_TICK_TURN', turnId: 't_isolated_tick' }) },
    { ok: true, running: false },
  );
});

test('unfocused composer re-acquires live editor after model switch, anchors Selection Range before insertText, and classifies encountered-an-error snackbar/reply as ERR_UPSTREAM_PAGE', async () => {
  // 1) Re-acquiring remounted editor after model switch + Selection Range required by execCommand
  {
    const { dom, doc, body, win, events } = loadContentEngine();
    let currentRangeTarget = null;
    win.getSelection = () => ({
      removeAllRanges() { currentRangeTarget = null; },
      addRange(r) { currentRangeTarget = r.target; },
    });
    doc.createRange = () => ({
      target: null,
      selectNodeContents(el) { this.target = el; },
      collapse() {},
    });

    const staleEditor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const liveEditor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    // Simulate paste ignored in unfocused window; execCommand succeeds ONLY when Selection Range targets liveEditor
    staleEditor.dispatchEvent = () => true;
    liveEditor.dispatchEvent = () => true;

    doc.execCommand = (cmd, _ui, val) => {
      if (!currentRangeTarget || currentRangeTarget !== liveEditor) return false;
      if (cmd === 'delete') {
        liveEditor.textContent = '';
        return true;
      }
      if (cmd === 'insertText') {
        liveEditor.textContent = (liveEditor.textContent || '') + val;
        return true;
      }
      if (cmd === 'insertLineBreak') {
        liveEditor.textContent = `${liveEditor.textContent || ''}\n`;
        return true;
      }
      return false;
    };

    const pickerBtn = h('button', {
      'aria-label': 'Model picker',
      onclick: () => {
        // Opening/selecting Carbon remounts the composer editor node
        if (staleEditor.parentElement === body) {
          staleEditor.remove();
          body.appendChild(liveEditor);
        }
        const menu = h('div', { class: 'cdk-overlay-container' }, [
          h('button', {
            role: 'menuitemradio',
            onclick: () => { pickerBtn.textContent = 'Carbon'; },
          }, ['Carbon']),
        ]);
        body.appendChild(menu);
      },
    }, ['Hydrogen']);

    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        const submitted = liveEditor.textContent;
        if (!submitted.trim()) return;
        liveEditor.textContent = '';
        body.appendChild(h('user-query', {}, [submitted]));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['OK from remounted editor'])]),
          h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy response' }, [])]),
        ]));
      },
    }, ['Send']);

    body.appendChild(pickerBtn);
    body.appendChild(staleEditor);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_remount_range',
      sessionId: 's_remount_range',
      model: 'Carbon',
      text: '[gwa:ccddeeff1122]\nLine 1\nLine 2',
      pasteWaitMs: 20,
      sendWaitMs: 60,
      ackTimeoutMs: 300,
      settleMs: 30,
      chromeSettleMs: 20,
      timeoutMs: 1500,
    });

    const userBubble = body.querySelector('user-query');
    assert.ok(userBubble, 'remounted liveEditor should receive and submit prompt');
    assert.ok(userBubble.textContent.includes('Line 1\nLine 2'));
    const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_remount_range');
    assert.ok(doneEvt);
    assert.equal(doneEvt.finalText, 'OK from remounted editor');
  }

  // 2) "I encountered an error doing what you asked. Could you try again?" in snackbar or response -> ERR_UPSTREAM_PAGE
  {
    const { dom, body } = loadContentEngine();
    const snack = h('simple-snack-bar', {}, ['I encountered an error doing what you asked. Could you try again?']);
    body.appendChild(snack);
    const snackErr = dom.detectComposerOrPageError(null);
    assert.deepEqual({ ...snackErr }, {
      code: 'ERR_UPSTREAM_PAGE',
      detail: 'I encountered an error doing what you asked. Could you try again?',
    });
    snack.remove();

    const cannedResp = h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['I encountered an error doing what you asked. Could you try again?'])]),
    ]);
    body.appendChild(cannedResp);
    assert.deepEqual({ ...dom.detectComposerOrPageError(cannedResp) }, {
      code: 'ERR_UPSTREAM_PAGE',
      detail: 'I encountered an error doing what you asked. Could you try again?',
    });
  }
});

test('scrapeManualTurns strips Chinese/English user-query accessibility prefixes and filters internal ReAct tool turns, while background & popup sync preferences cleanly', async () => {
  // 1) content.js scrapeManualTurns strips "你说 " / "You said " before filtering internal tool/protocol messages
  {
    const { dom, body } = loadContentEngine();
    const anchorQuery = h('user-query', {}, [
      h('span', { class: 'cdk-visually-hidden' }, ['你说']),
      h('div', { class: 'user-query-text' }, ['你说 [gwa:aa11bb22cc33]\n请检查配置']),
    ]);
    const anchorResp = h('model-response', {}, [h('message-content', {}, [h('p', {}, ['好的，正在读取'])])]);

    const internalToolQuery = h('user-query', {}, [
      h('div', { class: 'user-query-text' }, ['你说 [Local WebCodex Tool Results]\npackage.json ok']),
    ]);
    const internalToolResp = h('model-response', {}, [h('message-content', {}, [h('p', {}, ['工具结果已收到'])])]);

    const internalProtoErrQuery = h('user-query', {}, [
      h('div', { class: 'user-query-text' }, ['You said [Local Tool Protocol Error] Nonce mismatch']),
    ]);
    const internalProtoErrResp = h('model-response', {}, [h('message-content', {}, [h('p', {}, ['重试调用'])])]);

    const manualUserQuery = h('user-query', {}, [
      h('div', { class: 'user-query-text' }, ['你说 顺便解释一下为什么这里要用 2.5s 退避？']),
    ]);
    const manualUserResp = h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['因为本地回环重连不需要 15s 长退避。'])]),
    ]);

    body.appendChild(anchorQuery);
    body.appendChild(anchorResp);
    body.appendChild(internalToolQuery);
    body.appendChild(internalToolResp);
    body.appendChild(internalProtoErrQuery);
    body.appendChild(internalProtoErrResp);
    body.appendChild(manualUserQuery);
    body.appendChild(manualUserResp);

    const synced = Array.from(dom.scrapeManualTurns('gwa:aa11bb22cc33'), (item) => ({ ...item }));
    assert.deepEqual(synced, [
      {
        prompt: '顺便解释一下为什么这里要用 2.5s 退避？',
        reply: '因为本地回环重连不需要 15s 长退避。',
      },
    ]);
  }

  // 2) background.js reconnect backoff caps at 2500ms & popup.js renders toggle + env-lock state and syncs SET_PREFERENCES
  {
    const tabs = new Map();
    const { bg, sentEvents, ready } = loadBackground({ tabs, onUpdatedListeners: [] });
    await ready;

    assert.deepEqual(
      [0, 1, 2, 3, 4, 8].map((n) => bg.computeReconnectDelayMs(n)),
      [500, 1000, 2000, 2500, 2500, 2500],
    );

    const updated = await bg.setBridgePreferences({ autoLaunchBrowser: false });
    assert.equal(updated.ok, true);
    assert.equal(updated.preferences.autoLaunchBrowser, false);
    assert.ok(sentEvents.some((e) => e.type === 'SET_PREFERENCES' && e.preferences.autoLaunchBrowser === false));

    bg.applyRemotePreferences({
      autoLaunchBrowser: true,
      persistedAutoLaunchBrowser: false,
      lockedByEnv: true,
      updatedAt: 999,
    });
    assert.deepEqual({ ...bg.getBridgePreferences() }, {
      autoLaunchBrowser: true,
      persistedAutoLaunchBrowser: false,
      lockedByEnv: true,
      updatedAt: 999,
    });

    // Verify popup.js rendering & interaction in zero-dep VM sandbox
    const elems = {
      statusDot: { className: '' },
      statusText: { textContent: '' },
      autoLaunchToggle: {
        checked: true,
        disabled: false,
        listeners: {},
        addEventListener(k, fn) { this.listeners[k] = fn; },
      },
      envLockHint: { style: { display: 'none' } },
      poolMeta: { textContent: '' },
      reconnectBtn: {
        listeners: {},
        addEventListener(k, fn) { this.listeners[k] = fn; },
      },
    };
    const popupMessages = [];
    const popupSandbox = {
      document: {
        getElementById(id) { return elems[id] || null; },
      },
      chrome: {
        runtime: {
          async sendMessage(msg) {
            popupMessages.push(msg);
            if (msg.type === 'GWA_POPUP_GET_STATUS') {
              return {
                ok: true,
                wsConnected: true,
                managedTabCount: 2,
                generatingCount: 1,
                preferences: bg.getBridgePreferences(),
              };
            }
            if (msg.type === 'GWA_POPUP_SET_PREFERENCES') {
              return bg.setBridgePreferences({ autoLaunchBrowser: msg.autoLaunchBrowser });
            }
            return { ok: true };
          },
        },
      },
    };
    popupSandbox.self = popupSandbox;
    popupSandbox.globalThis = popupSandbox;
    vm.runInNewContext(readFileSync(join(extensionDir(), 'popup.js'), 'utf8'), popupSandbox, { filename: 'popup.js' });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(elems.statusDot.className, 'dot online');
    assert.equal(elems.statusText.textContent, '已连接 Daemon');
    assert.equal(elems.autoLaunchToggle.checked, true);
    assert.equal(elems.autoLaunchToggle.disabled, true);
    assert.equal(elems.envLockHint.style.display, 'block');
    assert.equal(elems.poolMeta.textContent, '受管标签页：2（生成中 1）');
  }
});

test('readOfficialQuota opens /usage directly, activates quietly only when idle, restores active tab, and parses decimal percentages', async () => {
  // 1) Idle window: silently activates /usage tab and restores prior active tab without focusing window
  {
    const tabs = new Map([
      [10, { id: 10, windowId: 1, url: 'https://gemini.google.com/app', active: true, status: 'complete' }],
    ]);
    const { bg, chromeMock, ready } = loadBackground({ tabs, onUpdatedListeners: [] });
    await ready;

    const createdSpecs = [];
    const activatedOrder = [];
    let windowFocusedCalls = 0;
    chromeMock.windows.update = async () => {
      windowFocusedCalls += 1;
    };
    const origCreate = chromeMock.tabs.create.bind(chromeMock.tabs);
    chromeMock.tabs.create = async (spec) => {
      createdSpecs.push({ ...spec });
      return origCreate(spec);
    };
    const origUpdate = chromeMock.tabs.update.bind(chromeMock.tabs);
    chromeMock.tabs.update = async (id, patch) => {
      if (patch?.active) activatedOrder.push(id);
      return origUpdate(id, patch);
    };
    chromeMock.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'GWA_SCRAPE_USAGE') return { ok: true, found: false };
      if (msg.type === 'GWA_OPEN_AND_SCRAPE_USAGE') {
        assert.equal(tabs.get(tabId)?.url, 'https://gemini.google.com/usage');
        assert.equal(tabs.get(tabId)?.active, true, 'quota tab is unthrottled while window is idle');
        return {
          ok: true,
          found: true,
          five_hour: { status: 'ready', used_percent: 1, remaining_percent: 99 },
          weekly: { status: 'ready', used_percent: 0, remaining_percent: 100 },
        };
      }
      return { ok: true };
    };

    bg.sessionTabs.set('idle_sess', {
      sessionId: 'idle_sess',
      tabId: 10,
      conversationUrl: 'https://gemini.google.com/app',
      activeTurnId: null,
      generating: false,
      updatedAt: 0,
    });
    bg.managedTabIds.add(10);

    const quotaRes = await bg.readOfficialQuota({ stepSleepMs: 10, maxPolls: 2 });
    assert.equal(quotaRes.found, true);
    assert.equal(createdSpecs.length, 1);
    assert.equal(createdSpecs[0].url, 'https://gemini.google.com/usage');
    assert.equal(createdSpecs[0].active, false);
    assert.deepEqual(activatedOrder, [99, 10]);
    assert.equal(tabs.get(10)?.active, true, 'prior active tab must be restored before closing temp tab');
    assert.equal(tabs.has(99), false, 'temporary /usage tab must be closed');
    assert.equal(windowFocusedCalls, 0, 'must never steal OS window focus');

    // 2) Active streaming turn: never steals active-tab state away from a generating tab
    activatedOrder.length = 0;
    bg.sessionTabs.get('idle_sess').generating = true;
    chromeMock.tabs.sendMessage = async (tabId, msg) => {
      if (msg.type === 'GWA_OPEN_AND_SCRAPE_USAGE') {
        assert.equal(tabs.get(tabId)?.active, false, 'must stay backgrounded while a turn streams');
        assert.equal(tabs.get(10)?.active, true);
        return { ok: true, found: false, page_path: '/usage' };
      }
      return { ok: true };
    };
    const whileGenerating = await bg.readOfficialQuota({ stepSleepMs: 10, maxPolls: 1 });
    assert.equal(whileGenerating.found, false);
    assert.deepEqual(activatedOrder, []);
    assert.equal(tabs.get(10)?.active, true);
    assert.equal(tabs.has(99), false);
  }

  // 3) Direct /usage route async hydration + decimal percentage parsing + page_path diagnostics
  {
    const { dom, body, location } = loadContentEngine();
    location.pathname = '/usage';
    location.href = ['https:', '', 'gemini.google.com', 'usage'].join('/');

    // Empty /usage reports page_path without clicking non-existent menus
    const emptyUsage = await dom.openSettingsAndScrapeUsage({ stepSleepMs: 15, maxPolls: 2, bootTimeoutMs: 40 });
    assert.equal(emptyUsage.found, false);
    assert.equal(emptyUsage.page_path, '/usage');

    // Async Angular hydration on /usage renders zh-CN layout with decimal percentages
    let rogueMenuClicked = false;
    body.appendChild(h('button', {
      onclick: () => { rogueMenuClicked = true; },
    }, ['设置和帮助']));
    setTimeout(() => {
      body.appendChild(h('main', {}, [
        'ULTRA 方案的用量限额 当前用量 已使用 0.5% 重置时间：12:29 每周限额 重置时间：11月23日15:29 还剩 98.75%',
      ]));
    }, 20);

    const hydrated = await dom.openSettingsAndScrapeUsage({ stepSleepMs: 20, maxPolls: 5, bootTimeoutMs: 60 });
    assert.equal(rogueMenuClicked, false, '/usage route must poll directly without clicking settings menu');
    assert.equal(hydrated.found, true);
    assert.equal(hydrated.five_hour.used_percent, 0.5);
    assert.equal(hydrated.five_hour.remaining_percent, 99.5);
    assert.equal(hydrated.five_hour.reset_display, '12:29');
    assert.equal(hydrated.weekly.remaining_percent, 98.75);
    assert.equal(hydrated.weekly.used_percent, 1.25);
    assert.equal(hydrated.weekly.reset_display, '11月23日15:29');
  }
});

test('unfocused Quill composer (hasFocus=false) preserves tracked <p> Block blot, awaits MutationObserver microtask before bubbling input, and enables Send button', async () => {
  const { dom, doc, body, events } = loadContentEngine();
  doc.hidden = true;
  doc.hasFocus = () => false;

  // Unfocused window: execCommand fails and Quill ignores synthetic paste because document.hasFocus() === false.
  doc.execCommand = () => false;

  const trackedBlotP = h('p', {}, []);
  const editor = h('div', { class: 'ql-editor ql-blank', contenteditable: 'true' }, [trackedBlotP]);
  const richTextarea = h('rich-textarea', {}, [editor]);

  // Simulate Quill's asynchronous MutationObserver: internal Delta updates ONLY in a microtask
  // after trackedBlotP's textContent is mutated in-place (destroying trackedBlotP breaks the blot).
  let quillInternalDelta = '';
  const origTextDescriptor = Object.getOwnPropertyDescriptor(MockElement.prototype, 'textContent');
  Object.defineProperty(trackedBlotP, 'textContent', {
    get() {
      return origTextDescriptor.get.call(this);
    },
    set(v) {
      origTextDescriptor.set.call(this, v);
      queueMicrotask(() => {
        if (editor.children[0] === trackedBlotP) {
          quillInternalDelta = editor.children.map((p) => p.textContent).join('\n');
        }
      });
    },
  });

  const sendBtn = h('button', {
    class: 'send-button mat-mdc-button-disabled',
    disabled: true,
    'aria-disabled': 'true',
    onclick: () => {
      if (sendBtn.disabled) return;
      const submitted = quillInternalDelta;
      quillInternalDelta = '';
      trackedBlotP.innerHTML = '<br>';
      body.appendChild(h('user-query', {}, [submitted]));
      body.appendChild(h('model-response', {}, [
        h('message-content', {}, [h('p', {}, ['T3_REAL_JOURNEY_TURN1_OK'])]),
        h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy response' }, [])]),
      ]));
    },
  }, ['Send']);

  // Angular RichTextarea listens on <rich-textarea> for bubbled InputEvent('input') and reads quillInternalDelta.
  richTextarea.addEventListener('input', () => {
    if (quillInternalDelta.trim().length > 0) {
      sendBtn.disabled = false;
      sendBtn.setAttribute('aria-disabled', 'false');
      sendBtn.className = 'send-button';
    }
  });

  body.appendChild(h('input-area-v2', {}, [richTextarea, sendBtn]));

  await dom.runTurn({
    turnId: 't_unfocused_quill',
    sessionId: 's_unfocused_quill',
    mode: 'chat',
    text: '[gwa:deadbeef0123]\nReply with T3_REAL_JOURNEY_TURN1_OK',
    pasteWaitMs: 30,
    sendWaitMs: 250,
    ackTimeoutMs: 400,
    settleMs: 30,
    chromeSettleMs: 20,
    timeoutMs: 1500,
  });

  assert.equal(editor.children[0], trackedBlotP, 'Quill initial <p> Block blot must be preserved in-place');
  assert.equal(/\bql-blank\b/.test(editor.className), false, 'ql-blank class must be stripped');
  const doneEvt = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_unfocused_quill');
  assert.ok(doneEvt, `expected TURN_DONE, got events: ${JSON.stringify(events)}`);
  assert.equal(doneEvt.finalText, 'T3_REAL_JOURNEY_TURN1_OK');

  // Counterexample: permanently disabled Send button emits self-diagnosing [diag: ...] metadata on ERR_SEND_FAILED
  sendBtn.disabled = true;
  sendBtn.setAttribute('aria-disabled', 'true');
  sendBtn.className = 'send-button mat-mdc-button-disabled';
  richTextarea._listeners.clear();

  await dom.runTurn({
    turnId: 't_diag_send_fail',
    sessionId: 's_unfocused_quill',
    mode: 'chat',
    text: 'Blocked prompt',
    pasteWaitMs: 15,
    sendWaitMs: 40,
    ackTimeoutMs: 60,
    timeoutMs: 400,
  });

  const failEvt = events.find((e) => e.type === 'TURN_ERROR' && e.turnId === 't_diag_send_fail');
  assert.ok(failEvt);
  assert.equal(failEvt.code, 'ERR_SEND_FAILED');
  assert.match(failEvt.detail, /\[diag: sent=false, editorChars=14, sendBtns=1, disabled=true, hidden=true, focus=false\]/);

  // Mid-line prose ```json and ````json` spans do not count as unclosed CommonMark fences
  assert.equal(
    dom.hasUnclosedFence("Let's restart the ```json block—wait: I already started typing ````json` in the stream!"),
    false,
  );
  assert.equal(dom.hasUnclosedFence('```json\n{"gwa_mcp_call":{"nonce":"abc"}}'), true);
  assert.equal(dom.hasUnclosedFence('```json\n{"gwa_mcp_call":{"nonce":"abc"}}\n```'), false);
});

test('explicit stop wait confirms Gemini two-option cancel dialog (ZH & EN) and settles idle for steering', async () => {
  const { dom, body } = loadContentEngine();

  const stopZh = h('button', { 'aria-label': '停止回答', class: 'send-button' }, []);
  body.appendChild(stopZh);
  const keepZh = h('button', {}, ['继续生成']);
  keepZh.onclick = () => { keepZh.clicked = true; };
  const confirmZh = h('button', {}, ['取消生成']);
  const dialogZh = h('div', { role: 'dialog' }, [
    h('p', {}, ['要取消生成回答吗？']),
    keepZh,
    confirmZh,
  ]);
  confirmZh.onclick = () => {
    confirmZh.clicked = true;
    dialogZh.remove();
    stopZh.remove();
  };
  body.appendChild(dialogZh);

  const idleZh = await dom.waitForComposerIdle({ timeoutMs: 500, pollMs: 20, confirmCancel: true });
  assert.equal(idleZh.ok, true);
  assert.equal(confirmZh.clicked, true);
  assert.equal(keepZh.clicked, undefined);
  assert.equal(dom.isStopButtonVisible(), false);
  assert.equal(dom.hasPendingCancelDialog(), false);

  const stopEn = h('button', { 'aria-label': 'Stop response', class: 'send-button' }, []);
  body.appendChild(stopEn);
  const keepEn = h('button', {}, ['Keep generating']);
  keepEn.onclick = () => { keepEn.clicked = true; };
  const confirmEn = h('button', {}, ['Cancel']);
  const dialogEn = h('div', { role: 'dialog' }, [
    h('p', {}, ['Cancel generating a response?']),
    keepEn,
    confirmEn,
  ]);
  confirmEn.onclick = () => {
    confirmEn.clicked = true;
    dialogEn.remove();
    stopEn.remove();
  };
  body.appendChild(dialogEn);

  const idleEn = await dom.waitForComposerIdle({ timeoutMs: 500, pollMs: 20, confirmCancel: true });
  assert.equal(idleEn.ok, true);
  assert.equal(confirmEn.clicked, true);
  assert.equal(keepEn.clicked, undefined);
  assert.equal(dom.isStopButtonVisible(), false);
  assert.equal(dom.hasPendingCancelDialog(), false);
});

test('cancel dialog handles "不要" / "是，取消" and "No" / "Yes, cancel" variants', async () => {
  const { dom, body } = loadContentEngine();

  // Explicit confirm on ZH "要取消生成回答吗？" with "不要" / "是，取消"
  const stopZh = h('button', { 'aria-label': '停止回答', class: 'send-button' }, []);
  body.appendChild(stopZh);
  const keepZh = h('button', {}, ['不要']);
  keepZh.onclick = () => { keepZh.clicked = true; };
  const confirmZh = h('button', {}, ['是，取消']);
  const dialogZh = h('div', { role: 'dialog' }, [
    h('p', {}, ['要取消生成回答吗？']),
    keepZh,
    confirmZh,
  ]);
  confirmZh.onclick = () => {
    confirmZh.clicked = true;
    dialogZh.remove();
    stopZh.remove();
  };
  body.appendChild(dialogZh);

  const idleZh = await dom.waitForComposerIdle({ timeoutMs: 500, pollMs: 20, confirmCancel: true });
  assert.equal(idleZh.ok, true);
  assert.equal(confirmZh.clicked, true);
  assert.equal(keepZh.clicked, undefined);

  // Passive dismiss chooses "不要" instead of "是，取消"
  const keepPassive = h('button', {}, ['不要']);
  const confirmPassive = h('button', {}, ['是，取消']);
  confirmPassive.onclick = () => { confirmPassive.clicked = true; };
  const dialogPassive = h('div', { role: 'dialog' }, [
    h('p', {}, ['要取消生成回答吗？']),
    keepPassive,
    confirmPassive,
  ]);
  keepPassive.onclick = () => {
    keepPassive.clicked = true;
    dialogPassive.remove();
  };
  body.appendChild(dialogPassive);

  const dismissed = dom.dismissCancelDialog();
  assert.equal(dismissed.dismissed, true);
  assert.equal(keepPassive.clicked, true);
  assert.equal(confirmPassive.clicked, undefined);

  // Explicit confirm on EN "No" / "Yes, cancel"
  const stopEn = h('button', { 'aria-label': 'Stop response', class: 'send-button' }, []);
  body.appendChild(stopEn);
  const keepEn = h('button', {}, ['No']);
  keepEn.onclick = () => { keepEn.clicked = true; };
  const confirmEn = h('button', {}, ['Yes, cancel']);
  const dialogEn = h('div', { role: 'dialog' }, [
    h('p', {}, ['Cancel generating a response?']),
    keepEn,
    confirmEn,
  ]);
  confirmEn.onclick = () => {
    confirmEn.clicked = true;
    dialogEn.remove();
    stopEn.remove();
  };
  body.appendChild(dialogEn);

  const idleEn = await dom.waitForComposerIdle({ timeoutMs: 500, pollMs: 20, confirmCancel: true });
  assert.equal(idleEn.ok, true);
  assert.equal(confirmEn.clicked, true);
  assert.equal(keepEn.clicked, undefined);
});

test('cloud subagent dispatch response holds past idle grace until synthesis model-response finishes, and falls back after handoff grace', async () => {
  // 1) Two-stage subagent turn: Stage 1 has remy-subagents-status-row + no footer chrome;
  //    Stage 2 mounts as a second <model-response> and merges cleanly with \n\n.
  {
    const { dom, body, events } = loadContentEngine();
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', { 'aria-label': 'Send message', class: 'send-button' }, []);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    const statusRow = h('remy-subagents-status-row', {}, ['正在运行子智能体']);
    sendBtn.onclick = () => {
      editor.textContent = '';
      setTimeout(() => {
        const resp1 = h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['正在从官方来源核查，稍后同步结果。'])]),
          statusRow,
        ]);
        body.appendChild(resp1);
      }, 20);
      // Keep running longer than finishedChromeGraceMs (180ms), then flip to completed.
      setTimeout(() => {
        statusRow.textContent = '所有子智能体均已完成';
      }, 260);
      // Mount Stage 2 synthesis <model-response> during subagentHandoffGraceMs (350ms).
      setTimeout(() => {
        const resp2 = h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['是真的，官方已确认并发布补丁。'])]),
          h('button', { 'aria-label': '答得好' }, []),
        ]);
        body.appendChild(resp2);
      }, 360);
    };

    await dom.runTurn({
      turnId: 'turn-subagent-two-stage',
      text: '@deep-research 这是真的吗？',
      pasteWaitMs: 10,
      settleMs: 80,
      chromeSettleMs: 40,
      finishedChromeGraceMs: 180,
      subagentHandoffGraceMs: 350,
      ackTimeoutMs: 500,
      sendWaitMs: 500,
      timeoutMs: 3000,
    });

    const doneEvt = events.find((e) => e.type === 'TURN_DONE');
    assert.ok(doneEvt, 'two-stage subagent turn must complete');
    assert.equal(
      doneEvt.finalText,
      '正在从官方来源核查，稍后同步结果。\n\n是真的，官方已确认并发布补丁。',
    );
    const deltas = events.filter((e) => e.type === 'STREAM_DELTA').map((e) => e.delta).join('');
    assert.equal(deltas, doneEvt.finalText);
  }

  // 2) Graceful fallback when status row becomes terminal and no 2nd <model-response> or footer chrome appears.
  {
    const { dom, body, events } = loadContentEngine();
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    const sendBtn = h('button', { 'aria-label': 'Send message', class: 'send-button' }, []);
    body.appendChild(editor);
    body.appendChild(sendBtn);

    const statusRow = h('remy-subagents-status-row', {}, ['Running subagents...']);
    sendBtn.onclick = () => {
      editor.textContent = '';
      setTimeout(() => {
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['Single-stage subagent summary.'])]),
          statusRow,
        ]));
      }, 20);
      setTimeout(() => {
        statusRow.textContent = 'All subagents completed';
      }, 180);
    };

    const started = Date.now();
    await dom.runTurn({
      turnId: 'turn-subagent-fallback',
      text: '@deep-research check',
      pasteWaitMs: 10,
      settleMs: 60,
      chromeSettleMs: 40,
      finishedChromeGraceMs: 120,
      subagentHandoffGraceMs: 220,
      ackTimeoutMs: 500,
      sendWaitMs: 500,
      timeoutMs: 3000,
    });
    const elapsed = Date.now() - started;
    const doneEvt = events.find((e) => e.type === 'TURN_DONE');
    assert.ok(doneEvt, 'single-stage fallback must settle cleanly instead of timing out');
    assert.equal(doneEvt.finalText, 'Single-stage subagent summary.');
    assert.ok(elapsed >= 380, `must wait through running + handoff grace (elapsed=${elapsed}ms)`);
  }
});

test('scrapeManualTurnsWithStatus deduplicates nested user-query DOM nodes, groups multi-block replies in DOM order, and holds back in-progress thinking tail turns', () => {
  // 1) Nested .user-query-container + [data-test-id="user-query"] inside <user-query> must count as 1 turn, never 4
  {
    const { dom, body } = loadContentEngine();
    const anchorQuery = h('user-query', {}, [
      h('div', { class: 'user-query-container' }, [
        h('div', { 'data-test-id': 'user-query' }, [
          h('div', { class: 'user-query-text' }, ['[gwa:1122aabb3344]\nAnchor turn']),
        ]),
      ]),
    ]);
    const anchorResp = h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['Anchor reply'])]),
      h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy' }, [])]),
    ]);

    const manualNestedQuery = h('user-query', {}, [
      h('div', { class: 'user-query-container' }, [
        h('div', { 'data-test-id': 'user-query' }, [
          h('div', { class: 'user-query-container' }, [
            h('div', { class: 'user-query-text' }, ['看看我们的电池充电部分应该怎么做，按相同甚至更高标准看']),
          ]),
        ]),
      ]),
    ]);
    const manualResp1 = h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['第一阶段：先核对充电保护芯片与温控阈值。'])]),
    ]);
    const manualResp2 = h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['第二阶段：补充过流保护与低电量恢复逻辑。'])]),
      h('div', { class: 'response-footer' }, [h('button', { 'aria-label': '答得好' }, [])]),
    ]);

    body.appendChild(anchorQuery);
    body.appendChild(anchorResp);
    body.appendChild(manualNestedQuery);
    body.appendChild(manualResp1);
    body.appendChild(manualResp2);

    assert.equal(dom.getUserQueryNodes().length, 2, 'nested user-query wrappers must deduplicate to outermost nodes');
    const result = dom.scrapeManualTurnsWithStatus('gwa:1122aabb3344');
    assert.equal(result.inProgress, false);
    assert.equal(result.pendingPrompt, null);
    assert.deepEqual(
      Array.from(result.turns, (t) => ({ ...t })),
      [
        {
          prompt: '看看我们的电池充电部分应该怎么做，按相同甚至更高标准看',
          reply: '第一阶段：先核对充电保护芯片与温控阈值。\n\n第二阶段：补充过流保护与低电量恢复逻辑。',
        },
      ],
    );
  }

  // 2) Tail turn still thinking (empty reply + thoughts, or visible Stop button) is withheld with inProgress: true
  {
    const { dom, body, sendRuntimeMessage } = loadContentEngine();
    body.appendChild(h('user-query', {}, ['[gwa:aa99bb88cc77]\nFirst ACP turn']));
    body.appendChild(h('model-response', {}, [
      h('message-content', {}, [h('p', {}, ['First ACP reply'])]),
      h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy' }, [])]),
    ]));

    const thinkingQuery = h('user-query', {}, [
      h('div', { class: 'user-query-container' }, [
        h('div', { 'data-test-id': 'user-query' }, ['看看我们的电池充电部分应该怎么做']),
      ]),
    ]);
    const thinkingResp = h('model-response', {}, [
      h('model-thoughts', {}, [
        h('div', { class: 'thoughts-content' }, [h('p', {}, ['正在检查 BMS 充电策略...'])]),
      ]),
      h('message-content', {}, []),
    ]);
    const stopBtn = h('button', { 'aria-label': '停止回答', class: 'send-button' }, []);
    body.appendChild(thinkingQuery);
    body.appendChild(thinkingResp);
    body.appendChild(stopBtn);

    const duringThinking = sendRuntimeMessage({ type: 'GWA_SYNC_TURNS', afterMarker: 'gwa:aa99bb88cc77' });
    assert.equal(duringThinking.ok, true);
    assert.equal(duringThinking.turns.length, 0, 'in-progress turn must not be synced as empty');
    assert.equal(duringThinking.inProgress, true);
    assert.equal(duringThinking.pendingPrompt, '看看我们的电池充电部分应该怎么做');

    // Once Gemini finishes generating, Stop disappears and real reply + footer chrome appear
    stopBtn.remove();
    thinkingResp.querySelector('message-content').appendChild(h('p', {}, ['建议增加三级温控与独立硬件过压保护。']));
    thinkingResp.appendChild(h('div', { class: 'response-footer' }, [h('button', { 'aria-label': '复制' }, [])]));

    const afterDone = sendRuntimeMessage({ type: 'GWA_SYNC_TURNS', afterMarker: 'gwa:aa99bb88cc77' });
    assert.equal(afterDone.ok, true);
    assert.equal(afterDone.inProgress, false);
    assert.deepEqual(
      Array.from(afterDone.turns, (t) => ({ ...t })),
      [
        {
          prompt: '看看我们的电池充电部分应该怎么做',
          reply: '建议增加三级温控与独立硬件过压保护。',
        },
      ],
    );
  }
});





test('localized Helium menu label matches Hydrogen/Helium requests via family aliases and unknown models emit TURN_WARNING without aborting the turn', async () => {
  // 1) Requested "Helium" resolves against the localized Chinese menu label via family alias.
  {
    const { dom, body, events } = loadContentEngine();
    const pickerBtn = h('button', {
      'data-test-id': 'bard-mode-menu-button',
      onclick: () => {
        const menu = h('div', { class: 'cdk-overlay-container' }, [
          h('button', {
            role: 'menuitemradio',
            'aria-checked': 'false',
            onclick: () => { pickerBtn.textContent = '日常帮助 — 氦'; },
          }, [h('span', {}, ['日常帮助']), h('span', {}, ['氦'])]),
          h('button', { role: 'menuitemradio' }, [h('span', {}, ['更深入的分析']), h('span', {}, ['Neon'])]),
        ]);
        body.appendChild(menu);
      },
    }, ['更深入的分析 — Neon']);
    body.appendChild(pickerBtn);

    const switched = await dom.switchModelIfNeeded('Helium', '', { pollStepMs: 20, verifyTimeoutMs: 200 });
    assert.equal(switched.ok, true);
    assert.equal(switched.switched, true);
    assert.equal(switched.verified, true);
    assert.equal(dom.getActiveModelLabel(), '日常帮助 — 氦');
    assert.ok(events.length === 0);
  }

  // 2) Requested Hydrogen on a menu that only exposes 氦 + Neon: fallback click succeeds.
  {
    const { dom, body } = loadContentEngine();
    const pickerBtn = h('button', {
      'data-test-id': 'bard-mode-menu-button',
      onclick: () => {
        const menu = h('div', { class: 'cdk-overlay-container' }, [
          h('button', {
            role: 'menuitemradio',
            onclick: () => { pickerBtn.textContent = '日常帮助 — 氦'; },
          }, [h('span', {}, ['日常帮助']), h('span', {}, ['氦'])]),
        ]);
        body.appendChild(menu);
      },
    }, ['更深入的分析 — Neon']);
    body.appendChild(pickerBtn);

    // Hydrogen family itself is absent; extension reports model_not_found and
    // the daemon-side resolver already substituted Helium before this point.
    const switched = await dom.switchModelIfNeeded('Helium', '', { pollStepMs: 20, verifyTimeoutMs: 200 });
    assert.equal(switched.ok, true);
    assert.equal(dom.getActiveModelLabel(), '日常帮助 — 氦');
  }

  // 3) Truly unknown model: runTurn continues and emits TURN_WARNING instead of failing silently.
  {
    const { dom, doc, body, events } = loadContentEngine();
    const pickerBtn = h('button', {
      'data-test-id': 'bard-mode-menu-button',
    }, ['更深入的分析 — Neon']);
    body.appendChild(pickerBtn);
    const editor = h('div', { class: 'ql-editor', contenteditable: 'true' }, []);
    body.appendChild(editor);
    doc.execCommand = (cmd, _ui, val) => {
      if (cmd === 'insertText') {
        editor.textContent = (editor.textContent || '') + val;
        return true;
      }
      if (cmd === 'insertLineBreak') {
        editor.textContent = `${editor.textContent || ''}\n`;
        return true;
      }
      if (cmd === 'delete') {
        editor.textContent = '';
        return true;
      }
      return false;
    };
    const sendBtn = h('button', {
      class: 'send-button',
      onclick: () => {
        if (!(editor.textContent ?? '').trim()) return;
        editor.textContent = '';
        body.appendChild(h('user-query', {}, ['ping']));
        body.appendChild(h('model-response', {}, [
          h('message-content', {}, [h('p', {}, ['pong'])]),
          h('div', { class: 'response-footer' }, [h('button', { 'aria-label': 'Copy response' }, [])]),
        ]));
      },
    }, ['Send']);
    body.appendChild(sendBtn);

    await dom.runTurn({
      turnId: 't_model_warning',
      sessionId: 's_model_warning',
      model: 'TotallyUnknownModel',
      text: '[gwa:aa11bb22cc33]\nping',
      pasteWaitMs: 20,
      sendWaitMs: 60,
      ackTimeoutMs: 300,
      settleMs: 30,
      chromeSettleMs: 20,
      timeoutMs: 1500,
    });
    const warn = events.find((e) => e.type === 'TURN_WARNING' && e.turnId === 't_model_warning');
    assert.ok(warn, 'TURN_WARNING must be emitted for an unresolvable model');
    assert.equal(warn.code, 'MODEL_NOT_SWITCHED');
    assert.match(warn.detail, /TotallyUnknownModel/);
    assert.match(warn.detail, /model_not_found/);
    const done = events.find((e) => e.type === 'TURN_DONE' && e.turnId === 't_model_warning');
    assert.ok(done, 'turn must still complete');
    assert.equal(done.finalText, 'pong');
  }
});
