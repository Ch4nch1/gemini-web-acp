/**
 * Model catalog merge + alias/fallback resolution.
 *
 * The static SUPPORTED_MODELS table is a low-confidence performance-order
 * skeleton; the live Gemini Web model menu is ground truth for availability.
 * This module merges both: static anchors keep their relative order, live
 * entries that match an anchor inherit its position (with live label text),
 * and live-only entries are interpolated by their position in the live menu.
 */

import { isPlainObject } from './constants.mjs';

/**
 * Canonical model families ordered by known relative performance (low -> high
 * is NOT implied here; this is only an alias table). Chinese labels from the
 * localized Gemini Web menu map onto the same families.
 */
export const MODEL_FAMILY_ALIASES = Object.freeze({
  helium: ['helium', '氦'],
  hydrogen: ['hydrogen', '氢'],
  carbon: ['carbon', '碳'],
  neon: ['neon', '氖'],
  flash: ['flash', '闪电'],
  pro: ['pro', '专业'],
});

const FAMILY_PATTERN_CACHE = new Map();

function familyRegex(alias) {
  let re = FAMILY_PATTERN_CACHE.get(alias);
  if (!re) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|[\\s—–·,，、(-])(?:gemini\\s+)?(?:\\d+(?:\\.\\d+)*\\s+)?${escaped}(?:$|[\\s—–·,，、)-])`, 'i');
    FAMILY_PATTERN_CACHE.set(alias, re);
  }
  return re;
}

export function stripModelDecoration(raw) {
  return String(raw || '')
    .replace(/\s*[，,]\s*(?:选择模型|Select\s+model)\s*$/i, '')
    .replace(/(?:[\s·—–(-]+)(?:Minimal|Low|Medium|High|Max|极简|低|中|高|最高)\)?$/i, '')
    .trim();
}

/**
 * Resolve a model label/value to a canonical family using alias words
 * (latin + localized Chinese). Returns '' when nothing matches.
 */
export function canonicalModelFamily(raw) {
  const cleaned = stripModelDecoration(raw);
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  for (const [family, aliases] of Object.entries(MODEL_FAMILY_ALIASES)) {
    for (const alias of aliases) {
      const needle = alias.toLowerCase();
      const re = familyRegex(needle);
      if (re.test(cleaned) || lower.includes(needle)) {
        return family;
      }
    }
  }
  if (/(?:^|[\s—–·,，、(-])(?:auto|自动)(?:$|[\s—–·,，、)-])/i.test(cleaned)) return 'auto';
  return '';
}

function matches(candidate, requested) {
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

/**
 * Static model table entries are "anchors". Returns an anchor lookup keyed by
 * canonical family (skipping 'default' which matches nothing).
 */
function anchorIndex(staticModels) {
  const byFamily = new Map();
  staticModels.forEach((m, i) => {
    const fam = canonicalModelFamily(m.value);
    if (fam && fam !== 'auto' && !byFamily.has(fam)) byFamily.set(fam, i);
  });
  return byFamily;
}

/**
 * Merge the static skeleton with the live unlocked menu.
 *
 * Rules:
 * - 'default' (index 0 static, if present) always first, then merged entries.
 * - Live entry matching a static anchor -> inherits the anchor slot; value
 *   stays the static value (host-side selections keep working), name comes
 *   from the live label (ground truth).
 * - Live-only entry: if the live menu places it strictly between two
 *   identified anchors, interpolate there; if it sits above the top anchor
 *   or below the bottom anchor, prepend/append at that edge; otherwise
 *   (zero anchors matched, or ambiguous) append in live-menu order at the end.
 * - Static anchors with no live counterpart are dropped, except the session's
 *   current model which is kept at the tail marked unavailable (so a pending
 *   fallback notice still has a visible origin).
 *
 * @param {Array<{value:string,name:string,description?:string}>} staticModels
 * @param {Array<{label:string,description?:string,selected?:boolean}>} liveModels
 * @param {{ currentModel?: string } =} opts
 * @returns {Array<{value:string,name:string,description?:string}>}
 */
export function mergeModelCatalog(staticModels, liveModels, { currentModel = null } = {}) {
  const stat = Array.isArray(staticModels) ? staticModels.filter(isPlainObject) : [];
  const live = Array.isArray(liveModels) ? liveModels.filter(isPlainObject) : [];
  const defaultEntry = stat.find((m) => m.value === 'default')
    || { value: 'default', name: 'Current Gemini Web Model', description: 'Keep the model currently active in the session tab.' };

  // An empty live menu is "no evidence", not "everything vanished": keep the
  // static skeleton untouched so probe failures degrade to today's behavior.
  if (live.length === 0) {
    return [defaultEntry, ...stat.filter((m) => m.value !== 'default')];
  }
  const anchors = stat.filter((m) => m.value !== 'default');

  const liveLabels = live.map((m) => ({
    label: String(m.label || '').trim(),
    description: String(m.description || '').trim(),
    selected: Boolean(m.selected),
  })).filter((m) => m.label);

  const byFamily = anchorIndex(anchors);
  const usedAnchorRows = new Set();

  const merged = [];
  // merged item: { anchorIdx | null, liveIdx, entry }
  const rows = [];

  liveLabels.forEach((lm, liveIdx) => {
    const fam = canonicalModelFamily(lm.label) || canonicalModelFamily(lm.description);
    const anchorPos = fam ? byFamily.get(fam) : undefined;
    if (anchorPos !== undefined && !usedAnchorRows.has(anchorPos)) {
      usedAnchorRows.add(anchorPos);
      const anchor = anchors[anchorPos];
      rows.push({
        order: anchorPos,
        liveIdx,
        entry: {
          value: anchor.value,
          name: lm.label,
          description: anchor.description || lm.description || undefined,
        },
      });
    } else {
      rows.push({
        order: null,
        liveIdx,
        entry: {
          value: lm.label,
          name: lm.label,
          description: lm.selected ? 'Currently active in Gemini Web' : 'Unlocked in Gemini Web',
        },
      });
    }
  });

  // Interpolate live-only rows using live menu position as evidence.
  const anchorRows = rows.filter((r) => r.order !== null).sort((a, b) => a.liveIdx - b.liveIdx);
  const result = [];
  let anchorCursor = 0;
  const liveOnlyTail = [];

  rows.slice().sort((a, b) => a.liveIdx - b.liveIdx).forEach((r) => {
    if (r.order !== null) {
      // flush any live-only rows seen since the previous anchor
      while (liveOnlyTail.length) {
        result.push(liveOnlyTail.shift());
      }
      // push any skipped static anchors before this one (they were dropped as
      // absent from the live menu) -- except currentModel handling below.
      for (let i = anchorCursor; i < anchors.length; i += 1) {
        if (anchors[i] === anchors[r.order]) {
          anchorCursor = i + 1;
          break;
        }
      }
      result.push(r.entry);
    } else {
      liveOnlyTail.push(r.entry);
    }
  });

  // Live-only rows after the last anchor flush at the tail...
  while (liveOnlyTail.length) result.push(liveOnlyTail.shift());

  // ...but "below the bottom anchor" vs "zero anchors matched" distinction:
  // zero anchors matched -> live order entirely replaces the skeleton (all
  // live entries already precede anchors in `result` because none matched).
  const matchedAny = usedAnchorRows.size > 0;
  if (!matchedAny) {
    // Nothing matched: live menu order is the whole catalog (put them first,
    // which the loop above already achieved). Static anchors are all dropped.
  }

  // Keep the session's current model visible if its static anchor vanished.
  // Alias-aware: a current model like '氦' is already covered by the Helium
  // anchor, so only flag it unavailable when no entry (or family) survived.
  const cur = typeof currentModel === 'string' && currentModel && currentModel !== 'default'
    ? currentModel
    : null;
  if (cur) {
    const curFam = canonicalModelFamily(cur);
    const survived = result.some((m) => {
      if (m.value === cur) return true;
      const entryFam = canonicalModelFamily(m.value) || canonicalModelFamily(m.name);
      return curFam && curFam !== 'auto' && entryFam && entryFam !== 'auto' && entryFam === curFam;
    });
    if (!survived) {
      const prev = stat.find((m) => m.value === cur);
      result.push(prev
        ? { ...prev, description: `${prev.description || prev.name} (unavailable, will fall back)` }
        : { value: cur, name: cur, description: 'Configured session model (unavailable)' });
    }
  }

  return defaultEntry ? [defaultEntry, ...result] : result;
}

/**
 * Resolve a requested static model value against the live menu.
 *
 * @param {string} requested e.g. 'Hydrogen'
 * @param {Array<{label:string,description?:string}>} liveModels unlocked menu items
 * @returns {{ model: string, fallbackFrom: string|null, note: string|null }}
 */
export function resolveModelWithFallback(requested, liveModels) {
  const req = String(requested || '').trim();
  const live = Array.isArray(liveModels) ? liveModels.filter(isPlainObject) : [];
  const labels = live.map((m) => String(m.label || '')).filter(Boolean);
  if (!req || req === 'default' || labels.length === 0) {
    return { model: req || 'default', fallbackFrom: null, note: null };
  }
  const exists = labels.some((label) => matches(label, req))
    || live.some((m) => matches(String(m.description || ''), req));
  if (exists) return { model: req, fallbackFrom: null, note: null };

  const fam = canonicalModelFamily(req);
  const reqFam = fam && fam !== 'auto' ? fam : null;
  if (reqFam) {
    // Sibling family rules: helium <-> hydrogen are successor/predecessor
    // generations of the same everyday tier; everything else has no fallback.
    const sibling = reqFam === 'hydrogen' ? 'helium' : (reqFam === 'helium' ? 'hydrogen' : null);
    if (sibling) {
      const hit = live.find((m) => {
        const lm = canonicalModelFamily(m.label) || canonicalModelFamily(m.description || '');
        return lm === sibling;
      });
      if (hit) {
        return {
          model: hit.label,
          fallbackFrom: req,
          note: `Gemini 4 ${reqFam === 'hydrogen' ? 'Hydrogen' : 'Helium'} 不在当前账号的可用列表中，已自动回落到 ${hit.label}`,
        };
      }
    }
  }
  return { model: req, fallbackFrom: null, note: null };
}
