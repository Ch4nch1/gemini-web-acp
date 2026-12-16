// Zero-dependency configurable JSON recovery & pinpoint diagnostic parser for LLM tool-call envelopes.
// Stage 1 (strict fast path): native JSON.parse() in caller.
// Stage 2 (bounded normalizer): policy-gated Tier A (lossless) & optional read-only Tier B repairs.
// Stage 3 (diagnostic parser): recursive-descent syntax diagnoser with line:col, JSONPath, and caret frame.

export const TIER_A_CATEGORIES = Object.freeze([
  'trailingComma',
  'missingOuterBrace',
  'bomAndControlWs',
]);

export const TIER_B_CATEGORIES = Object.freeze([
  'commentsOutsideStrings',
  'pythonLiterals',
]);

const ALL_CONFIGURABLE_CATEGORIES = new Set([
  ...TIER_A_CATEGORIES,
  ...TIER_B_CATEGORIES,
]);

const PRESET_DEFAULTS = Object.freeze({
  strict: {
    trailingComma: 'hint',
    missingOuterBrace: 'hint',
    bomAndControlWs: 'hint',
    commentsOutsideStrings: 'hint',
    pythonLiterals: 'hint',
  },
  'safe-tail': {
    trailingComma: 'repair',
    missingOuterBrace: 'repair',
    bomAndControlWs: 'repair',
    commentsOutsideStrings: 'hint',
    pythonLiterals: 'hint',
  },
  'readonly-relaxed': {
    trailingComma: 'repair',
    missingOuterBrace: 'repair',
    bomAndControlWs: 'repair',
    commentsOutsideStrings: 'repair',
    pythonLiterals: 'repair',
  },
});

function parseBoundedInt(raw, fallback, { min = 0, max = 5 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolveJsonRecoveryPolicy(env = process.env, overrides = {}) {
  const rawPreset = String(
    overrides.preset ?? env?.GEMINI_WEB_ACP_JSON_POLICY ?? '',
  ).trim().toLowerCase();

  let preset = 'safe-tail';
  if (rawPreset === 'strict' || rawPreset === 'hint' || rawPreset === 'hint-only') {
    preset = 'strict';
  } else if (rawPreset === 'readonly-relaxed') {
    preset = 'readonly-relaxed';
  } else if (rawPreset === 'safe-tail' || rawPreset === '') {
    preset = (!rawPreset && env?.GEMINI_WEB_ACP_NARROW_JSON_REPAIR === '0') ? 'strict' : 'safe-tail';
  }

  const categories = { ...PRESET_DEFAULTS[preset] };

  const rawAllowlist = overrides.repairCategories ?? env?.GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES;
  if (rawAllowlist !== undefined && rawAllowlist !== null && String(rawAllowlist).trim() !== '') {
    const items = Array.isArray(rawAllowlist)
      ? rawAllowlist.map((s) => String(s || '').trim())
      : String(rawAllowlist).split(',').map((s) => s.trim()).filter(Boolean);
    for (const cat of ALL_CONFIGURABLE_CATEGORIES) categories[cat] = 'hint';
    if (!(items.length === 1 && items[0].toLowerCase() === 'none')) {
      for (const item of items) {
        if (ALL_CONFIGURABLE_CATEGORIES.has(item)) {
          categories[item] = 'repair';
        }
      }
    }
  }

  if (overrides.categories && typeof overrides.categories === 'object') {
    for (const [key, action] of Object.entries(overrides.categories)) {
      if (!ALL_CONFIGURABLE_CATEGORIES.has(key)) continue;
      if (action === 'repair' || action === 'hint') {
        categories[key] = action;
      }
    }
  }

  if (overrides.allowRepair === false) {
    for (const cat of ALL_CONFIGURABLE_CATEGORIES) categories[cat] = 'hint';
  }

  const maxDiagnosticPromptBacks = parseBoundedInt(
    overrides.maxDiagnosticPromptBacks ?? env?.GEMINI_WEB_ACP_JSON_MAX_HINTS,
    2,
    { min: 0, max: 5 },
  );

  const downgradeTierBOnMutatingTools = overrides.downgradeTierBOnMutatingTools !== false;
  const codeFrameWindowChars = parseBoundedInt(overrides.codeFrameWindowChars, 40, { min: 16, max: 120 });

  return {
    preset,
    categories,
    downgradeTierBOnMutatingTools,
    maxDiagnosticPromptBacks,
    codeFrameWindowChars,
  };
}

export function isAnyJsonRepairEnabled(policy) {
  if (!policy?.categories) return false;
  return Object.values(policy.categories).some((action) => action === 'repair');
}

// Stage 2: Bounded, policy-gated normalizer.
// Never mutates any character inside a string literal and never guesses truncated strings,
// unclosed arrays, or missing inner argument keys/values.
export function tryRepairToolEnvelope(text, {
  policy = resolveJsonRecoveryPolicy(),
  looksLikeEnvelope = null,
  readEnvelope = null,
  isReadOnlyTool = null,
} = {}) {
  if (!isAnyJsonRepairEnabled(policy)) return null;
  let trimmed = String(text || '');
  const detected = new Set();
  let strippedTrailingCommas = 0;

  if (trimmed.startsWith('\uFEFF')) {
    trimmed = trimmed.slice(1);
    detected.add('bomAndControlWs');
  }
  trimmed = trimmed.trim();
  if (!trimmed) return null;
  if (typeof looksLikeEnvelope === 'function' && !looksLikeEnvelope(trimmed)) return null;

  let inString = false;
  let escaped = false;
  let unmatchedCloser = false;
  const stack = [];
  const cleaned = [];

  const peekNextSignificant = (startIdx) => {
    let j = startIdx;
    while (j < trimmed.length) {
      const c = trimmed[j];
      if (/\s/.test(c) || c === '\u00A0') {
        j += 1;
        continue;
      }
      if (c === '/' && trimmed[j + 1] === '/') {
        j += 2;
        while (j < trimmed.length && trimmed[j] !== '\n' && trimmed[j] !== '\r') j += 1;
        continue;
      }
      if (c === '/' && trimmed[j + 1] === '*') {
        const end = trimmed.indexOf('*/', j + 2);
        if (end === -1) return -1;
        j = end + 2;
        continue;
      }
      return j;
    }
    return trimmed.length;
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      cleaned.push(ch);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned.push(ch);
      continue;
    }

    if (ch === '\u00A0' || ch === '\uFEFF') {
      detected.add('bomAndControlWs');
      cleaned.push(' ');
      continue;
    }

    // Tier B: comments outside strings
    if (ch === '/' && trimmed[i + 1] === '/') {
      detected.add('commentsOutsideStrings');
      if (policy.categories.commentsOutsideStrings !== 'repair') return null;
      i += 2;
      while (i < trimmed.length && trimmed[i] !== '\n' && trimmed[i] !== '\r') i += 1;
      if (i < trimmed.length) cleaned.push(trimmed[i]);
      continue;
    }
    if (ch === '/' && trimmed[i + 1] === '*') {
      detected.add('commentsOutsideStrings');
      if (policy.categories.commentsOutsideStrings !== 'repair') return null;
      const end = trimmed.indexOf('*/', i + 2);
      if (end === -1) return null;
      i = end + 1;
      cleaned.push(' ');
      continue;
    }

    // Tier B: Python literals outside strings (True / False / None)
    if ((ch === 'T' || ch === 'F' || ch === 'N') && (i === 0 || !/[A-Za-z0-9_$]/.test(trimmed[i - 1]))) {
      const rest = trimmed.slice(i);
      let pyLit = null;
      let jsLit = null;
      if (/^True(?![A-Za-z0-9_$])/.test(rest)) { pyLit = 'True'; jsLit = 'true'; }
      else if (/^False(?![A-Za-z0-9_$])/.test(rest)) { pyLit = 'False'; jsLit = 'false'; }
      else if (/^None(?![A-Za-z0-9_$])/.test(rest)) { pyLit = 'None'; jsLit = 'null'; }
      if (pyLit) {
        detected.add('pythonLiterals');
        if (policy.categories.pythonLiterals !== 'repair') return null;
        cleaned.push(jsLit);
        i += pyLit.length - 1;
        continue;
      }
    }

    // Tier A: trailing commas outside strings
    if (ch === ',') {
      const nextIdx = peekNextSignificant(i + 1);
      if (nextIdx === -1) return null;
      if (nextIdx >= trimmed.length || trimmed[nextIdx] === '}' || trimmed[nextIdx] === ']') {
        detected.add('trailingComma');
        if (policy.categories.trailingComma !== 'repair') return null;
        strippedTrailingCommas += 1;
        continue;
      }
      cleaned.push(ch);
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
      else unmatchedCloser = true;
    }
    cleaned.push(ch);
  }

  // Tier C fail-closed invariants: never repair unterminated strings, unmatched closers,
  // unclosed arrays, or >2 missing outer braces.
  if (inString || unmatchedCloser) return null;
  if (stack.length > 2 || stack.some((closer) => closer !== '}')) return null;

  if (stack.length > 0) {
    detected.add('missingOuterBrace');
  }

  if (detected.size === 0) return null;

  for (const cat of detected) {
    if (policy.categories[cat] !== 'repair') return null;
  }

  const candidate = cleaned.join('') + '}'.repeat(stack.length);
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const envelope = typeof readEnvelope === 'function' ? readEnvelope(parsed) : null;
  if (typeof readEnvelope === 'function' && !envelope) return null;

  // Auto-downgrade Tier B repairs to hint (reject repair) when any call in the envelope is mutating.
  const usedTierB = TIER_B_CATEGORIES.some((cat) => detected.has(cat));
  if (
    usedTierB &&
    policy.downgradeTierBOnMutatingTools &&
    envelope &&
    Array.isArray(envelope.calls) &&
    typeof isReadOnlyTool === 'function'
  ) {
    const hasMutatingCall = envelope.calls.some((call) => !isReadOnlyTool(call.name));
    if (hasMutatingCall) return null;
  }

  return {
    rawObj: parsed,
    repair: {
      categories: [...detected],
      appendedBraces: stack.length,
      strippedTrailingCommas,
      bodyChars: trimmed.length,
      policyPreset: policy.preset,
    },
  };
}

// Stage 3: Zero-dependency recursive-descent diagnostic parser for pinpoint LLM self-correction.
function offsetToLineCol(text, offset) {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, col: clamped - lineStart + 1, lineStart };
}

function buildCodeFrame(text, offset, windowChars = 40) {
  if (!text) return '';
  const { line, col, lineStart } = offsetToLineCol(text, offset);
  let lineEnd = text.indexOf('\n', lineStart);
  if (lineEnd === -1) lineEnd = text.length;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;

  const fullLine = text.slice(lineStart, lineEnd);
  const colIdx = Math.max(0, Math.min(col - 1, fullLine.length));
  const half = Math.max(16, windowChars);
  let winStart = Math.max(0, colIdx - half);
  let winEnd = Math.min(fullLine.length, colIdx + half);
  const prefix = winStart > 0 ? '...' : '';
  const suffix = winEnd < fullLine.length ? '...' : '';
  const snippet = `${prefix}${fullLine.slice(winStart, winEnd)}${suffix}`.replace(/\t/g, ' ');
  const caretPos = prefix.length + (colIdx - winStart);
  const lineTag = `${line} | `;
  return `${lineTag}${snippet}\n${' '.repeat(lineTag.length + caretPos)}^`;
}

function formatJsonPath(segments) {
  let out = '$';
  for (const seg of segments) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

function scanMissingClosersAndStrings(trimmed) {
  let inString = false;
  let escaped = false;
  const stack = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
    }
  }
  return {
    unterminatedString: inString,
    missingClosers: [...stack].reverse().join(''),
  };
}

function runDiagnosticRecursiveDescent(text) {
  let pos = 0;
  const len = text.length;
  const path = [];

  const fail = (code, message, offset = pos, fixHint = '') => {
    const err = new Error(message);
    err.diagCode = code;
    err.offset = Math.max(0, Math.min(offset, len));
    err.path = formatJsonPath(path);
    err.fixHint = fixHint;
    throw err;
  };

  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos += 1;
      else break;
    }
  };

  const parseString = () => {
    const start = pos;
    pos += 1; // opening "
    let out = '';
    while (pos < len) {
      const ch = text[pos];
      const code = text.charCodeAt(pos);
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === '\\') {
        pos += 1;
        if (pos >= len) {
          fail(
            'UNTERMINATED_STRING',
            'Unterminated escape sequence at end of string literal',
            pos,
            'Close the string literal properly or split large edits into smaller calls.',
          );
        }
        const esc = text[pos];
        if ('"\\/bfnrt'.includes(esc)) {
          out += esc;
          pos += 1;
        } else if (esc === 'u') {
          const hex = text.slice(pos + 1, pos + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            fail(
              'INVALID_ESCAPE',
              `Invalid unicode escape "\\u${hex}"`,
              pos - 1,
              'Use 4 hex digits after \\u or escape the backslash as \\\\.',
            );
          }
          pos += 5;
        } else {
          fail(
            'INVALID_ESCAPE',
            `Invalid escape sequence "\\${esc}" in string`,
            pos - 1,
            'Escape literal backslashes as \\\\ inside JSON strings.',
          );
        }
        continue;
      }
      if (code < 0x20) {
        const label = code === 10 ? 'newline' : code === 13 ? 'carriage return' : code === 9 ? 'tab' : `control char 0x${code.toString(16)}`;
        fail(
          'UNESCAPED_CONTROL_CHAR',
          `Unescaped literal ${label} inside string literal`,
          pos,
          'Escape literal newlines as \\n and tabs as \\t inside JSON strings.',
        );
      }
      out += ch;
      pos += 1;
    }
    fail(
      'UNTERMINATED_STRING',
      'Unterminated string literal',
      start,
      'Close the string literal and split large payloads into smaller single-file edits.',
    );
  };

  const parseNumber = () => {
    const m = text.slice(pos).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!m) {
      fail('UNEXPECTED_TOKEN', `Invalid number token near "${text.slice(pos, pos + 12)}"`, pos, 'Emit a valid JSON number.');
    }
    pos += m[0].length;
  };

  const parseValue = () => {
    skipWs();
    if (pos >= len) {
      fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON input while expecting a value', pos, 'Complete the JSON value and close all open brackets.');
    }
    const ch = text[pos];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (text.startsWith('true', pos) && !/[A-Za-z0-9_$]/.test(text[pos + 4] || '')) { pos += 4; return; }
    if (text.startsWith('false', pos) && !/[A-Za-z0-9_$]/.test(text[pos + 5] || '')) { pos += 5; return; }
    if (text.startsWith('null', pos) && !/[A-Za-z0-9_$]/.test(text[pos + 4] || '')) { pos += 4; return; }
    if (/^(?:True|False|None)(?![A-Za-z0-9_$])/.test(text.slice(pos))) {
      const lit = text.slice(pos).match(/^(?:True|False|None)/)[0];
      fail('PYTHON_LITERAL', `Invalid JSON literal "${lit}" (use lowercase JSON true/false/null)`, pos, 'Replace Python True/False/None with JSON true/false/null.');
    }
    if (ch === '/' && (text[pos + 1] === '/' || text[pos + 1] === '*')) {
      fail('COMMENTS_NOT_ALLOWED', 'Comments are not valid in strict JSON', pos, 'Remove // or /* */ comments from the JSON envelope.');
    }
    fail('UNEXPECTED_TOKEN', `Unexpected character "${ch}" while expecting a JSON value`, pos, 'Emit valid JSON syntax without prose or unquoted tokens.');
  };

  const parseObject = () => {
    pos += 1; // {
    skipWs();
    if (pos >= len) {
      fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON inside object', pos, 'Close the open object with "}".');
    }
    if (text[pos] === '}') {
      pos += 1;
      return;
    }
    for (;;) {
      skipWs();
      if (pos >= len) {
        fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON inside object', pos, 'Close the open object with "}".');
      }
      if (text[pos] !== '"') {
        fail(
          'UNEXPECTED_TOKEN',
          `Expected double-quoted property name, found "${text[pos]}"`,
          pos,
          'Wrap every JSON property name in double quotes and remove any trailing comma.',
        );
      }
      const key = parseString();
      skipWs();
      if (pos >= len || text[pos] !== ':') {
        fail(
          'MISSING_COLON',
          `Expected ":" after property "${key}"`,
          pos,
          `Insert ":" after "${key}" before its value.`,
        );
      }
      pos += 1; // :
      path.push(key);
      parseValue();
      path.pop();
      skipWs();
      if (pos >= len) {
        fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON inside object', pos, 'Close all open objects with "}".');
      }
      if (text[pos] === '}') {
        pos += 1;
        return;
      }
      if (text[pos] === ',') {
        const commaPos = pos;
        pos += 1;
        skipWs();
        if (pos < len && text[pos] === '}') {
          fail('TRAILING_COMMA', 'Trailing comma before "}"', commaPos, 'Remove the trailing comma before "}".');
        }
        continue;
      }
      fail(
        'MISSING_COMMA_OR_UNESCAPED_QUOTE',
        `Expected "," or "}" after property "${key}", found "${text[pos]}"`,
        pos,
        'Check for an unescaped inner double quote (\\") inside the previous string or a missing comma.',
      );
    }
  };

  const parseArray = () => {
    pos += 1; // [
    skipWs();
    if (pos >= len) {
      fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON inside array', pos, 'Close the open array with "]".');
    }
    if (text[pos] === ']') {
      pos += 1;
      return;
    }
    let idx = 0;
    for (;;) {
      path.push(idx);
      parseValue();
      path.pop();
      skipWs();
      if (pos >= len) {
        fail('UNCLOSED_CONTAINER', 'Unexpected end of JSON inside array', pos, 'Close the open array with "]".');
      }
      if (text[pos] === ']') {
        pos += 1;
        return;
      }
      if (text[pos] === ',') {
        const commaPos = pos;
        pos += 1;
        skipWs();
        if (pos < len && text[pos] === ']') {
          fail('TRAILING_COMMA', 'Trailing comma before "]"', commaPos, 'Remove the trailing comma before "]".');
        }
        idx += 1;
        continue;
      }
      fail(
        'MISSING_COMMA_OR_UNESCAPED_QUOTE',
        `Expected "," or "]" in array, found "${text[pos]}"`,
        pos,
        'Check for an unescaped inner double quote (\\") or a missing comma between array items.',
      );
    }
  };

  parseValue();
  skipWs();
  if (pos < len) {
    fail('TRAILING_CONTENT', `Unexpected trailing character "${text[pos]}" after JSON value`, pos, 'Emit only one JSON object inside the fenced block.');
  }
}

export function diagnoseJsonSyntax(text, { envelopeKey = 'gwa_mcp_call', windowChars = 40 } = {}) {
  const trimmed = String(text || '').trim();
  let parseError = 'invalid JSON';
  try {
    JSON.parse(trimmed);
    parseError = 'non-object JSON value';
  } catch (err) {
    parseError = String(err?.message || err || 'invalid JSON').replace(/\s+/g, ' ').trim().slice(0, 180);
  }

  const { unterminatedString, missingClosers } = scanMissingClosersAndStrings(trimmed);

  let code = 'INVALID_JSON';
  let offset = trimmed.length;
  let path = '$';
  let fixHint = 'Emit one complete valid JSON object echoing the active prompt nonce.';
  try {
    runDiagnosticRecursiveDescent(trimmed);
  } catch (err) {
    if (err?.diagCode) {
      code = err.diagCode;
      offset = err.offset;
      path = err.path || '$';
      fixHint = err.fixHint || fixHint;
      parseError = `${err.message} (${parseError})`;
    }
  }

  const { line, col } = offsetToLineCol(trimmed, offset);
  const codeFrame = buildCodeFrame(trimmed, offset, windowChars);

  const details = [`payload=${trimmed.length} chars`, `at line ${line}:${col} (${path})`, `parse error: ${parseError}`];
  if (unterminatedString) details.push('unterminated string literal');
  if (missingClosers.length > 0) {
    details.push(`missing ${missingClosers.length} closing bracket${missingClosers.length === 1 ? '' : 's'} ("${missingClosers}") at end`);
  }

  const tailPreview = trimmed.slice(-160).replace(/\r?\n/g, '\\n');
  return {
    code,
    line,
    col,
    path,
    codeFrame,
    fixHint,
    bodyChars: trimmed.length,
    parseError,
    unterminatedString,
    missingClosers,
    tailPreview,
    reason: `Malformed or truncated JSON in "${envelopeKey}" tool-call block (${details.join('; ')}); emit one complete valid JSON object echoing the active prompt nonce.`,
  };
}
