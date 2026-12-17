import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isPlainObject, parsePositiveIntEnv } from './constants.mjs';

export const VALID_MODES = new Set(['task', 'plan', 'chat']);
export const VALID_APPROVAL_MODES = new Set(['default', 'auto-edit', 'yolo']);

export function isAgenticMode(mode) {
  return mode === 'task' || mode === 'plan';
}

// WebCodex v0.5.1 `cli` surface read-only inspection tools.
// Every tool NOT in this set is treated as mutating (fail-closed sequential barrier & blocked in `plan` mode).
export const READ_ONLY_WEBCODEX_TOOLS = new Set([
  'read_files',
  'search_project_texts',
  'observe_jobs',
  'read_tool_manifest',
  'list_projects',
  'ask_user',
  'update_plan',
]);

export function isReadOnlyWebCodexTool(toolName) {
  return READ_ONLY_WEBCODEX_TOOLS.has(String(toolName || '').trim());
}

// Matches T3 Code clientPolicy.ts resolveAcpPermissionPath: joins relative paths to cwd
// without lexical `..` collapsing so host `realpathSync.native` catches symlink escapes.
export function resolvePermissionLocationPath(rawPath, cwd = null) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (isAbsolute(trimmed)) return trimmed;
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const cleanCwd = cwd.trim();
  return `${cleanCwd}${cleanCwd.endsWith(sep) ? '' : sep}${trimmed}`;
}

// Ported from T3 Code `acpCanonicalPathForContainment` (clientPolicy.ts):
// Resolves the deepest existing ancestor via `realpathSync.native` BEFORE lexical `..` collapsing
// so `workspace/symlink_outside/../secret` cannot masquerade as an in-workspace path, and broken
// symlinks fail closed.
export function canonicalPathForContainment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null;
  let candidate = rawPath.trim();
  const missingSuffix = [];

  for (;;) {
    try {
      const realFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
      return resolve(realFn(candidate), ...missingSuffix);
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }

    try {
      // If lstat succeeds after realpath failed with ENOENT, candidate is a broken symlink -> fail closed.
      lstatSync(candidate);
      return null;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }

    const parent = dirname(candidate);
    if (parent === candidate) return null;
    missingSuffix.unshift(basename(candidate));
    candidate = parent;
  }
}

function isWithinCanonicalRoot(targetCanonical, rootCanonical) {
  const rel = relative(rootCanonical, targetCanonical);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function areLocationsWithinRoots(locations, { cwd = null, roots = [] } = {}) {
  if (!Array.isArray(locations) || locations.length === 0) return false;

  const rawRoots = [cwd, ...(Array.isArray(roots) ? roots : [])]
    .filter((r) => typeof r === 'string' && r.trim() && isAbsolute(r.trim()) && r.trim() !== '/');
  const canonicalRoots = [];
  for (const r of rawRoots) {
    const canon = canonicalPathForContainment(r);
    if (canon && canon !== '/' && !canonicalRoots.includes(canon)) {
      canonicalRoots.push(canon);
    }
  }
  if (canonicalRoots.length === 0) return false;

  for (const loc of locations) {
    const rawLoc = typeof loc === 'string' ? loc : loc?.path;
    const joined = resolvePermissionLocationPath(rawLoc, cwd);
    const canonicalTarget = joined ? canonicalPathForContainment(joined) : null;
    if (!canonicalTarget || !canonicalRoots.some((root) => isWithinCanonicalRoot(canonicalTarget, root))) {
      return false;
    }
  }
  return true;
}

export function hasNonEditMutationOp(args) {
  if (!isPlainObject(args)) return false;
  for (const list of [args.operations, args.files, args.edits, args.changes]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const op = String(item.op || '').trim().toLowerCase();
      if (op && op !== 'replace' && op !== 'create') {
        return true;
      }
    }
  }
  return false;
}

const SHELL_UNSAFE_GRANT_CHARS_RE = /[\r\n;&|<>`$()*?[\]~\\]/;

const NEVER_CACHE_SHELL_BINARIES = new Set([
  'rm', 'rmdir', 'unlink', 'mv', 'cp', 'dd', 'mkfs',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'fish',
  'sudo', 'su', 'doas', 'env', 'xargs', 'find',
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'ssh', 'scp', 'sftp', 'rsync',
  'chmod', 'chown', 'chgrp', 'kill', 'pkill', 'killall', 'launchctl', 'osascript', 'open', 'defaults', 'security',
  'eval', 'exec', 'nohup', 'crontab', 'at',
  'python', 'python2', 'python3', 'perl', 'ruby', 'php', 'lua', 'awk', 'sed',
]);

const RUNTIME_TEST_ONLY_BINARIES = new Set(['node', 'deno', 'bun']);
const ALLOWED_RUNTIME_SUBCOMMANDS = new Set(['--test', 'test', 'check', '--check']);

const SUBCOMMAND_SCOPED_CLIS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'uv', 'pip', 'pip3', 'poetry',
]);

const NEVER_CACHE_SUBCOMMANDS = new Set([
  'push', 'publish', 'exec', 'dlx', 'create', 'init',
  'install', 'add', 'remove', 'uninstall', 'link', 'unlink',
  'login', 'logout', 'token', 'config', 'remote',
  'clean', 'reset', 'checkout', 'restore', 'rebase', 'merge', 'cherry-pick', 'am', 'apply', 'filter-branch',
  'submodule', 'worktree', 'tag', 'branch', 'stash', 'commit', 'rm', 'mv', 'run-script',
]);

const SAFE_STANDALONE_DEV_BINARIES = new Set([
  'pytest', 'vitest', 'jest', 'mocha', 'tsc', 'eslint', 'biome', 'ruff', 'mypy', 'pyright', 'flake8',
  'ls', 'pwd', 'which', 'whoami', 'uname', 'date', 'wc', 'stat',
]);

function tokenizeSimpleShellCommand(command) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) return null; // unbalanced quote -> fail closed
  if (cur) tokens.push(cur);
  return tokens;
}

export function extractSafeShellSessionGrant(args, { cwd = null, roots = [] } = {}) {
  const command = typeof args?.command === 'string' ? args.command.trim() : '';
  if (!command || SHELL_UNSAFE_GRANT_CHARS_RE.test(command)) return null;
  if (typeof args?.cwd === 'string' && args.cwd.trim()) {
    if (!areLocationsWithinRoots([{ path: args.cwd }], { cwd, roots })) {
      return null;
    }
  }
  const tokens = tokenizeSimpleShellCommand(command);
  if (!tokens || tokens.length === 0) return null;
  // Leading VAR=val assignments can hijack LD_PRELOAD / PATH / GIT_SSH_COMMAND -> never cache.
  if (tokens[0].includes('=')) return null;

  const prog = basename(tokens[0]).toLowerCase();
  if (!/^[a-z0-9._+-]+$/.test(prog) || NEVER_CACHE_SHELL_BINARIES.has(prog)) {
    return null;
  }

  if (RUNTIME_TEST_ONLY_BINARIES.has(prog)) {
    const sub = (tokens[1] || '').toLowerCase();
    return ALLOWED_RUNTIME_SUBCOMMANDS.has(sub) ? `cmd:${prog}:${sub}` : null;
  }

  if (SUBCOMMAND_SCOPED_CLIS.has(prog)) {
    const sub = (tokens[1] || '').toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(sub) || NEVER_CACHE_SUBCOMMANDS.has(sub)) {
      return null;
    }
    if (sub === 'run') {
      const scriptName = (tokens[2] || '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9:_-]*$/.test(scriptName)) return null;
      return `cmd:${prog}:run:${scriptName}`;
    }
    return `cmd:${prog}:${sub}`;
  }

  if (SAFE_STANDALONE_DEV_BINARIES.has(prog)) {
    return `cmd:${prog}`;
  }

  return null;
}

export function computeSessionPermissionGrantKey(evt, { cwd = null, roots = [], strict = true } = {}) {
  if (!isPlainObject(evt)) return null;
  const isNativeCard = evt.name === 'gemini_native_confirmation' || evt.source === 'native_card';
  if (isNativeCard) return null;
  if (evt._meta?.openWorldHint === true || evt.openWorldHint === true) return null;

  const source = String(evt.source || 'tool').trim() || 'tool';
  const name = String(evt.name || '').trim();
  if (!name) return null;

  if (!strict) {
    return `${source}:${name}`;
  }

  if (evt.kind === 'delete') return null;

  if (name === 'run_shell' || name === 'stop_job' || evt.kind === 'execute') {
    if (name === 'stop_job') return null;
    const shellGrant = extractSafeShellSessionGrant(evt.args, { cwd, roots });
    return shellGrant ? `${source}:${name}:${shellGrant}` : null;
  }

  if (name === 'edit_project_files' || evt.kind === 'edit' || evt.kind === 'move') {
    if (evt.kind !== 'edit' || hasNonEditMutationOp(evt.args)) return null;
    if (!areLocationsWithinRoots(evt.locations, { cwd, roots })) return null;
    return `${source}:${name}:workspace_edit`;
  }

  return `${source}:${name}`;
}

export function describeToolCall({
  name,
  args,
  cwd = null,
  mcpServer = null,
  mcpTool = null,
  readOnly = false,
  openWorldHint = false,
} = {}) {
  const toolName = String(name || '').trim();
  const safeArgs = isPlainObject(args) ? args : {};

  if (mcpServer && mcpTool) {
    return {
      kind: readOnly ? 'read' : 'other',
      title: `${mcpTool} (${mcpServer} MCP Server)`,
      locations: undefined,
      _meta: {
        serverId: mcpServer,
        toolName: mcpTool,
        ...(openWorldHint === true ? { openWorldHint: true } : {}),
      },
    };
  }

  const locations = [];
  const seenPaths = new Set();
  const pushLoc = (raw) => {
    const resolved = resolvePermissionLocationPath(raw, cwd);
    if (!resolved || seenPaths.has(resolved)) return;
    seenPaths.add(resolved);
    locations.push({ path: resolved });
  };

  if (toolName === 'read_files') {
    const items = Array.isArray(safeArgs.items) ? safeArgs.items : [];
    let firstRaw = '';
    for (const item of items) {
      const raw = isPlainObject(item) ? (item.path ?? item.file_path) : item;
      if (!firstRaw && typeof raw === 'string' && raw.trim()) firstRaw = raw.trim();
      pushLoc(raw);
    }
    return {
      kind: 'read',
      title: items.length === 1 && firstRaw ? `Read \`${firstRaw}\`` : 'WebCodex MCP: read_files',
      locations: locations.length > 0 ? locations : undefined,
      _meta: undefined,
    };
  }

  if (toolName === 'search_project_texts') {
    pushLoc(safeArgs.path);
    return {
      kind: 'search',
      title: 'WebCodex MCP: search_project_texts',
      locations: locations.length > 0 ? locations : undefined,
      _meta: undefined,
    };
  }

  if (toolName === 'edit_project_files') {
    pushLoc(safeArgs.path ?? safeArgs.file_path ?? safeArgs.target_path);
    const ops = [];
    for (const list of [safeArgs.operations, safeArgs.files, safeArgs.edits, safeArgs.changes]) {
      if (!Array.isArray(list)) continue;
      for (const op of list) {
        if (!isPlainObject(op)) continue;
        ops.push(op);
        pushLoc(op.path ?? op.file_path ?? op.target_path);
        pushLoc(op.to_path ?? op.toPath);
      }
    }
    let kind = 'edit';
    if (ops.length > 0 && ops.every((op) => op.op === 'delete')) kind = 'delete';
    else if (ops.length > 0 && ops.every((op) => op.op === 'move')) kind = 'move';
    return {
      kind,
      title: `WebCodex MCP: edit_project_files`,
      locations: locations.length > 0 ? locations : undefined,
      _meta: undefined,
    };
  }

  if (toolName === 'run_shell' || toolName === 'stop_job') {
    const cmd = typeof safeArgs.command === 'string' ? safeArgs.command.trim() : '';
    return {
      kind: 'execute',
      title: toolName === 'run_shell' && cmd ? `Run \`${cmd.slice(0, 120)}\`` : `WebCodex MCP: ${toolName}`,
      locations: undefined,
      _meta: undefined,
    };
  }

  if (toolName === 'ask_user') {
    return {
      kind: 'think',
      title: 'Ask user',
      locations: undefined,
      _meta: undefined,
    };
  }

  if (toolName === 'update_plan') {
    return {
      kind: 'think',
      title: 'Update plan',
      locations: undefined,
      _meta: undefined,
    };
  }

  return {
    kind: readOnly ? 'read' : 'other',
    title: `WebCodex MCP: ${toolName || 'tool'}`,
    locations: undefined,
    _meta: undefined,
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonicalToolSignature(toolName, args) {
  return `${String(toolName || '').trim()}:${stableStringify(isPlainObject(args) ? args : {})}`;
}

export const DEFAULT_PROACTIVE_ROLLOVER_STEPS = 10;
export const DEFAULT_PROACTIVE_ROLLOVER_CHARS = 90_000;
export const DEFAULT_MAX_CONTEXT_ROLLOVERS = 3;
export const DEFAULT_ROLLOVER_MAX_ORIGINAL_PROMPT_CHARS = 64_000;

export function proactiveRolloverSteps(env = process.env) {
  return parsePositiveIntEnv(env.GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_STEPS, DEFAULT_PROACTIVE_ROLLOVER_STEPS, { min: 0, max: 100 });
}

export function proactiveRolloverChars(env = process.env) {
  return parsePositiveIntEnv(env.GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_CHARS, DEFAULT_PROACTIVE_ROLLOVER_CHARS, { min: 0, max: 1_000_000 });
}

export function maxContextRollovers(env = process.env) {
  return parsePositiveIntEnv(env.GEMINI_WEB_ACP_MAX_CONTEXT_ROLLOVERS, DEFAULT_MAX_CONTEXT_ROLLOVERS, { min: 0, max: 20 });
}

function extractReadTargetKeys(toolName, args) {
  const t = String(toolName || '').trim();
  if (t === 'read_files' && Array.isArray(args?.items) && args.items.length > 0) {
    return args.items.map((item) => {
      if (isPlainObject(item)) {
        const p = String(item.path ?? item.file_path ?? '').replace(/\\/g, '/').trim().toLowerCase();
        const s = item.start_line ?? item.startLine ?? '';
        const e = item.end_line ?? item.endLine ?? '';
        return `read_files:${p}:${s}-${e}`;
      }
      return `read_files:${String(item).replace(/\\/g, '/').trim().toLowerCase()}:-`;
    });
  }
  if (t === 'search_project_texts' && isPlainObject(args)) {
    const q = String(args.query ?? args.pattern ?? '').trim().toLowerCase();
    const scope = String(args.path ?? args.glob ?? args.include ?? '').replace(/\\/g, '/').trim().toLowerCase();
    return [`search_project_texts:${q}:${scope}`];
  }
  return [canonicalToolSignature(t, args)];
}

function isNoMatchReadOutput(rawOutput) {
  if (typeof rawOutput !== 'string') return false;
  const trimmed = rawOutput.trim();
  if (!trimmed || trimmed === '(empty tool output)' || trimmed === '[]' || trimmed === '{}') return true;
  if (trimmed.length < 240 && /(?:^|\b)(?:no\s+matches?\s+found|0\s+matches\b|matched\s+0\s+files|未找到匹配|无匹配文件)(?:\b|$)/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function createLoopGuardState() {
  return {
    lastFailedSig: '',
    consecutiveFailureCount: 0,
    callCounts: new Map(),
    seenReadTargets: new Set(),
    stalledReadBatches: 0,
  };
}

export function evaluateLoopGuard(state, outcomes, { isReadOnlyTool = isReadOnlyWebCodexTool } = {}) {
  if (!state || !Array.isArray(outcomes) || outcomes.length === 0) {
    return { triggered: false, code: null, directive: '' };
  }

  if (!(state.seenReadTargets instanceof Set)) state.seenReadTargets = new Set();
  if (typeof state.stalledReadBatches !== 'number') state.stalledReadBatches = 0;

  let triggeredCode = null;
  let triggeredTool = '';
  let triggeredCount = 0;

  for (const item of outcomes) {
    const sig = canonicalToolSignature(item.name, item.arguments);
    const nextTotal = (state.callCounts.get(sig) || 0) + 1;
    state.callCounts.set(sig, nextTotal);

    if (item.isError) {
      if (state.lastFailedSig === sig) {
        state.consecutiveFailureCount += 1;
      } else {
        state.lastFailedSig = sig;
        state.consecutiveFailureCount = 1;
      }
      if (!triggeredCode && state.consecutiveFailureCount >= 2) {
        triggeredCode = 'CONSECUTIVE_IDENTICAL_FAILURE';
        triggeredTool = item.name;
        triggeredCount = state.consecutiveFailureCount;
      }
    } else {
      state.lastFailedSig = '';
      state.consecutiveFailureCount = 0;
    }

    if (!triggeredCode && nextTotal >= 3) {
      triggeredCode = 'REPEATED_IDENTICAL_CALL';
      triggeredTool = item.name;
      triggeredCount = nextTotal;
    }
  }

  const isPureReadBatch = outcomes.every((item) => isReadOnlyTool(item?.name));
  if (isPureReadBatch) {
    let yieldedNewClue = false;
    for (const item of outcomes) {
      if (!item || item.isError || isNoMatchReadOutput(item.output)) continue;
      for (const key of extractReadTargetKeys(item.name, item.arguments)) {
        if (!state.seenReadTargets.has(key)) {
          state.seenReadTargets.add(key);
          yieldedNewClue = true;
        }
      }
    }
    if (yieldedNewClue) {
      state.stalledReadBatches = 0;
    } else {
      state.stalledReadBatches += 1;
    }
  } else {
    state.stalledReadBatches = 0;
  }

  if (!triggeredCode && state.stalledReadBatches >= 3) {
    triggeredCode = 'STALLED_READ_LOOP';
    state.stalledReadBatches = 0;
  }

  if (!triggeredCode) {
    return { triggered: false, code: null, directive: '' };
  }

  let directive;
  if (triggeredCode === 'CONSECUTIVE_IDENTICAL_FAILURE') {
    directive = `[Harness Loop Guard: ${triggeredCode}] Tool "${triggeredTool}" failed ${triggeredCount} times in a row with identical arguments. Do NOT retry the exact same failing call; inspect the error, adjust arguments/paths, or explain the blocker to the user.`;
  } else if (triggeredCode === 'REPEATED_IDENTICAL_CALL') {
    directive = `[Harness Loop Guard: ${triggeredCode}] Tool "${triggeredTool}" was called ${triggeredCount} times with identical arguments in this turn. Reuse the output already above instead of repeating the same call, and proceed to the next step or final answer.`;
  } else {
    directive = `[Harness Loop Guard: ${triggeredCode}] 3 consecutive read-only tool batches yielded no new files or search matches. Stop repeating narrow queries; broaden your search scope or synthesize an answer directly from the evidence already gathered.`;
  }

  return {
    triggered: true,
    code: triggeredCode,
    directive,
  };
}

function truncateOnLineBoundary(rawText, budgetChars) {
  const text = String(rawText || '');
  if (text.length <= budgetChars) return text;
  const note = '\n...(tool output truncated to fit batch budget; narrow line range or query if more is needed)';
  const sliceLimit = Math.max(240, budgetChars - note.length);
  const sliced = text.slice(0, sliceLimit);
  const lastNl = sliced.lastIndexOf('\n');
  const clean = lastNl > sliceLimit * 0.6 ? sliced.slice(0, lastNl) : sliced;
  return `${clean}${note}`;
}

// Two-phase elastic fair-share batch budget allocator:
// Short tool outputs keep 100% of their content and donate unused budget to larger outputs in the batch.
export function assembleToolBatchOutput(entries, {
  totalBudgetChars = 24_000,
  perToolMaxChars = 12_000,
} = {}) {
  const valid = (Array.isArray(entries) ? entries : []).filter(Boolean);
  if (valid.length === 0) return '';

  const headerOf = (e) => `[Tool #${e.idx + 1}: ${e.name} | status=${e.isError ? 'error' : 'ok'}]\n`;
  const overhead = valid.reduce((sum, e) => sum + headerOf(e).length + 2, 0);
  const usableTotal = Math.max(2_400, totalBudgetChars - overhead);

  const budgets = new Map();
  let remainingBudget = usableTotal;
  let remaining = valid.map((entry) => ({
    entry,
    desired: Math.min(String(entry.output || '').length, perToolMaxChars),
  }));

  while (remaining.length > 0) {
    const fairShare = Math.max(500, Math.floor(remainingBudget / remaining.length));
    const fits = [];
    const over = [];
    for (const item of remaining) {
      if (item.desired <= fairShare) fits.push(item);
      else over.push(item);
    }
    if (fits.length === 0) {
      for (const item of over) {
        budgets.set(item.entry.idx, Math.min(perToolMaxChars, fairShare));
      }
      break;
    }
    for (const item of fits) {
      budgets.set(item.entry.idx, item.desired);
      remainingBudget = Math.max(0, remainingBudget - item.desired);
    }
    remaining = over;
  }

  return valid
    .map((entry) => {
      const cap = budgets.get(entry.idx) ?? Math.min(perToolMaxChars, usableTotal);
      const body = truncateOnLineBoundary(entry.output, cap);
      return `${headerOf(entry)}${body}`;
    })
    .join('\n\n');
}

async function runWithConcurrency(items, limit, worker) {
  const cap = Math.max(1, Math.min(limit, items.length || 1));
  let cursor = 0;
  const runners = Array.from({ length: cap }, async () => {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

// Executes contiguous read-only calls concurrently while treating mutating tools
// as ordered sequential barriers, and hard-blocks mutating calls when `mode === 'plan'`.
export async function executeLoopbackToolBatch(calls, {
  mode = 'task',
  concurrency = 4,
  totalBudgetChars = 24_000,
  perToolMaxChars = 12_000,
  isReadOnlyTool = isReadOnlyWebCodexTool,
  signal,
  createCallId,
  onToolStart,
  onToolEnd,
  executeCall,
} = {}) {
  const list = Array.isArray(calls) ? calls : [];
  const ordered = new Array(list.length);

  const runSingle = async (call, idx) => {
    const callId = createCallId ? createCallId(idx) : `wc_${idx}`;
    onToolStart?.({ callId, name: call.name, arguments: call.arguments, project: call.project, idx });

    let isError = false;
    let output = '';
    let images = [];
    let blockedByPlanMode = false;

    if (mode === 'plan' && !isReadOnlyTool(call.name)) {
      isError = true;
      blockedByPlanMode = true;
      output = `[Plan Mode Read-Only Gate] Tool "${call.name}" is blocked in plan mode. Use read-only inspection tools (${[...READ_ONLY_WEBCODEX_TOOLS].join(', ')}) to analyze the repository and present your plan without mutating files or running shell commands.`;
    } else {
      try {
        const res = await executeCall(call.name, call.arguments, { signal, idx, callId, project: call.project });
        isError = Boolean(res?.isError);
        output = String(res?.output ?? '');
        if (Array.isArray(res?.images) && res.images.length > 0) {
          images = res.images;
        }
      } catch (err) {
        isError = true;
        output = `Tool execution failed: ${err?.message || String(err)}`;
      }
    }

    onToolEnd?.({
      callId,
      name: call.name,
      arguments: call.arguments,
      project: call.project,
      isError,
      blockedByPlanMode,
      summary: output.slice(0, 600),
      imagesCount: images.length,
      idx,
    });

    ordered[idx] = {
      idx,
      name: call.name,
      arguments: call.arguments,
      project: call.project,
      isError,
      blockedByPlanMode,
      output,
      images,
    };
  };

  let cursor = 0;
  while (cursor < list.length) {
    if (signal?.aborted) break;
    if (isReadOnlyTool(list[cursor].name)) {
      const readGroup = [];
      while (cursor < list.length && isReadOnlyTool(list[cursor].name)) {
        readGroup.push({ call: list[cursor], idx: cursor });
        cursor += 1;
      }
      if (readGroup.length === 1) {
        await runSingle(readGroup[0].call, readGroup[0].idx);
      } else {
        await runWithConcurrency(readGroup, concurrency, ({ call, idx }) => runSingle(call, idx));
      }
    } else {
      await runSingle(list[cursor], cursor);
      cursor += 1;
    }
  }

  const completedEntries = ordered.filter(Boolean);
  const collectedImages = [];
  for (const entry of completedEntries) {
    if (Array.isArray(entry.images)) {
      for (const img of entry.images) {
        if (collectedImages.length >= 4) break;
        collectedImages.push(img);
      }
    }
  }
  return {
    entries: completedEntries,
    images: collectedImages,
    formattedBatch: assembleToolBatchOutput(completedEntries, { totalBudgetChars, perToolMaxChars }),
  };
}

/* --------------------- Web Reply Classification & Recovery Helpers */

const CANNED_REFUSAL_RE =
  /^(?:[•·\-\s]*)(?:(?:Sorry|Apologies|很?抱歉|对不起|不好意思)[,，、!\s]+)?(?:请?恕我爱莫能助|我(?:只会|只能|仅能)(?:生成|处理|回复)文本|我(?:只是|仅是)(?:一个|一名)?(?:基于文本的\s*|文本\s*|大型?\s*)?(?:AI|人工智能|语言模型)|(?:我)?(?:目前|暂时)?(?:无法|不能|没(?:有)?办法)(?:提供|协助|帮助|处理|回答)|I\s+(?:can'?t|cannot|am\s+unable\s+to|am\s+not\s+able\s+to)\s+(?:help|assist)|I'?m\s+(?:just|only)\s+an?\s+(?:text-based\s+)?(?:AI|language\s+model)|(?:I'?m|As)\s+an?\s+(?:text-based\s+)?(?:AI|language\s+model)\b[\s\S]{0,100}?(?:can'?t|cannot|unable|not\s+able|assist|help)|I'?m\s+still\s+learning\s+how\s+to\s+answer\s+this\s+question)[\s\S]{0,140}$/i;

const TRANSIENT_ERROR_REPLY_RE =
  /^(?:[•·\-\s]*)(?:I\s+encountered\s+an\s+error(?:\s+doing\s+what\s+you\s+asked)?[\s.,!?:;]*(?:Could\s+you\s+try\s+again\??|Please\s+try\s+again\.?)?|Something\s+went\s+wrong[\s.,!?:;]*(?:Please\s+try\s+again\.?|Could\s+you\s+try\s+again\??)?|There\s+was\s+an\s+error\s+generating\s+a\s+response[\s\S]{0,120}|An\s+error\s+occurred[\s.,!?:;]*(?:Please\s+try\s+again\.?)?|Unable\s+to\s+(?:process|complete)\s+your\s+request[\s\S]{0,120}|(?:抱歉[，,]?\s*)?(?:出了点问题|出错了|生成回复时出错|无法处理(?:您|你)的请求|系统繁忙)[。，,.！!\s]*(?:请(?:稍后)?(?:再试|重试)[。！!]?)?)$/i;

export function isCannedRefusalReply(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > 240) return false;
  if (trimmed.includes('```') || trimmed.includes('gwa_mcp_call')) return false;
  if (trimmed.split(/\r?\n/).filter(Boolean).length > 3) return false;
  return CANNED_REFUSAL_RE.test(trimmed);
}

export function isTransientErrorReply(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (trimmed.includes('```') || trimmed.includes('gwa_mcp_call')) return false;
  return TRANSIENT_ERROR_REPLY_RE.test(trimmed);
}

export function isCompleteLongAnswerForRescue(text) {
  const trimmed = String(text || '').trim();
  if (trimmed.length < 400) return false;
  if (isCannedRefusalReply(trimmed) || isTransientErrorReply(trimmed)) return false;
  const fenceCount = (trimmed.match(/```/g) || []).length;
  return fenceCount % 2 === 0;
}

export function extractTouchedFilesFromBatch(entries) {
  const paths = [];
  const seen = new Set();
  const addPath = (raw) => {
    const norm = String(raw || '').replace(/\\/g, '/').trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    paths.push(norm);
  };
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || item.isError || item.blockedByPlanMode) continue;
    if (item.name === 'edit_project_files' && isPlainObject(item.arguments)) {
      const args = item.arguments;
      addPath(args.path ?? args.file_path ?? args.target_path);
      for (const list of [args.operations, args.files, args.edits, args.changes]) {
        if (!Array.isArray(list)) continue;
        for (const op of list) {
          if (isPlainObject(op)) addPath(op.path ?? op.file_path ?? op.target_path);
        }
      }
    }
  }
  return paths;
}

export function shouldProactiveRollover({
  tabSteps = 0,
  tabApproxChars = 0,
  stepThreshold = DEFAULT_PROACTIVE_ROLLOVER_STEPS,
  charThreshold = DEFAULT_PROACTIVE_ROLLOVER_CHARS,
} = {}) {
  if (Number.isFinite(stepThreshold) && stepThreshold > 0 && tabSteps >= stepThreshold) {
    return { needed: true, reason: `tabSteps=${tabSteps} >= ${stepThreshold}` };
  }
  if (Number.isFinite(charThreshold) && charThreshold > 0 && tabApproxChars >= charThreshold) {
    return { needed: true, reason: `tabApproxChars=${tabApproxChars} >= ${charThreshold}` };
  }
  return { needed: false, reason: '' };
}

const HOST_STATIC_WRAPPER_RE =
  /<(t3_code_instructions|pull_request_linking|workspace_folders)>[\s\S]*?<\/\1>/gi;
const HOST_RUNTIME_INFO_RE = /<runtime_info>([\s\S]*?)<\/runtime_info>/gi;
const HOST_USER_REQUEST_RE = /<user_request>([\s\S]*?)<\/user_request>/i;

// Unwraps host-injected system XML wrappers (such as T3 Code's ~8.1KB <t3_code_instructions> +
// <pull_request_linking> + <workspace_folders>) so compaction, rollover, and follow-up turns isolate
// the user's real request and essential runtime rules without 8KB of repeated boilerplate.
export function unwrapHostPromptEnvelope(rawPrompt) {
  const raw = String(rawPrompt || '');
  const userMatch = raw.match(HOST_USER_REQUEST_RE);
  const hasStaticWrapper = /<(?:t3_code_instructions|pull_request_linking|workspace_folders)>/i.test(raw);
  if (!userMatch && !hasStaticWrapper) {
    return {
      hasHostEnvelope: false,
      userRequest: raw.trim(),
      runtimeHint: '',
    };
  }

  const runtimeSnippets = [];
  for (const m of raw.matchAll(HOST_RUNTIME_INFO_RE)) {
    const cleaned = String(m[1] || '').replace(/\s+/g, ' ').trim();
    if (cleaned) runtimeSnippets.push(cleaned);
  }

  const extraOutside = raw
    .replace(HOST_STATIC_WRAPPER_RE, '')
    .replace(HOST_RUNTIME_INFO_RE, '')
    .replace(HOST_USER_REQUEST_RE, '')
    .trim();

  const primaryUser = userMatch ? String(userMatch[1] || '').trim() : '';
  const combinedUser = [primaryUser, extraOutside].filter(Boolean).join('\n\n').trim();
  return {
    hasHostEnvelope: true,
    userRequest: combinedUser || raw.trim(),
    runtimeHint: runtimeSnippets.join(' ').slice(0, 420),
  };
}

const HOST_WORKSPACE_FOLDERS_RE = /<workspace_folders>([\s\S]*?)<\/workspace_folders>/gi;

// On Turn 1 of a fresh Gemini Web conversation tab, strips ~7.5KB of static IDE system boilerplate
// (<t3_code_instructions>, <pull_request_linking>) while preserving <user_request>, compact
// <workspace_folders> roots, and <runtime_info>. Workspace layout & rule indices arrive lazily on
// the first local tool call via Auto-Bootstrap instead of bloating non-tool turns.
export function slimInitialHostEnvelope(rawPrompt) {
  const unwrapped = unwrapHostPromptEnvelope(rawPrompt);
  if (!unwrapped.hasHostEnvelope) return String(rawPrompt || '');
  const raw = String(rawPrompt || '');
  const folderLines = [];
  for (const m of raw.matchAll(HOST_WORKSPACE_FOLDERS_RE)) {
    for (const line of String(m[1] || '').split(/\r?\n/)) {
      const cleaned = line.trim();
      if (cleaned) folderLines.push(cleaned);
    }
  }
  const parts = [`<user_request>\n${unwrapped.userRequest}\n</user_request>`];
  if (folderLines.length > 0) {
    parts.push(`<workspace_folders>\n${folderLines.slice(0, 12).join('\n').slice(0, 600)}\n</workspace_folders>`);
  }
  if (unwrapped.runtimeHint) {
    parts.push(`<runtime_info>${unwrapped.runtimeHint}</runtime_info>`);
  }
  return parts.join('\n\n');
}

// On Turn 2+ inside an already-initialized Gemini Web conversation tab, collapses repeated static
// host system blocks (<t3_code_instructions>, <pull_request_linking>, <workspace_folders>) that were
// already delivered on Turn 1 of the same tab, cutting 8KB+ of redundant paste/prefill latency.
export function deduplicateFollowUpHostEnvelope(rawPrompt) {
  const unwrapped = unwrapHostPromptEnvelope(rawPrompt);
  if (!unwrapped.hasHostEnvelope) return String(rawPrompt || '');
  const parts = [
    '[Host instructions & workspace folders active from earlier in this conversation tab]',
    `<user_request>\n${unwrapped.userRequest}\n</user_request>`,
  ];
  if (unwrapped.runtimeHint) {
    parts.push(`<runtime_info>${unwrapped.runtimeHint}</runtime_info>`);
  }
  return parts.join('\n\n');
}

function sliceCleanLinesHead(text, budgetChars) {
  if (text.length <= budgetChars) return text;
  const cut = text.slice(0, budgetChars);
  const nl = cut.lastIndexOf('\n');
  return (nl > budgetChars * 0.6 ? cut.slice(0, nl) : cut).trim();
}

function sliceCleanLinesTail(text, budgetChars) {
  if (text.length <= budgetChars) return text;
  const start = text.length - budgetChars;
  const cut = text.slice(start);
  const nl = cut.indexOf('\n');
  return (nl !== -1 && nl < budgetChars * 0.4 ? cut.slice(nl + 1) : cut).trim();
}

const SALIENT_PROMPT_LINE_RE =
  /^(?:#{1,6}\s+\S|[-*•]\s+\S|\d+[.)、]\s+\S)|(?:\?|？|必须|禁止|不要|切勿|注意|要求|确保|务必|对比|分析|检查|修复|\b(?:must|never|do\s+not|don't|important|constraint|requirement|ensure|verify|fix|avoid)\b)/i;

// Scans 100% of an arbitrarily large user prompt (never blind-slicing `.slice(0, 1800)`) and distills
// oversized inputs + in-flight tool progress into the unified 5-section opencode compaction structure
// (`## Objective`, `## Important Details`, `## Work State`, `## Next Move`, `## Relevant Files`).
export function buildFiveSectionRolloverState({
  originalPrompt = '',
  compactionSummary = '',
  touchedFiles = [],
  executedTools = [],
  accumulatedReply = '',
  directPromptMaxChars = 2_400,
} = {}) {
  const { userRequest, runtimeHint } = unwrapHostPromptEnvelope(originalPrompt);
  const cleanReq = String(userRequest || '').trim();

  const objectiveLines = [];
  const detailLines = [];

  if (!cleanReq) {
    objectiveLines.push('- Continue and complete the active coding session task.');
  } else if (cleanReq.length <= directPromptMaxChars) {
    objectiveLines.push(cleanReq);
  } else {
    const headBudget = 950;
    const tailBudget = 1_150;
    const head = sliceCleanLinesHead(cleanReq, headBudget);
    const tail = sliceCleanLinesTail(cleanReq, tailBudget);
    objectiveLines.push(
      '[Opening Request Framing]',
      head,
      '',
      '[Closing Questions & Deliverable Requirements]',
      tail,
    );

    const middleRaw = cleanReq.slice(head.length, Math.max(head.length, cleanReq.length - tail.length));
    const seenSalient = new Set();
    let salientChars = 0;
    for (const rawLine of middleRaw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length < 4 || line.length > 260) continue;
      if (!SALIENT_PROMPT_LINE_RE.test(line)) continue;
      if (seenSalient.has(line)) continue;
      seenSalient.add(line);
      const bullet = line.startsWith('-') || line.startsWith('*') ? line : `- ${line}`;
      if (salientChars + bullet.length > 1_800) break;
      detailLines.push(bullet);
      salientChars += bullet.length;
    }
  }

  if (runtimeHint) {
    detailLines.push(`- Host runtime rule: ${runtimeHint}`);
  }
  if (typeof compactionSummary === 'string' && compactionSummary.trim()) {
    detailLines.push(`[Prior Session Compaction Summary]\n${sliceCleanLinesHead(compactionSummary.trim(), 4_800)}`);
  }
  if (detailLines.length === 0) {
    detailLines.push('- Preserve all user constraints, exact file paths, and output language.');
  }

  const completedLines = [];
  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    completedLines.push(`- Touched files (${touchedFiles.length}): ${touchedFiles.slice(-24).map((f) => `\`${f}\``).join(', ')}`);
  }
  if (Array.isArray(executedTools) && executedTools.length > 0) {
    for (const t of executedTools.slice(-16)) {
      const sum = String(t.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      completedLines.push(`- \`${t.name}\` (${t.isError ? 'error' : 'ok'}): ${sum || '(done)'}`);
    }
  }
  if (completedLines.length === 0) completedLines.push('- (none yet)');

  const cleanAccum = String(accumulatedReply || '').trim();
  const activeLines = cleanAccum
    ? [`[Findings distilled before tab rotation]\n${sliceCleanLinesTail(cleanAccum, 2_400)}`]
    : ['- In-progress inspection / synthesis across rolled-over tab.'];

  const extractedFiles = extractRelevantFilesFromText([
    ...(Array.isArray(touchedFiles) ? touchedFiles : []),
    cleanReq,
    cleanAccum,
  ]);
  const allFiles = [...new Set([...(Array.isArray(touchedFiles) ? touchedFiles : []), ...extractedFiles])].slice(0, 24);

  return [
    '## Objective',
    ...objectiveLines,
    '',
    '## Important Details',
    ...detailLines,
    '',
    '## Work State',
    '### Completed',
    ...completedLines,
    '',
    '### Active',
    ...activeLines,
    '',
    '### Blocked',
    '- (none)',
    '',
    '## Next Move',
    '1. Use `[Latest Local WebCodex Tool Results]` below (if present) and complete every requirement in `## Objective` and `## Important Details` without repeating already-succeeded tool calls.',
    '',
    '## Relevant Files',
    ...(allFiles.length > 0 ? allFiles.map((f) => `- \`${f}\``) : ['- (none)']),
  ].join('\n');
}

export function buildContextRolloverPrompt({
  systemHeader = '',
  reason = 'ERR_CONTEXT_LIMIT',
  compactionSummary = '',
  originalPrompt = '',
  touchedFiles = [],
  executedTools = [],
  accumulatedReply = '',
  pendingToolBatch = '',
  loopDirective = '',
  toolNonce = '',
}) {
  const parts = [];
  if (systemHeader) parts.push(systemHeader);
  parts.push(
    '[Context Window Rollover Handoff — 5-Section Compacted State]',
    `The previous Gemini Web conversation tab rotated cleanly (${reason}) to keep latency low and attention sharp. Continue seamlessly from the 5-section compacted state below:`,
    buildFiveSectionRolloverState({
      originalPrompt,
      compactionSummary,
      touchedFiles,
      executedTools,
      accumulatedReply,
    }),
  );
  if (pendingToolBatch && pendingToolBatch.trim()) {
    parts.push('[Latest Local WebCodex Tool Results]', pendingToolBatch.trim());
  }
  if (loopDirective && loopDirective.trim()) {
    parts.push(loopDirective.trim());
  }
  if (toolNonce && String(toolNonce).trim()) {
    parts.push(
      `[Active tool-call nonce for this reply: ${String(toolNonce).trim()} — echo this exact nonce in "gwa_mcp_call.nonce" if calling local tools, or provide your final answer directly.]`,
    );
  } else {
    parts.push('Proceed directly with the remaining inspection/edits or provide the final answer.');
  }
  return parts.join('\n\n');
}

/* --- Standard Session Compaction (anomalyco/opencode + google-gemini/gemini-cli) */

const COMPACTION_TURN_MAX_CHARS = 2_000;
export const DEFAULT_COMPACTION_PRESERVE_RATIO = 0.3;

function truncateCompactionField(value, maxChars = COMPACTION_TURN_MAX_CHARS) {
  const text = String(value || '').trim();
  if (text.length <= maxChars) return text;
  const head = sliceCleanLinesHead(text, Math.floor(maxChars * 0.5));
  const tail = sliceCleanLinesTail(text, Math.floor(maxChars * 0.45));
  return `${head}\n...[middle compacted]...\n${tail}`;
}

function extractCleanUserPromptForSummary(rawPrompt) {
  return unwrapHostPromptEnvelope(rawPrompt).userRequest;
}

function extractRelevantFilesFromText(texts = []) {
  const found = [];
  const seen = new Set();
  const pathRe = /(?:`|\b)((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8})(?:`|\b)/g;
  for (const raw of texts) {
    const str = String(raw || '');
    pathRe.lastIndex = 0;
    let match;
    while ((match = pathRe.exec(str)) !== null) {
      const candidate = match[1];
      if (candidate.startsWith('http/') || candidate.startsWith('https/')) continue;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        found.push(candidate);
        if (found.length >= 24) return found;
      }
    }
  }
  return found;
}

// Splits completed session turns on whole-turn boundaries preserving the newest ~30%
// (`google-gemini/gemini-cli` COMPRESSION_PRESERVE_THRESHOLD = 0.3) without cutting mid-turn.
export function splitTasksForCompaction(tasks = [], {
  preserveRatio = DEFAULT_COMPACTION_PRESERVE_RATIO,
  maxPreserveChars = 12_000,
} = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t.prompt === 'string') : [];
  if (list.length <= 1) {
    return { head: list, recent: [] };
  }
  const sizes = list.map((t) => extractCleanUserPromptForSummary(t.prompt).length + String(t.reply || '').length);
  const totalChars = sizes.reduce((a, b) => a + b, 0);
  const targetKeepBudget = Math.min(maxPreserveChars, Math.max(800, Math.floor(totalChars * preserveRatio)));

  let keptChars = 0;
  let splitIndex = list.length;
  for (let i = list.length - 1; i >= 1; i -= 1) {
    if (keptChars > 0 && keptChars + sizes[i] > targetKeepBudget) break;
    keptChars += sizes[i];
    splitIndex = i;
    if (keptChars >= targetKeepBudget) break;
  }
  return {
    head: list.slice(0, splitIndex),
    recent: list.slice(splitIndex),
  };
}

// Anchored 5-section Markdown prompt adapted from anomalyco/opencode (MIT) `packages/core/src/session/compaction.ts`.
export function buildSessionCompactionPrompt({
  priorSummary = '',
  tasks = [],
  customInstructions = '',
} = {}) {
  const serialized = (Array.isArray(tasks) ? tasks : [])
    .map((task, idx) => [
      `[Turn #${idx + 1} User]: ${truncateCompactionField(extractCleanUserPromptForSummary(task.prompt))}`,
      `[Turn #${idx + 1} Assistant]: ${truncateCompactionField(task.reply || '(no reply)')}`,
    ].join('\n'))
    .join('\n\n');

  const sections = [
    'Summarize the coding session below into an exact 5-section Markdown state handoff.',
    'Rules:',
    '- Keep every heading below in the exact order shown, even when a section is `(none)`.',
    '- Use concise bullets, preserving exact file paths, symbols, commands, error codes, and user constraints.',
    '- Where `<conversation>` conflicts with `<prior-summary>`, `<conversation>` is newer and wins; move finished items from `Active` to `Completed`.',
    '- Output ONLY the Markdown sections below with no preamble or meta-commentary.',
    ...(customInstructions && String(customInstructions).trim()
      ? [`Additional focus requested by user: ${String(customInstructions).trim().slice(0, 600)}`]
      : []),
    '<template>',
    '## Objective',
    '- [one or two brief sentences describing what the user is accomplishing]',
    '',
    '## Important Details',
    '- [user preferences, constraints, architectural decisions, or "(none)"]', '',
    '## Work State',
    '### Completed',
    '- [finished changes and verified facts, or "(none)"]', '',
    '### Active',
    '- [in-progress work or current investigation state, or "(none)"]', '',
    '### Blocked',
    '- [open blockers or failing checks, or "(none)"]', '',
    '## Next Move',
    '1. [immediate next step, or "(none)"]', '',
    '## Relevant Files',
    '- [path: why it matters, or "(none)"]', '</template>',
  ];

  if (priorSummary && String(priorSummary).trim()) {
    sections.push(`<prior-summary>\n${String(priorSummary).trim().slice(0, 8_000)}\n</prior-summary>`);
  }
  sections.push(`<conversation>\n${serialized || '(empty)'}\n</conversation>`);
  return sections.join('\n');
}

const COMPACTION_EMPTY_BULLET_RE = /^(?:[-*•]|\d+[.)])\s*\(none\)\s*$/i;
const LEGACY_PRIOR_CONTEXT_BULLET_RE = /^[-*•]\s*Prior summary context:/i;

function parseFiveSectionSummary(summaryText = '') {
  const text = String(summaryText || '').trim();
  const parsed = {
    hasStructure: false,
    objective: [],
    details: [],
    completed: [],
    active: [],
    blocked: [],
    relevantFiles: [],
  };
  if (!text) return parsed;

  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s+Objective\b/i.test(line)) { parsed.hasStructure = true; section = 'objective'; continue; }
    if (/^##\s+Important Details\b/i.test(line)) { parsed.hasStructure = true; section = 'details'; continue; }
    if (/^##\s+Work State\b/i.test(line)) { parsed.hasStructure = true; section = 'work'; continue; }
    if (/^###\s+Completed\b/i.test(line)) { parsed.hasStructure = true; section = 'completed'; continue; }
    if (/^###\s+Active\b/i.test(line)) { parsed.hasStructure = true; section = 'active'; continue; }
    if (/^###\s+Blocked\b/i.test(line)) { parsed.hasStructure = true; section = 'blocked'; continue; }
    if (/^##\s+Next Move\b/i.test(line)) { parsed.hasStructure = true; section = 'next'; continue; }
    if (/^##\s+Relevant Files\b/i.test(line)) { parsed.hasStructure = true; section = 'files'; continue; }
    if (!section || COMPACTION_EMPTY_BULLET_RE.test(line)) continue;

    const normalized = /^[-*•]\s+/.test(line) ? `- ${line.replace(/^[-*•]\s+/, '').trim()}` : `- ${line}`;
    if (section === 'objective') parsed.objective.push(normalized);
    else if (section === 'details') {
      if (!LEGACY_PRIOR_CONTEXT_BULLET_RE.test(normalized)) parsed.details.push(normalized);
    } else if (section === 'completed') parsed.completed.push(normalized);
    else if (section === 'active') parsed.active.push(normalized);
    else if (section === 'blocked') parsed.blocked.push(normalized);
    else if (section === 'files') {
      const stripped = line.replace(/^[-*•]\s+/, '').trim();
      const backtickMatch = stripped.match(/^`([^`]+)`/);
      const rawPath = backtickMatch
        ? backtickMatch[1].trim()
        : stripped.replace(/\s+(?:—|–|-)\s+.*$/, '').replace(/:\s+.*$/, '').replace(/^`|`$/g, '').trim();
      if (rawPath && rawPath !== '(none)') parsed.relevantFiles.push(rawPath);
    }
  }
  return parsed;
}

function dedupeStrings(items = []) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const key = String(item || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

// Zero-LLM deterministic 5-section state synthesizer for offline `/compact`, `ERR_CONTEXT_LIMIT`
// recovery, and instant `<5ms` `session/fork` tab isolation.
// Merges prior 5-section summaries structurally per heading so repeated rollovers never nest
// `- Prior summary context:` recursively or overwrite the original opening goal.
export function buildDeterministicCompactionSummary({
  priorSummary = '',
  tasks = [],
  customInstructions = '',
} = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t.prompt === 'string') : [];
  const prior = parseFiveSectionSummary(priorSummary);

  const firstClean = list[0]?.prompt ? extractCleanUserPromptForSummary(list[0].prompt) : '';
  const firstPrompt = firstClean ? firstClean.replace(/\s+/g, ' ').trim().slice(0, 260) : '';
  const latestTask = list.length > 0 ? list[list.length - 1] : null;
  const latestClean = latestTask?.prompt ? extractCleanUserPromptForSummary(latestTask.prompt) : '';
  const latestPrompt = latestClean ? latestClean.replace(/\s+/g, ' ').trim().slice(0, 260) : '';

  const priorInitialBullet = prior.objective.find((b) => /^-\s*Initial goal:/i.test(b))
    || prior.objective.find((b) => !/^-\s*(?:Latest request:|Continuing compacted multi-turn session\.)/i.test(b))
    || '';
  const priorInitialValue = priorInitialBullet.replace(/^-\s*Initial goal:\s*/i, '').replace(/^-\s*/, '').trim();

  const objectiveBullets = [];
  if (priorInitialBullet) {
    objectiveBullets.push(priorInitialBullet);
  } else if (firstPrompt) {
    objectiveBullets.push(`- Initial goal: ${firstPrompt}`);
  }
  const effectiveInitial = priorInitialValue || firstPrompt;
  if (latestPrompt && latestPrompt !== effectiveInitial) {
    objectiveBullets.push(`- Latest request: ${latestPrompt}`);
  } else if (!latestPrompt) {
    const priorLatest = prior.objective.find((b) => /^-\s*Latest request:/i.test(b));
    if (priorLatest && priorLatest !== priorInitialBullet) objectiveBullets.push(priorLatest);
  }
  if (objectiveBullets.length === 0 && priorSummary && String(priorSummary).trim()) {
    objectiveBullets.push('- Continuing compacted multi-turn session.');
  }
  if (objectiveBullets.length === 0) objectiveBullets.push('- (none)');

  const rawDetailBullets = [...prior.details];
  if (customInstructions && String(customInstructions).trim()) {
    rawDetailBullets.push(`- Compaction focus: ${String(customInstructions).trim().slice(0, 300)}`);
  }
  if (!prior.hasStructure && priorSummary && String(priorSummary).trim()) {
    const carried = sliceCleanLinesHead(String(priorSummary).trim(), 800).replace(/\n+/g, ' ');
    if (carried) rawDetailBullets.push(`- Prior context: ${carried}`);
  }
  const detailBullets = [];
  let detailChars = 0;
  for (const bullet of dedupeStrings(rawDetailBullets).slice(-12)) {
    if (detailChars > 0 && detailChars + bullet.length > 1_600) break;
    detailBullets.push(bullet);
    detailChars += bullet.length;
  }
  if (detailBullets.length === 0) detailBullets.push('- (none)');

  let maxPriorTurnNum = prior.completed.length;
  for (const bullet of prior.completed) {
    const match = bullet.match(/^-\s*Turn\s+(\d+):/i);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxPriorTurnNum) maxPriorTurnNum = n;
    }
  }
  const newCompletedBullets = list.map((t, idx) => {
    const p = extractCleanUserPromptForSummary(t.prompt).replace(/\s+/g, ' ').trim().slice(0, 140);
    const r = String(t.reply || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    return `- Turn ${maxPriorTurnNum + idx + 1}: asked "${p}" -> ${r || '(completed)'}`;
  });
  const completedBullets = dedupeStrings([...prior.completed, ...newCompletedBullets]).slice(-16);

  const activeBullets = latestPrompt
    ? [`- Ready to continue after: ${latestPrompt}`]
    : (prior.active.length > 0 ? prior.active.slice(-4) : ['- (none)']);
  const blockedBullets = prior.blocked.length > 0 ? dedupeStrings(prior.blocked).slice(-6) : ['- (none)'];

  const extractedFiles = extractRelevantFilesFromText([
    ...prior.relevantFiles,
    ...list.flatMap((t) => [extractCleanUserPromptForSummary(t.prompt), t.reply]),
  ]);
  const files = dedupeStrings([...prior.relevantFiles, ...extractedFiles]).slice(0, 24);

  return [
    '## Objective',
    ...objectiveBullets,
    '',
    '## Important Details',
    ...detailBullets,
    '',
    '## Work State',
    '### Completed',
    ...(completedBullets.length > 0 ? completedBullets : ['- (none)']),
    '',
    '### Active',
    ...activeBullets,
    '',
    '### Blocked',
    ...blockedBullets,
    '',
    '## Next Move',
    '1. Address the user\'s next prompt in this session using the preserved context above.',
    '',
    '## Relevant Files',
    ...(files.length > 0 ? files.map((f) => `- \`${f}\``) : ['- (none)']),
  ].join('\n');
}

export function buildSeededTabContextBlock({
  compactionSummary = '',
  recentTasks = [],
  reason = 'compacted_session',
} = {}) {
  const parts = [];
  const cleanSummary = typeof compactionSummary === 'string' ? compactionSummary.trim() : '';
  const recent = Array.isArray(recentTasks) ? recentTasks.filter((t) => t && typeof t.prompt === 'string') : [];
  if (!cleanSummary && recent.length === 0) return '';

  const banner = reason === 'forked_session'
    ? '[Forked Session Context Handoff]'
    : '[Compacted Session Context Handoff]';
  parts.push(
    banner,
    'This session continues in a fresh Gemini Web tab. Treat the state summary and recent turns below as authoritative prior conversation context:',
  );
  if (cleanSummary) {
    parts.push(cleanSummary.slice(0, 10_000));
  }
  if (recent.length > 0) {
    const formattedRecent = recent.slice(-3).map((t, i) => [
      `[Recent Turn #${i + 1} User]: ${truncateCompactionField(extractCleanUserPromptForSummary(t.prompt), 1_600)}`,
      `[Recent Turn #${i + 1} Assistant]: ${truncateCompactionField(t.reply || '', 2_000)}`,
    ].join('\n')).join('\n\n');
    parts.push('[Preserved Recent Verbatim Turns]', formattedRecent);
  }
  return parts.join('\n\n');
}

