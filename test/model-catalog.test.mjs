import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalModelFamily,
  mergeModelCatalog,
  resolveModelWithFallback,
} from '../src/model-catalog.mjs';

const STATIC = [
  { value: 'default', name: 'Current Gemini Web Model', description: 'Keep the model currently active in the session tab.' },
  { value: 'Carbon', name: 'Gemini 4 Carbon', description: 'Coding and complex reasoning.' },
  { value: 'Neon', name: 'Gemini 4 Neon', description: 'Deeper multi-step analysis.' },
  { value: 'Helium', name: 'Gemini 4 Helium', description: 'Fast everyday tasks.' },
  { value: 'Hydrogen', name: 'Gemini 4 Hydrogen', description: 'Fast everyday tasks.' },
  { value: 'Pro', name: 'Gemini Pro', description: 'Pro reasoning tier.' },
];

test('canonicalModelFamily resolves latin, numbered, and localized Chinese labels', () => {
  assert.equal(canonicalModelFamily('Carbon'), 'carbon');
  assert.equal(canonicalModelFamily('4 Neon'), 'neon');
  assert.equal(canonicalModelFamily('Gemini 4 Hydrogen'), 'hydrogen');
  assert.equal(canonicalModelFamily('日常帮助 — 氦'), 'helium');
  assert.equal(canonicalModelFamily('日常帮助 氦 新'), 'helium');
  assert.equal(canonicalModelFamily('更深入的分析 — Neon'), 'neon');
  assert.equal(canonicalModelFamily('代码和复杂工作 — Carbon'), 'carbon');
  assert.equal(canonicalModelFamily('Gemini Pro'), 'pro');
  assert.equal(canonicalModelFamily('Helium'), 'helium');
  assert.equal(canonicalModelFamily('4 Neon Medium'), 'neon');
  assert.equal(canonicalModelFamily('自动 — 根据需求调整回答'), 'auto');
  assert.equal(canonicalModelFamily('Ultra Max'), '');
  assert.equal(canonicalModelFamily(''), '');
});

test('mergeModelCatalog keeps static anchor order and inherits live labels for matched anchors', () => {
  const live = [
    { label: '日常帮助 — 氦', description: '日常帮助 氦 新' },
    { label: '更深入的分析 — Neon', description: '更深入的分析 Neon' },
    { label: '代码和复杂工作 — Carbon', description: '代码和复杂工作 Carbon' },
  ];
  const merged = mergeModelCatalog(STATIC, live);
  assert.equal(merged[0].value, 'default');
  // Live menu order (helium, neon, carbon) drives display order across matched anchors.
  assert.deepEqual(merged.slice(1).map((m) => m.value), ['Helium', 'Neon', 'Carbon']);
  const neon = merged.find((m) => m.value === 'Neon');
  assert.equal(neon.name, '更深入的分析 — Neon');
  // Static value stays stable for host-side selections; live label is the name.
  const helium = merged.find((m) => m.value === 'Helium');
  assert.equal(helium.name, '日常帮助 — 氦');
  // Unavailable static anchors (Hydrogen, Pro) are dropped; current model kept at tail.
  assert.ok(!merged.some((m) => m.value === 'Hydrogen'));
  assert.ok(!merged.some((m) => m.value === 'Pro'));
});

test('mergeModelCatalog keeps the configured current model visible when its anchor vanished', () => {
  const live = [
    { label: '日常帮助 — 氦' },
    { label: '更深入的分析 — Neon' },
    { label: '代码和复杂工作 — Carbon' },
  ];
  const merged = mergeModelCatalog(STATIC, live, { currentModel: 'Hydrogen' });
  const kept = merged.filter((m) => m.value === 'Hydrogen');
  assert.equal(kept.length, 1);
  assert.match(kept[0].description, /unavailable/i);
  assert.equal(merged[merged.length - 1].value, 'Hydrogen');
});

test('mergeModelCatalog interpolates live-only models between anchors using menu position', () => {
  const live = [
    { label: '代码和复杂工作 — Carbon' },
    { label: '更深入的分析 — Neon' },
    { label: '新上线 — 5 Ultra' },
    { label: 'Gemini Pro' },
  ];
  const merged = mergeModelCatalog(STATIC, live);
  const values = merged.map((m) => m.value);
  assert.ok(values.indexOf('新上线 — 5 Ultra') > values.indexOf('Neon'));
  assert.ok(values.indexOf('新上线 — 5 Ultra') < values.indexOf('Pro'));
});

test('mergeModelCatalog places live-only models above the top and below the bottom anchor', () => {
  const above = mergeModelCatalog(STATIC, [
    { label: '极速 — 5 Light' },
    { label: '更深入的分析 — Neon' },
    { label: 'Gemini Pro' },
  ]);
  const aboveValues = above.map((m) => m.value);
  assert.ok(aboveValues.indexOf('极速 — 5 Light') < aboveValues.indexOf('Neon'));

  const below = mergeModelCatalog(STATIC, [
    { label: '更深入的分析 — Neon' },
    { label: 'Gemini Pro' },
    { label: '轻快 — Flash Lite' },
  ]);
  const belowValues = below.map((m) => m.value);
  assert.ok(belowValues.indexOf('轻快 — Flash Lite') > belowValues.indexOf('Pro'));
});

test('mergeModelCatalog with zero matched anchors renders live menu order alone', () => {
  const merged = mergeModelCatalog(STATIC, [
    { label: 'Ultra Max' },
    { label: 'Tiny' },
  ]);
  assert.deepEqual(merged.map((m) => m.value), ['default', 'Ultra Max', 'Tiny']);
});

test('mergeModelCatalog keeps first live match for a duplicated family and does not clobber later anchors', () => {
  const merged = mergeModelCatalog(STATIC, [
    { label: '日常 — 氦' },
    { label: '日常 Plus — 4 Helium' },
    { label: '更深入的分析 — Neon' },
  ]);
  const values = merged.map((m) => m.value);
  assert.equal(values[1], 'Helium');
  assert.ok(values.includes('Neon'));
  assert.ok(values.includes('日常 Plus — 4 Helium'));
});

test('mergeModelCatalog handles empty or malformed inputs defensively', () => {
  assert.deepEqual(mergeModelCatalog(null, null), [{
    value: 'default',
    name: 'Current Gemini Web Model',
    description: 'Keep the model currently active in the session tab.',
  }]);
  assert.deepEqual(mergeModelCatalog([], [{ label: 'X' }]).map((m) => m.value), ['default', 'X']);
  const merged = mergeModelCatalog(STATIC, []);
  assert.deepEqual(merged, STATIC.map(({ value, name, description }) => ({ value, name, description })));
});

test('resolveModelWithFallback falls back Hydrogen->Helium and Helium->Hydrogen with a user note', () => {
  const live = [
    { label: '日常帮助 — 氦', description: '日常帮助 氦 新' },
    { label: '更深入的分析 — Neon' },
    { label: '代码和复杂工作 — Carbon' },
  ];
  const h = resolveModelWithFallback('Hydrogen', live);
  assert.equal(h.fallbackFrom, 'Hydrogen');
  assert.equal(h.model, '日常帮助 — 氦');
  assert.match(h.note, /Hydrogen/);
  assert.match(h.note, /氦/);

  const back = resolveModelWithFallback('Helium', [{ label: '日常帮助 — 4 Hydrogen' }]);
  assert.equal(back.fallbackFrom, 'Helium');
  assert.equal(back.model, '日常帮助 — 4 Hydrogen');
  assert.match(back.note, /Helium/);
  assert.match(back.note, /Hydrogen/);
});

test('resolveModelWithFallback keeps the request when it exists or no sibling is unlocked', () => {
  const live = [
    { label: '日常帮助 — 氦' },
    { label: '代码和复杂工作 — Carbon' },
  ];
  const exact = resolveModelWithFallback('Carbon', live);
  assert.deepEqual(exact, { model: 'Carbon', fallbackFrom: null, note: null });

  const noSibling = resolveModelWithFallback('Hydrogen', [{ label: '代码和复杂工作 — Carbon' }]);
  assert.deepEqual(noSibling, { model: 'Hydrogen', fallbackFrom: null, note: null });

  const emptyLive = resolveModelWithFallback('Hydrogen', []);
  assert.deepEqual(emptyLive, { model: 'Hydrogen', fallbackFrom: null, note: null });

  const defaultReq = resolveModelWithFallback('default', live);
  assert.deepEqual(defaultReq, { model: 'default', fallbackFrom: null, note: null });
});

test('both Helium keywords select the same live entry without a phantom unavailable stub', () => {
  const live = [
    { label: '日常帮助 — 氦' },
    { label: '更深入的分析 — Neon' },
    { label: '代码和复杂工作 — Carbon' },
  ];
  // Keyword 'Helium' and keyword '氦' both resolve to the single live model, no fallback.
  const viaLatin = resolveModelWithFallback('Helium', live);
  const viaChinese = resolveModelWithFallback('氦', live);
  assert.deepEqual(viaLatin, { model: 'Helium', fallbackFrom: null, note: null });
  assert.deepEqual(viaChinese, { model: '氦', fallbackFrom: null, note: null });

  // A session pinned to '氦' is alive via the Helium anchor: no unavailable stub.
  const merged = mergeModelCatalog(STATIC, live, { currentModel: '氦' });
  assert.ok(!merged.some((m) => m.value === '氦'), 'alias-pinned current model must not gain an unavailable stub');
  assert.ok(merged.some((m) => m.value === 'Helium'));

  // Legacy Hydrogen keyword still exists as a static choice and falls back to the same live entry.
  const legacy = resolveModelWithFallback('Hydrogen', live);
  assert.equal(legacy.fallbackFrom, 'Hydrogen');
  assert.equal(legacy.model, '日常帮助 — 氦');
});
