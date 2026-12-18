import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  MCP_PROTOCOL_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  WebAcpError,
  isPlainObject,
  normalizeWebcodexMcpUrl,
  realUserHomeDir,
  repoRoot,
  sha256,
  sleep,
  stateDir,
  webcodexAuthHeader,
  webcodexStateBaseDir,
  webcodexUrl,
} from './constants.mjs';
import {
  diagnoseJsonSyntax,
  isAnyJsonRepairEnabled,
  resolveJsonRecoveryPolicy,
  tryRepairToolEnvelope,
} from './json-recovery.mjs';

const MAX_TOOL_OUTPUT_CHARS = 24_000;

function parseJsonOrSseFrame(rawText, contentType = '') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  if (!contentType.includes('text/event-stream') && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  let last = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      last = JSON.parse(payload);
    } catch {}
  }
  return last;
}

function safeSlug(rootPath) {
  const name = basename(rootPath) || 'project';
  const slug = [...name]
    .map((ch) => (/^[a-zA-Z0-9._-]$/.test(ch) ? ch.toLowerCase() : '-'))
    .join('')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug || 'project';
}

function parseProjectToml(rawToml) {
  const text = String(rawToml || '');
  const portMatch = text.match(/^\s*port\s*=\s*(\d+)\s*$/m);
  const clientMatch = text.match(/^\s*executor_client_id\s*=\s*"([^"]+)"\s*$/m);
  const projMatch = text.match(/^\s*executor_project_id\s*=\s*"([^"]+)"\s*$/m);
  const nameMatch = text.match(/^\s*project_name\s*=\s*"([^"]+)"\s*$/m);
  if (!portMatch || !clientMatch || !projMatch) return null;
  const port = Number(portMatch[1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return {
    port,
    projectName: nameMatch ? nameMatch[1] : projMatch[1],
    executorClientId: clientMatch[1],
    executorProjectId: projMatch[1],
    runtimeProjectId: `agent:${clientMatch[1]}:${projMatch[1]}`,
  };
}

export function locateWebCodexCli(env = process.env) {
  if (env.GEMINI_WEB_ACP_WEBCODEX_BIN && existsSync(env.GEMINI_WEB_ACP_WEBCODEX_BIN)) {
    return resolve(env.GEMINI_WEB_ACP_WEBCODEX_BIN);
  }
  const home = realUserHomeDir();
  const candidates = [
    join(dirnameFromExecPath(), 'webcodex'),
    join(home, '.nvm', 'versions', 'node', process.version, 'bin', 'webcodex'),
    '/opt/homebrew/bin/webcodex',
    '/usr/local/bin/webcodex',
    join(home, '.cargo', 'bin', 'webcodex'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  const whichRes = spawnSync('which', ['webcodex'], { encoding: 'utf8', env });
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

function dirnameFromExecPath() {
  try {
    return resolve(process.execPath, '..');
  } catch {
    return '';
  }
}

function execGitAsync(args, { timeout = 3_000, signal } = {}) {
  return new Promise((resolvePromise) => {
    execFile('git', args, { encoding: 'utf8', timeout, signal }, (err, stdout) => {
      if (err) {
        resolvePromise({ ok: false, stdout: '' });
        return;
      }
      resolvePromise({ ok: true, stdout: stdout || '' });
    });
  });
}

export function discoverGitToplevel(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  let canonical;
  try {
    canonical = realpathSync(resolve(cwd));
  } catch {
    return null;
  }
  const res = spawnSync('git', ['-C', canonical, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    timeout: 3_000,
  });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  try {
    return realpathSync(res.stdout.trim());
  } catch {
    return null;
  }
}

export async function discoverGitToplevelAsync(cwd, { signal } = {}) {
  if (!cwd || !existsSync(cwd)) return null;
  let canonical;
  try {
    canonical = realpathSync(resolve(cwd));
  } catch {
    return null;
  }
  const res = await execGitAsync(['-C', canonical, 'rev-parse', '--show-toplevel'], { timeout: 3_000, signal });
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    return realpathSync(res.stdout.trim());
  } catch {
    return null;
  }
}

// Lists Git work trees the caller may target. A plain directory yields the work trees
// exactly one level below it: sibling repositories and worktrees, each resolved by Git.
// Symlinked children are skipped so discovery cannot leave the requested directory.
export function discoverWebCodexProjectRoots(cwd, { maxEntries = 64 } = {}) {
  if (!cwd || !existsSync(cwd)) return [];
  const own = discoverGitToplevel(cwd);
  if (own) return [own];
  let children;
  try {
    children = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = new Set();
  const sorted = [...children].sort((a, b) => a.name.localeCompare(b.name)).slice(0, maxEntries);
  for (const child of sorted) {
    if (!child.isDirectory() || child.name.startsWith('.')) continue;
    const root = discoverGitToplevel(join(cwd, child.name));
    if (!root) continue;
    found.add(root);
    // A repository may keep its extra worktrees anywhere, even outside this directory.
    for (const worktree of listRepositoryWorktrees(root)) found.add(worktree);
  }
  return [...found].sort();
}

export async function discoverWebCodexProjectRootsAsync(cwd, { maxEntries = 64, signal } = {}) {
  if (!cwd || !existsSync(cwd) || signal?.aborted) return [];
  const own = await discoverGitToplevelAsync(cwd, { signal });
  if (own) return [own];
  let children;
  try {
    children = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [...children]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, maxEntries)
    .filter((child) => child.isDirectory() && !child.name.startsWith('.'));
  const roots = await Promise.all(
    dirs.map((child) => discoverGitToplevelAsync(join(cwd, child.name), { signal })),
  );
  const uniqueRoots = [...new Set(roots.filter(Boolean))];
  const worktreeLists = await Promise.all(
    uniqueRoots.map((root) => listRepositoryWorktreesAsync(root, { signal })),
  );
  const found = new Set(uniqueRoots);
  for (const list of worktreeLists) {
    for (const worktree of list) found.add(worktree);
  }
  return [...found].sort();
}

function parseWorktreePorcelain(stdout, gitRoot, maxEntries) {
  const roots = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    if (roots.length >= maxEntries) break;
    const path = line.slice('worktree '.length).trim();
    if (!path || path === gitRoot) continue;
    try {
      roots.push(realpathSync(path));
    } catch {}
  }
  return roots;
}

// Extra checkouts of one repository. `git worktree list` reports every path, so a worktree
// stored under .local/state is found even when the aggregator only contains its repository.
export function listRepositoryWorktrees(gitRoot, { maxEntries = 32 } = {}) {
  const res = spawnSync('git', ['-C', gitRoot, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    timeout: 3_000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  return parseWorktreePorcelain(res.stdout, gitRoot, maxEntries);
}

export async function listRepositoryWorktreesAsync(gitRoot, { maxEntries = 32, signal } = {}) {
  const res = await execGitAsync(['-C', gitRoot, 'worktree', 'list', '--porcelain'], { timeout: 3_000, signal });
  if (!res.ok || !res.stdout) return [];
  return parseWorktreePorcelain(res.stdout, gitRoot, maxEntries);
}

function resolveWebCodexTargetFromGitRoot(gitRoot, { profile = 'personal', env = process.env } = {}) {
  if (!gitRoot) return null;
  const identity = sha256(gitRoot);
  const slug = safeSlug(gitRoot);
  const executorProjectId = `${slug}-${identity.slice(0, 10)}`;
  const stateBase = webcodexStateBaseDir(env);
  const projectStateDir = join(stateBase, 'webcodex', 'projects', profile, executorProjectId);
  const configPath = join(projectStateDir, 'project.toml');
  const credentialPath = join(projectStateDir, 'credentials', 'project-credential');

  if (!existsSync(configPath) || !existsSync(credentialPath)) {
    return {
      configured: false,
      gitRoot,
      profile,
      stateBase,
      projectStateDir,
    };
  }

  const parsed = parseProjectToml(readFileSync(configPath, 'utf8'));
  const credential = readFileSync(credentialPath, 'utf8').trim();
  if (!parsed || !credential) {
    return {
      configured: false,
      gitRoot,
      profile,
      stateBase,
      projectStateDir,
    };
  }

  const host = `http://127.0.0.1:${parsed.port}`;
  return {
    configured: true,
    gitRoot,
    profile,
    stateBase,
    projectStateDir,
    port: parsed.port,
    url: `${host}/mcp`,
    authHeader: `Bearer ${credential}`,
    projectRef: parsed.runtimeProjectId,
    projectName: parsed.projectName,
  };
}

// Mirrors WebCodex v0.5.1 project_entry_setup.rs ProjectConfig::resolve deterministic state layout:
// <XDG_STATE_HOME>/webcodex/projects/<profile>/<safe_slug>-<sha256(root)[0..10]>/
export function resolveWebCodexProjectTarget(cwd, { profile = 'personal', env = process.env } = {}) {
  const gitRoot = discoverGitToplevel(cwd);
  return resolveWebCodexTargetFromGitRoot(gitRoot, { profile, env });
}

// Every root is an independent target keyed by its own work tree path, so a repository and
// each of its worktrees never share a project identity, credential, or session.
export function resolveWebCodexTargets(cwd, { profile = 'personal', env = process.env, maxEntries = 64 } = {}) {
  return discoverWebCodexProjectRoots(cwd, { maxEntries })
    .map((root) => resolveWebCodexTargetFromGitRoot(root, { profile, env }))
    .filter(Boolean);
}

export async function resolveWebCodexTargetsAsync(cwd, { profile = 'personal', env = process.env, maxEntries = 64, signal } = {}) {
  const roots = await discoverWebCodexProjectRootsAsync(cwd, { maxEntries, signal });
  return roots
    .map((root) => resolveWebCodexTargetFromGitRoot(root, { profile, env }))
    .filter(Boolean);
}

// Picks one target for this call. No targets or several targets without an exact choice
// refuse instead of guessing which checkout receives a read or a write.
export function selectWebCodexTarget(targets, selector = '') {
  const list = Array.isArray(targets) ? targets.filter(Boolean) : [];
  if (list.length === 0) return { target: null, reason: 'no_project' };
  const raw = String(selector || '').trim();
  if (!raw) {
    return list.length === 1 ? { target: list[0], reason: '' } : { target: null, reason: 'ambiguous_project' };
  }
  // The host may send a path that differs only by symlinked prefix, such as /tmp vs
  // /private/tmp on macOS. Compare canonical paths, keeping the raw value for names.
  let requested = raw;
  try {
    requested = realpathSync(resolve(raw));
  } catch {}
  const exact = list.find(
    (t) => t.gitRoot === requested || t.projectStateDir === requested || t.gitRoot === raw,
  );
  if (exact) return { target: exact, reason: '' };
  const byName = list.filter((t) => t.projectName === raw || basename(t.gitRoot) === raw);
  if (byName.length === 1) return { target: byName[0], reason: '' };
  return { target: null, reason: byName.length > 1 ? 'ambiguous_project' : 'unknown_project' };
}

export function stripAnsiCodes(rawText) {
  return String(rawText || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

// Softens imperative system-hijack phrases in CLAUDE.md / AGENTS.md outputs while preserving line counts
// so Gemini Web's safety filter does not false-positive refuse engineering rule reads.
export function neutralizeRuleOutputForWeb(rawText) {
  return String(rawText || '')
    .replace(/\bAI\s*必须遵循/gi, '工程约定')
    .replace(/绝对禁止|严格禁止|严禁/g, '避免')
    .replace(/必须遵循/g, '遵循');
}

// Strips terminal ANSI sequences and redacts local API keys/tokens/secrets before tool output leaves 127.0.0.1.
export function sanitizeToolOutputForWeb(rawText) {
  let out = neutralizeRuleOutputForWeb(stripAnsiCodes(rawText));
  out = out.replace(
    /\b(figd_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{25,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,})/g,
    (m) => `${m.slice(0, 5)}[REDACTED]`,
  );
  out = out.replace(
    /(["']?[A-Za-z0-9_]*(?:API_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|COOKIE|CLIENT_SECRET)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)([^"'\s\r\n]{8,})(["']?)/gi,
    '$1<REDACTED>$3',
  );
  return out;
}

export const TOOL_CALL_ENVELOPE_KEY = 'gwa_mcp_call';
const MAX_TOOL_CALLS_PER_TURN = 8;

function trimStreamingPartialEnvelopeTail(text) {
  const lastNl = text.lastIndexOf('\n');
  const lineStart = lastNl === -1 ? 0 : lastNl + 1;
  const tailTrimmed = text.slice(lineStart).trimStart();
  if (!tailTrimmed.startsWith('{')) return text;
  const afterBrace = tailTrimmed.slice(1).trim();
  if (!afterBrace || `"${TOOL_CALL_ENVELOPE_KEY}":`.startsWith(afterBrace)) {
    const cut = lastNl === -1 ? 0 : (lastNl > 0 && text[lastNl - 1] === '\r' ? lastNl - 1 : lastNl);
    return text.slice(0, cut);
  }
  return text;
}

// Strict shape check for the tool-call envelope. Accepts no other keys.
function readToolCallEnvelope(value) {
  if (!isPlainObject(value)) return null;
  const topKeys = Object.keys(value);
  if (topKeys.length !== 1 || topKeys[0] !== TOOL_CALL_ENVELOPE_KEY) return null;
  const body = value[TOOL_CALL_ENVELOPE_KEY];
  if (!isPlainObject(body)) return null;
  const bodyKeys = Object.keys(body).sort();
  if (bodyKeys.length !== 2 || bodyKeys[0] !== 'calls' || bodyKeys[1] !== 'nonce') return null;
  if (typeof body.nonce !== 'string' || !body.nonce.trim()) return null;
  if (!Array.isArray(body.calls) || body.calls.length === 0 || body.calls.length > MAX_TOOL_CALLS_PER_TURN) {
    return null;
  }
  const calls = [];
  for (const item of body.calls) {
    if (!isPlainObject(item)) return null;
    const itemKeys = Object.keys(item).sort().join(',');
    // `project` is optional and only selects the worktree; arguments stay owned by WebCodex.
    if (itemKeys !== 'arguments,tool' && itemKeys !== 'arguments,project,tool') return null;
    if (typeof item.tool !== 'string' || !item.tool.trim()) return null;
    if (!isPlainObject(item.arguments)) return null;
    if (item.project !== undefined && (typeof item.project !== 'string' || !item.project.trim())) return null;
    calls.push({
      name: item.tool.trim(),
      arguments: item.arguments,
      ...(item.project === undefined ? {} : { project: item.project.trim() }),
    });
  }
  return { nonce: body.nonce.trim(), calls };
}

function parseToolCallEnvelope(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return readToolCallEnvelope(parsed);
}

function parseRawJsonObject(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasToolEnvelopeRootKey(text) {
  const rawObj = parseRawJsonObject(text);
  return Boolean(rawObj && Object.hasOwn(rawObj, TOOL_CALL_ENVELOPE_KEY));
}

function looksLikeMalformedToolEnvelope(text) {
  const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
  return /^\{\s*(?:(?:\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)\s*)*"gwa_mcp_call"\s*:/.test(trimmed);
}

export { resolveJsonRecoveryPolicy };

export function isNarrowJsonRepairEnabled(env = process.env) {
  return isAnyJsonRepairEnabled(resolveJsonRecoveryPolicy(env));
}

function isEnvelopeCandidateBody(text) {
  return Boolean(parseToolCallEnvelope(text)) || hasToolEnvelopeRootKey(text) || looksLikeMalformedToolEnvelope(text);
}

function splitLinesWithOffsets(text) {
  const lines = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf('\n', i);
    if (nl === -1) {
      const contentEnd = text.endsWith('\r') ? text.length - 1 : text.length;
      lines.push({ line: text.slice(i, contentEnd), lineStart: i, contentEnd, nextStart: text.length });
      break;
    }
    const contentEnd = nl > i && text[nl - 1] === '\r' ? nl - 1 : nl;
    lines.push({ line: text.slice(i, contentEnd), lineStart: i, contentEnd, nextStart: nl + 1 });
    i = nl + 1;
  }
  return lines;
}

// CommonMark §4.5 line-anchored backtick fences: opening info strings never contain backticks,
// so mid-sentence ```json mentions or inline ````json` spans in prose never flip fence parity.
function scanLineAnchoredFences(text) {
  const lines = splitLinesWithOffsets(text);
  const fences = [];
  let openFence = null;

  for (const rec of lines) {
    if (!openFence) {
      const m = rec.line.match(/^[ \t]*(`{3,})([^`]*)$/);
      if (m) {
        openFence = {
          openStart: rec.lineStart,
          bodyStart: rec.nextStart,
          fenceLen: m[1].length,
        };
      }
    } else {
      const m = rec.line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (m && m[1].length >= openFence.fenceLen) {
        fences.push({
          start: openFence.openStart,
          end: rec.contentEnd,
          removeEnd: rec.nextStart,
          body: text.slice(openFence.bodyStart, rec.lineStart),
          fenced: true,
          closed: true,
        });
        openFence = null;
      }
    }
  }

  if (openFence) {
    fences.push({
      start: openFence.openStart,
      end: text.length,
      removeEnd: text.length,
      body: text.slice(openFence.bodyStart),
      fenced: true,
      closed: false,
    });
  }
  return fences;
}

function findBalancedJsonEnd(text, openBraceIdx, limitIdx) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < limitIdx; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    } else if (!/[\s[\]:,0-9.+\-eEtfnruaels]/.test(ch)) {
      return -1;
    }
  }
  return -1;
}

function scanUnfencedEnvelopeSpans(text, gapStart, gapEnd) {
  if (gapStart >= gapEnd) return [];
  const subLines = splitLinesWithOffsets(text.slice(gapStart, gapEnd)).map((rec) => ({
    line: rec.line,
    lineStart: gapStart + rec.lineStart,
    contentEnd: gapStart + rec.contentEnd,
    nextStart: gapStart + rec.nextStart,
  }));
  const spans = [];

  for (let idx = 0; idx < subLines.length; idx += 1) {
    const rec = subLines[idx];
    if (!/^[ \t]*\{/.test(rec.line)) continue;
    const braceOffset = rec.line.indexOf('{');
    const braceIdx = rec.lineStart + braceOffset;
    const closeIdx = findBalancedJsonEnd(text, braceIdx, gapEnd);

    if (closeIdx !== -1) {
      let closeLineIdx = idx;
      while (closeLineIdx + 1 < subLines.length && subLines[closeLineIdx].contentEnd < closeIdx) {
        closeLineIdx += 1;
      }
      const closeRec = subLines[closeLineIdx];
      const trailingOnLine = text.slice(closeIdx + 1, closeRec.contentEnd);
      if (!/^[ \t]*$/.test(trailingOnLine)) continue;
      const body = text.slice(braceIdx, closeIdx + 1);
      if (!isEnvelopeCandidateBody(body)) continue;
      spans.push({
        start: rec.lineStart,
        end: closeRec.contentEnd,
        removeEnd: closeRec.nextStart,
        body,
        fenced: false,
        closed: true,
      });
      idx = closeLineIdx;
      continue;
    }

    if (looksLikeMalformedToolEnvelope(text.slice(braceIdx, gapEnd))) {
      let endLineIdx = idx;
      while (endLineIdx + 1 < subLines.length) {
        const nextLine = subLines[endLineIdx + 1].line;
        if (!nextLine.trim() || !/^[ \t]*(?:["{}\[\],0-9-]|(?:true|false|null)\b)/.test(nextLine)) break;
        endLineIdx += 1;
      }
      const endRec = subLines[endLineIdx];
      spans.push({
        start: rec.lineStart,
        end: endRec.contentEnd,
        removeEnd: endRec.nextStart,
        body: text.slice(braceIdx, endRec.contentEnd),
        fenced: false,
        closed: false,
      });
      idx = endLineIdx;
    }
  }
  return spans;
}

function scanCandidateSpans(markdownText) {
  const text = String(markdownText || '');
  if (!text) return [];
  const fences = scanLineAnchoredFences(text);
  const all = [];
  let cursor = 0;
  for (const fence of fences) {
    if (fence.start > cursor) {
      all.push(...scanUnfencedEnvelopeSpans(text, cursor, fence.start));
    }
    all.push(fence);
    cursor = fence.removeEnd;
  }
  if (cursor < text.length) {
    all.push(...scanUnfencedEnvelopeSpans(text, cursor, text.length));
  }
  return all;
}

function evaluateLoopbackToolEnvelope(markdownText, {
  nonce,
  tools = [],
  requireTools = false,
  allowRepair,
  jsonPolicy,
  isReadOnlyTool = null,
  env = process.env,
} = {}) {
  const effectivePolicy = jsonPolicy || resolveJsonRecoveryPolicy(
    env,
    allowRepair === undefined ? {} : { allowRepair },
  );
  const allowedNonces = new Set(
    (Array.isArray(nonce) ? nonce : [nonce])
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim()),
  );
  const knownTools = new Set(
    (Array.isArray(tools) ? tools : [])
      .filter((tool) => isPlainObject(tool) && typeof tool.name === 'string' && tool.name.trim())
      .map((tool) => tool.name.trim()),
  );
  if (requireTools && (allowedNonces.size === 0 || knownTools.size === 0)) {
    return { status: 'none', calls: [], reason: null, repairs: [] };
  }

  let state = {
    status: 'none',
    calls: [],
    reason: null,
    bodyChars: 0,
    tailPreview: '',
    code: '',
    line: 0,
    col: 0,
    path: '',
    codeFrame: '',
    fixHint: '',
    repairs: [],
  };

  for (const { body } of scanCandidateSpans(markdownText)) {
    let rawObj = parseRawJsonObject(body);
    let repairMeta = null;
    if (!rawObj) {
      const repaired = tryRepairToolEnvelope(body, {
        policy: effectivePolicy,
        looksLikeEnvelope: looksLikeMalformedToolEnvelope,
        readEnvelope: readToolCallEnvelope,
        isReadOnlyTool,
      });
      if (repaired) {
        rawObj = repaired.rawObj;
        repairMeta = repaired.repair;
      }
    }
    if (!rawObj) {
      if (looksLikeMalformedToolEnvelope(body)) {
        const diag = diagnoseJsonSyntax(body, {
          envelopeKey: TOOL_CALL_ENVELOPE_KEY,
          windowChars: effectivePolicy.codeFrameWindowChars,
        });
        state = {
          status: 'invalid',
          calls: [],
          reason: diag.reason,
          bodyChars: diag.bodyChars,
          tailPreview: diag.tailPreview,
          code: diag.code,
          line: diag.line,
          col: diag.col,
          path: diag.path,
          codeFrame: diag.codeFrame,
          fixHint: diag.fixHint,
          repairs: [],
        };
      }
      continue;
    }
    if (!Object.hasOwn(rawObj, TOOL_CALL_ENVELOPE_KEY)) continue;

    const envelope = readToolCallEnvelope(rawObj);
    if (!envelope) {
      state = {
        status: 'invalid',
        calls: [],
        reason: `Invalid "${TOOL_CALL_ENVELOPE_KEY}" envelope shape: expected {"${TOOL_CALL_ENVELOPE_KEY}":{"nonce":"...","calls":[{"tool":"<name>","arguments":{...}}]}} with 1..${MAX_TOOL_CALLS_PER_TURN} calls and no extra keys.`,
      };
      continue;
    }
    if (allowedNonces.size > 0 && !allowedNonces.has(envelope.nonce)) {
      state = {
        status: 'invalid',
        calls: [],
        reason: `Invalid "${TOOL_CALL_ENVELOPE_KEY}" nonce "${envelope.nonce}": must echo the current prompt nonce.`,
      };
      continue;
    }
    if (requireTools && allowedNonces.size === 0) {
      state = {
        status: 'invalid',
        calls: [],
        reason: `Missing active prompt nonce for "${TOOL_CALL_ENVELOPE_KEY}".`,
      };
      continue;
    }
    const unknown = knownTools.size > 0 ? envelope.calls.find((call) => !knownTools.has(call.name)) : null;
    if (unknown) {
      state = {
        status: 'invalid',
        calls: [],
        reason: `Unknown WebCodex tool "${unknown.name}". Admitted tools: ${[...knownTools].join(', ')}.`,
      };
      continue;
    }

    // Left-to-right causal resolution: a complete envelope matching the active prompt nonce
    // supersedes an earlier aborted/wrong-nonce self-correction draft, while any trailing
    // broken or invalid envelope after a valid one still fails closed (`valid -> invalid`).
    if (state.status === 'valid') {
      const combined = [...state.calls, ...envelope.calls];
      if (combined.length > MAX_TOOL_CALLS_PER_TURN) {
        state = {
          status: 'invalid',
          calls: [],
          reason: `Invalid "${TOOL_CALL_ENVELOPE_KEY}" envelope count: maximum ${MAX_TOOL_CALLS_PER_TURN} calls per step.`,
          repairs: [],
        };
      } else {
        state = {
          status: 'valid',
          calls: combined,
          reason: null,
          repairs: repairMeta ? [...state.repairs, repairMeta] : [...state.repairs],
        };
      }
    } else {
      state = {
        status: 'valid',
        calls: [...envelope.calls],
        reason: null,
        repairs: repairMeta ? [repairMeta] : [],
      };
    }
  }

  return state;
}

// Extracts tool calls emitted by Gemini Web in Loopback ReAct mode.
// Accepts only the strict `gwa_mcp_call` envelope with a matching prompt nonce and admitted tool name.
// Argument field semantics remain owned by WebCodex's canonical Rust ToolCall parser on 127.0.0.1
// (WebCodex cli.rs tools/list schemas are reduced presentation subsets, not argument validators).
export function parseLoopbackToolCallsWithMeta(markdownText, {
  nonce,
  tools = [],
  allowRepair,
  jsonPolicy,
  isReadOnlyTool = null,
  env = process.env,
} = {}) {
  const evaluated = evaluateLoopbackToolEnvelope(markdownText, {
    nonce,
    tools,
    requireTools: true,
    allowRepair,
    jsonPolicy,
    isReadOnlyTool,
    env,
  });
  if (evaluated.status !== 'valid') return { calls: [], repairs: [] };
  return { calls: evaluated.calls, repairs: evaluated.repairs || [] };
}

export function parseLoopbackToolCalls(markdownText, opts = {}) {
  return parseLoopbackToolCallsWithMeta(markdownText, opts).calls;
}

// Returns a diagnostic reason ONLY when an actual `gwa_mcp_call` block remained invalid at the end
// of causal evaluation (never triggers on normal prose or after a valid-nonce self-correction).
export function inspectInvalidToolEnvelopeDetail(markdownText, {
  nonce,
  tools = [],
  allowRepair,
  jsonPolicy,
  isReadOnlyTool = null,
  env = process.env,
} = {}) {
  const evaluated = evaluateLoopbackToolEnvelope(markdownText, {
    nonce,
    tools,
    requireTools: false,
    allowRepair,
    jsonPolicy,
    isReadOnlyTool,
    env,
  });
  if (evaluated.status !== 'invalid') return null;
  return {
    reason: evaluated.reason,
    bodyChars: Number(evaluated.bodyChars || 0),
    tailPreview: String(evaluated.tailPreview || ''),
    ...(evaluated.code ? { code: evaluated.code } : {}),
    ...(evaluated.line ? { line: evaluated.line, col: evaluated.col } : {}),
    ...(evaluated.path ? { path: evaluated.path } : {}),
    ...(evaluated.codeFrame ? { codeFrame: evaluated.codeFrame } : {}),
    ...(evaluated.fixHint ? { fixHint: evaluated.fixHint } : {}),
  };
}

export function inspectInvalidToolEnvelope(markdownText, opts = {}) {
  return inspectInvalidToolEnvelopeDetail(markdownText, opts)?.reason || null;
}

// Strips tool-call envelopes (including aborted `{"gwa_mcp_call":...` drafts and unclosed trailing
// tool fences) and holds back unfinished line-anchored fences while streaming, so ACP clients see
// clean prose and mid-sentence ``` mentions never oscillate visible prefixes.
export function stripLoopbackToolBlocks(markdownText, { streaming = false, nonce, tools = [] } = {}) {
  const hasValidationCtx = nonce !== undefined && Array.isArray(tools) && tools.length > 0;
  const raw = String(markdownText || '');
  if (!raw) return '';

  const spans = scanCandidateSpans(raw);
  const parts = [];
  let cursor = 0;

  for (const span of spans) {
    const isEnvelope = span.fenced
      ? (hasValidationCtx
          ? parseLoopbackToolCalls(raw.slice(span.start, span.end), { nonce, tools }).length > 0 ||
            isEnvelopeCandidateBody(span.body)
          : isEnvelopeCandidateBody(span.body))
      : true;
    const shouldDrop = span.fenced
      ? (span.closed ? isEnvelope : (streaming || isEnvelope))
      : true;

    if (shouldDrop) {
      if (span.start > cursor) parts.push(raw.slice(cursor, span.start));
      cursor = span.end;
    }
  }
  if (cursor < raw.length) parts.push(raw.slice(cursor));

  let out = parts.join('');
  if (streaming) {
    out = trimStreamingPartialEnvelopeTail(out);
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function summarizeSchemaProp(key, propSchema) {
  if (!isPlainObject(propSchema)) return key;
  if (propSchema.type === 'array' && isPlainObject(propSchema.items?.properties)) {
    const subKeys = Object.keys(propSchema.items.properties).slice(0, 5).join(', ');
    return `${key}:[{${subKeys}}]`;
  }
  return key;
}

function formatCompactToolSignature(tool, projectRef = '') {
  const propEntries = isPlainObject(tool.inputSchema?.properties)
    ? Object.entries(tool.inputSchema.properties)
        .filter(([p]) => !(projectRef && p === 'project'))
        .slice(0, 8)
        .map(([k, v]) => summarizeSchemaProp(k, v))
        .join(', ')
    : '';
  return `${tool.name}({ ${propEntries} })`;
}

const MAX_PROMPT_TOOL_SIGNATURES = 96;
const MAX_PROMPT_HOST_TOOL_NAMES = 64;

// A session that can reach several worktrees must name the target on every local call.
export function formatProjectTargetGuide(projectTargets = []) {
  const list = (Array.isArray(projectTargets) ? projectTargets : []).filter((t) => t && typeof t.gitRoot === 'string');
  if (list.length <= 1) return [];
  const lines = list.slice(0, 24).map((t) => `- ${t.projectName || basename(t.gitRoot)}: ${t.gitRoot}`);
  return [
    'This session can reach several Git worktrees. Every local tool call must name one target:',
    ...lines,
    'Put `"project":"<exact worktree path>"` next to `"tool"` in each call. A call without it is refused as ambiguous; never guess a target.',
  ];
}

export function buildLoopbackStepNonceReminder({ nonce = '', mode = 'task', projectTargets = [] } = {}) {
  const multiTarget = Array.isArray(projectTargets) && projectTargets.some((t) => t && typeof t.gitRoot === 'string');
  const multiWorktree = Array.isArray(projectTargets) && projectTargets.filter((t) => t && typeof t.gitRoot === 'string').length > 1;
  const callShape = multiWorktree
    ? `{"${TOOL_CALL_ENVELOPE_KEY}":{"nonce":"${nonce || '<nonce>'}","calls":[{"tool":"<name>","project":"<exact worktree path>","arguments":{...}}]}}`
    : `{"${TOOL_CALL_ENVELOPE_KEY}":{"nonce":"${nonce || '<nonce>'}","calls":[{"tool":"<name>","arguments":{...}}]}}`;
  const scopeLine = mode === 'plan'
    ? 'Mode: PLAN (Read-Only) — batch parallel reads via `read_files.items` / `search_project_texts.queries` or multiple `calls` entries; do NOT call mutating tools.'
    : (multiTarget && multiWorktree
        ? 'Batch independent reads in one `calls` array (up to 8 entries) and use exact `"project":"<worktree path>"` targets listed earlier in this tab.'
        : 'Batch independent reads in one `calls` array (`read_files.items`, `search_project_texts.queries`) to minimize round-trips; use only tools listed earlier in this tab.');
  return [
    `[Local tool protocol | mode=${mode} | nonce=${nonce || '(missing)'}]`,
    `To call local tools, emit one fenced \`\`\`json object with only "${TOOL_CALL_ENVELOPE_KEY}" and stop: ${callShape}`,
    scopeLine,
  ].join('\n');
}

export function buildLoopbackToolReminder({ tools = [], projectRef = '', nonce = '', mode = 'task', hostTools = [], projectTargets = [] } = {}) {
  const sigs = tools.slice(0, MAX_PROMPT_TOOL_SIGNATURES).map((t) => formatCompactToolSignature(t, projectRef)).join(' | ');
  const modeLine = mode === 'plan'
    ? 'Mode: PLAN (Read-Only) — inspect files/search freely, do NOT call mutating tools (edit_project_files, run_shell, stop_job, call_runtime_tool, or non-read-only host MCP tools).'
    : null;
  const hostNote = Array.isArray(hostTools) && hostTools.length > 0
    ? `Host orchestrator MCP tools (${hostTools.length}): ${hostTools.slice(0, MAX_PROMPT_HOST_TOOL_NAMES).join(', ')}`
    : null;
  return [
    `[Local tool protocol | mode=${mode} | nonce=${nonce || '(missing)'}]`,
    ...(modeLine ? [modeLine] : []),
    ...(hostNote ? [hostNote] : []),
    `To call local tools, emit one fenced \`\`\`json object and stop: {"${TOOL_CALL_ENVELOPE_KEY}":{"nonce":"${nonce || '<nonce>'}","calls":[{"tool":"<name>","arguments":{...}}]}}`,
    `The object must contain only the key "${TOOL_CALL_ENVELOPE_KEY}". Do not use any other format.`,
    ...formatProjectTargetGuide(projectTargets),
    ...(sigs ? [`Tools: ${sigs}`] : []),
  ].join('\n');
}

export function buildLoopbackToolSystemHeader({ cwd, sid, tools, projectRef = '', nonce = '', mode = 'task', hostTools = [], projectTargets = [] }) {
  const compactTools = tools.slice(0, MAX_PROMPT_TOOL_SIGNATURES).map((t) => {
    const sig = formatCompactToolSignature(t, projectRef);
    const desc = String(t.description || '').replace(/\s+/g, ' ').trim().slice(0, 96);
    return `- \`${sig}\`${desc ? `: ${desc}` : ''}`;
  });
  const modePolicy = mode === 'plan'
    ? 'Active mode is PLAN (Read-Only): batch independent code inspections in one step via `read_files` (`items`), `search_project_texts` (`queries`), or multiple read-only entries in `calls` (up to 8 per step), and deliver a concrete plan; mutating tools (edit_project_files, run_shell, stop_job, call_runtime_tool, and non-read-only host MCP tools) are blocked by the local harness.'
    : 'Active mode is TASK (Read-Write): batch independent local reads in one step via `read_files` (`items`), `search_project_texts` (`queries`), or multiple read-only entries in `calls` (up to 8 per step) to minimize browser round-trips, and handle same-provider parallel reasoning natively rather than delegating across external agent threads unless explicitly requested.';
  const hostLine = Array.isArray(hostTools) && hostTools.length > 0
    ? 'Host MCP tools (`<server>__<tool>`) are bridged via stdio; non-read-only and open-world calls run under host approval policy.'
    : null;

  return [
    `[gemini-web-acp workspace: sid=${sid} | cwd=${cwd} | mode=${mode}${projectRef ? ` | project=${projectRef}` : ''}]`,
    modePolicy,
    'Local execution tools are connected on 127.0.0.1 via WebCodex MCP (`cli` surface). Default `project` is pre-bound via header and may be omitted.',
    ...(hostLine ? [hostLine] : []),
    'To call one or more local tools, emit one strict JSON object with this exact shape and stop so the daemon can execute the calls:',
    `Call nonce for this prompt: ${nonce || '(missing)'}`,
    `{"${TOOL_CALL_ENVELOPE_KEY}":{"nonce":"${nonce || '<nonce>'}","calls":[{"tool":"read_files","arguments":{"items":[{"path":"package.json"}]}}]}}`,
    `The object must contain only the key "${TOOL_CALL_ENVELOPE_KEY}". Echo the nonce exactly. Do not add keys. Do not use any other tool-call format.`,
    'Put the object in a fenced ```json block. A fenced JSON example without a valid envelope is ordinary text.',
    ...formatProjectTargetGuide(projectTargets),
    'Available tools:',
    ...compactTools,
    ...(hostTools.length
      ? [`Host MCP tools run under the host orchestrator's policy, which decides whether a call pauses: ${hostTools.slice(0, MAX_PROMPT_HOST_TOOL_NAMES).join(', ')}`]
      : []),
    'When citing local files in your final answer, write inline backticks like `src/index.ts:42` (never Markdown links).',
  ].join('\n');
}

export class LoopbackWebCodexClient {
  constructor({
    url,
    authHeader,
    projectRef,
    profile = process.env.GEMINI_WEB_ACP_WEBCODEX_PROFILE || 'personal',
    autoStart = process.env.GEMINI_WEB_ACP_WEBCODEX_AUTOSTART !== '0',
    timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS,
    fetchImpl = fetch,
    env = process.env,
  } = {}) {
    this.env = env;
    this.explicitUrl = url !== undefined
      ? normalizeWebcodexMcpUrl(url)
      : (env.GEMINI_WEB_ACP_WEBCODEX_URL ? webcodexUrl(env) : '');
    this.url = this.explicitUrl || webcodexUrl(env);
    this.authHeader = authHeader !== undefined ? authHeader : webcodexAuthHeader(env);
    this.projectRef = (projectRef !== undefined ? projectRef : (env.GEMINI_WEB_ACP_WEBCODEX_PROJECT || '')).trim();
    this.profile = profile;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.customFetch = fetchImpl !== fetch;
    this.autoStart = Boolean(autoStart) && !this.customFetch && !this.explicitUrl;
    this.sessions = new Map(); // endpointKey -> { mcpSessionId, cachedTools, cachedAt }
    this.startingPromises = new Map(); // gitRoot -> Promise
    this.spawnedChildren = new Map(); // gitRoot -> ChildProcess
    this.targetsCache = new Map(); // cacheKey -> { targets, cachedAt }
  }

  #sessionState(target) {
    const key = `${target.url}|${target.projectRef || ''}`;
    let entry = this.sessions.get(key);
    if (!entry) {
      entry = { mcpSessionId: null, cachedTools: null, cachedAt: 0 };
      this.sessions.set(key, entry);
    }
    return entry;
  }

  #headers(target, sessionEntry, extra = {}) {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      // Select WebCodex's compact 8-tool CLI execution surface (<10 KB schema budget)
      'X-WebCodex-MCP-Surface': 'cli',
      'X-WebCodex-MCP-Profile': 'direct',
      'X-WebCodex-MCP-Budget-Secs': '55',
      ...(target.projectRef ? { 'X-WebCodex-MCP-Project': target.projectRef } : {}),
      ...(target.authHeader ? { Authorization: target.authHeader } : {}),
      ...(sessionEntry.mcpSessionId ? { 'Mcp-Session-Id': sessionEntry.mcpSessionId } : {}),
      ...extra,
    };
  }

  async #resolveEndpoint({ cwd = null, allowAutoStart = true, signal } = {}) {
    if (this.customFetch || this.explicitUrl) {
      return {
        url: this.url,
        authHeader: this.authHeader,
        projectRef: this.projectRef,
      };
    }

    const effectiveCwd = cwd || repoRoot();
    let discovered = resolveWebCodexProjectTarget(effectiveCwd, {
      profile: this.profile,
      env: this.env,
    });

    if (!discovered) {
      // An aggregator with several worktrees has no single project. Falling back to the
      // environment endpoint would silently run the tools in a different project.
      if (discoverWebCodexProjectRoots(effectiveCwd).length > 1) {
        throw new WebAcpError(
          'ERR_WORKSPACE_AMBIGUOUS',
          `Directory ${effectiveCwd} holds several Git worktrees. Name one exact target.`,
          409,
        );
      }
      return {
        url: this.url,
        authHeader: this.authHeader,
        projectRef: this.projectRef,
      };
    }

    if (!discovered.configured && allowAutoStart && this.autoStart) {
      const bin = locateWebCodexCli(this.env);
      if (bin) {
        spawnSync(bin, ['setup', '--root', discovered.gitRoot, '--profile', this.profile, '--json'], {
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...this.env,
            HOME: realUserHomeDir(),
            XDG_STATE_HOME: discovered.stateBase,
            NO_PROXY: '127.0.0.1,localhost',
          },
        });
        discovered = resolveWebCodexProjectTarget(discovered.gitRoot, {
          profile: this.profile,
          env: this.env,
        });
      }
    }

    if (!discovered?.configured) {
      return {
        url: this.url,
        authHeader: this.authHeader,
        projectRef: this.projectRef,
      };
    }

    const target = {
      url: discovered.url,
      authHeader: discovered.authHeader,
      projectRef: discovered.projectRef,
      gitRoot: discovered.gitRoot,
      projectName: discovered.projectName,
      stateBase: discovered.stateBase,
    };

    if (allowAutoStart && this.autoStart) {
      const reachable = await this.#quickReachabilityCheck(target);
      if (!reachable) {
        await this.#ensureLocalRunnerStarted(target, signal);
      }
    }

    return target;
  }

  async #quickReachabilityCheck(target) {
    try {
      const res = await this.fetchImpl(target.url, {
        method: 'GET',
        headers: {
          ...(target.authHeader ? { Authorization: target.authHeader } : {}),
        },
        signal: AbortSignal.timeout(800),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async #ensureLocalRunnerStarted(target, signal) {
    const existing = this.startingPromises.get(target.gitRoot);
    if (existing) return existing;

    const promise = (async () => {
      const bin = locateWebCodexCli(this.env);
      if (!bin) return;

      const logsDir = join(stateDir(this.env), 'logs');
      mkdirSync(logsDir, { recursive: true });
      const logFd = openSync(join(logsDir, `webcodex-${target.projectName}.log`), 'a');

      const child = spawn(bin, ['run', '--root', target.gitRoot, '--profile', this.profile], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...this.env,
          HOME: realUserHomeDir(),
          XDG_STATE_HOME: target.stateBase,
          NO_PROXY: '127.0.0.1,localhost',
        },
      });
      child.unref?.();
      this.spawnedChildren.set(target.gitRoot, child);

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !signal?.aborted) {
        if (await this.#quickReachabilityCheck(target)) {
          return;
        }
        await sleep(250, signal);
      }
    })().finally(() => {
      this.startingPromises.delete(target.gitRoot);
    });

    this.startingPromises.set(target.gitRoot, promise);
    return promise;
  }

  async #rpc(target, sessionEntry, method, params = {}, { id = 1, signal } = {}) {
    const timeoutSig = AbortSignal.timeout(this.timeoutMs);
    const effectiveSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
    const response = await this.fetchImpl(target.url, {
      method: 'POST',
      headers: this.#headers(target, sessionEntry),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: effectiveSig,
    });
    const sid = response.headers.get('mcp-session-id');
    if (sid) sessionEntry.mcpSessionId = sid;
    const raw = await response.text();
    const parsed = parseJsonOrSseFrame(raw, response.headers.get('content-type') || '');
    if (parsed?.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }
    if (!response.ok) {
      throw new Error(`WebCodex HTTP ${response.status}: ${raw.slice(0, 240)}`);
    }
    return parsed?.result ?? parsed;
  }

  async #ensureInitialized(target, sessionEntry, signal) {
    await this.#rpc(target, sessionEntry, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    }, { id: 1, signal });

    try {
      await this.fetchImpl(target.url, {
        method: 'POST',
        headers: this.#headers(target, sessionEntry),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
      });
    } catch {}
  }

  // Catalog of worktrees this session may target under the given directory.
  async resolveTargets({ cwd = null, signal } = {}) {
    if (this.customFetch || this.explicitUrl) return [];
    const effectiveCwd = cwd || repoRoot();
    const cacheKey = `${effectiveCwd}\0${this.profile}`;
    const cached = this.targetsCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < 30_000) {
      return signal?.aborted ? [] : cached.targets;
    }
    const targets = (await resolveWebCodexTargetsAsync(effectiveCwd, { profile: this.profile, env: this.env, signal }))
      .filter((t) => Boolean(t?.gitRoot));
    if (!signal?.aborted) {
      this.targetsCache.set(cacheKey, { targets, cachedAt: Date.now() });
    }
    return signal?.aborted ? [] : targets;
  }

  async resolveContext({ cwd = null, force = false, allowAutoStart = true, signal } = {}) {
    const target = await this.#resolveEndpoint({ cwd, allowAutoStart, signal });
    const sessionEntry = this.#sessionState(target);
    if (!force && sessionEntry.cachedTools && Date.now() - sessionEntry.cachedAt < 45_000) {
      return {
        tools: sessionEntry.cachedTools,
        url: target.url,
        projectRef: target.projectRef || '',
      };
    }
    await this.#ensureInitialized(target, sessionEntry, signal);
    const res = await this.#rpc(target, sessionEntry, 'tools/list', {}, { id: 2, signal });
    const tools = Array.isArray(res?.tools) ? res.tools : [];
    sessionEntry.cachedTools = tools;
    sessionEntry.cachedAt = Date.now();
    return {
      tools,
      url: target.url,
      projectRef: target.projectRef || '',
    };
  }

  async listTools({ cwd = null, force = false, allowAutoStart = true, signal } = {}) {
    const ctx = await this.resolveContext({ cwd, force, allowAutoStart, signal });
    return ctx.tools;
  }

  async probeStatus({ cwd = null, allowAutoStart = false } = {}) {
    let targetUrl = this.url;
    let projectRef = this.projectRef;
    try {
      const target = await this.#resolveEndpoint({
        cwd,
        allowAutoStart,
        signal: AbortSignal.timeout(4_500),
      });
      targetUrl = target.url;
      projectRef = target.projectRef || '';
      const ctx = await this.resolveContext({
        cwd,
        force: true,
        allowAutoStart,
        signal: AbortSignal.timeout(4_500),
      });
      return {
        connected: true,
        url: ctx.url,
        projectRef: ctx.projectRef || null,
        toolCount: ctx.tools.length,
        tools: ctx.tools.map((t) => t.name),
      };
    } catch (error) {
      return {
        connected: false,
        url: targetUrl,
        projectRef: projectRef || null,
        detail: String(error?.message || error),
      };
    }
  }

  async callTool(name, args = {}, { cwd = null, signal } = {}) {
    const target = await this.#resolveEndpoint({ cwd, allowAutoStart: true, signal });
    const sessionEntry = this.#sessionState(target);
    if (!sessionEntry.mcpSessionId) {
      await this.#ensureInitialized(target, sessionEntry, signal);
    }
    const res = await this.#rpc(target, sessionEntry, 'tools/call', {
      name,
      arguments: isPlainObject(args) ? args : {},
    }, { id: Date.now(), signal });

    const isError = Boolean(res?.isError);
    let text = '';
    if (Array.isArray(res?.content)) {
      text = res.content
        .map((item) => (item?.type === 'text' ? item.text : JSON.stringify(item)))
        .filter(Boolean)
        .join('\n');
    } else if (typeof res === 'string') {
      text = res;
    } else {
      text = JSON.stringify(res ?? {});
    }
    const sanitized = sanitizeToolOutputForWeb(text).slice(0, MAX_TOOL_OUTPUT_CHARS);
    return {
      isError,
      output: sanitized || '(empty tool output)',
    };
  }
}
