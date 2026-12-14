import { isAbsolute, sep } from 'node:path';
import { isPlainObject } from './constants.mjs';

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
  if (!trimmed) return null;
  if (isAbsolute(trimmed)) return trimmed;
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const cleanCwd = cwd.trim();
  return `${cleanCwd}${cleanCwd.endsWith(sep) ? '' : sep}${trimmed}`;
}

export function describeToolCall({
  name,
  args,
  cwd = null,
  mcpServer = null,
  mcpTool = null,
  readOnly = false,
} = {}) {
  const toolName = String(name || '').trim();
  const safeArgs = isPlainObject(args) ? args : {};

  if (mcpServer && mcpTool) {
    return {
      kind: readOnly ? 'read' : 'other',
      title: `${mcpTool} (${mcpServer} MCP Server)`,
      locations: undefined,
      _meta: { serverId: mcpServer, toolName: mcpTool },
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

export const DEFAULT_PROACTIVE_ROLLOVER_STEPS = 8;
export const DEFAULT_PROACTIVE_ROLLOVER_CHARS = 60_000;
export const DEFAULT_MAX_CONTEXT_ROLLOVERS = 3;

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
}) {
  const parts = [];
  if (systemHeader) parts.push(systemHeader);
  parts.push(
    '[Context Window Rollover Handoff]',
    `The previous Gemini Web conversation tab rotated cleanly (${reason}) to prevent context window overflow or attention degradation. Continue seamlessly from the state below without repeating completed work:`,
  );
  if (typeof compactionSummary === 'string' && compactionSummary.trim()) {
    parts.push('[Prior Multi-Turn Session Summary]', compactionSummary.trim().slice(0, 8_000));
  }
  if (originalPrompt) {
    parts.push(`Current turn user request:\n${String(originalPrompt).trim().slice(0, 1_800)}`);
  }
  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    parts.push(`Touched files (${touchedFiles.length}): ${touchedFiles.slice(-30).map((f) => `\`${f}\``).join(', ')}`);
  }
  if (Array.isArray(executedTools) && executedTools.length > 0) {
    const lines = executedTools
      .slice(-20)
      .map((t) => `- ${t.name} (${t.isError ? 'error' : 'ok'}): ${String(t.summary || '').replace(/\s+/g, ' ').slice(0, 140)}`);
    parts.push(`Executed local tools (${lines.length}):\n${lines.join('\n')}`);
  }
  if (accumulatedReply && accumulatedReply.trim()) {
    parts.push(`Findings accumulated before rollover:\n${accumulatedReply.trim().slice(-2_200)}`);
  }
  if (pendingToolBatch && pendingToolBatch.trim()) {
    parts.push('[Latest Local WebCodex Tool Results]', pendingToolBatch.trim());
  }
  if (loopDirective && loopDirective.trim()) {
    parts.push(loopDirective.trim());
  }
  parts.push('Proceed directly with the remaining inspection/edits or provide the final answer.');
  return parts.join('\n\n');
}

/* --- Standard Session Compaction (anomalyco/opencode + google-gemini/gemini-cli) */

const COMPACTION_TURN_MAX_CHARS = 2_000;
export const DEFAULT_COMPACTION_PRESERVE_RATIO = 0.3;

function truncateCompactionField(value, maxChars = COMPACTION_TURN_MAX_CHARS) {
  const text = String(value || '').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated]`;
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
  const sizes = list.map((t) => String(t.prompt || '').length + String(t.reply || '').length);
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
      `[Turn #${idx + 1} User]: ${truncateCompactionField(task.prompt)}`,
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

// Zero-LLM deterministic 5-section state synthesizer for offline `/compact`, `ERR_CONTEXT_LIMIT`
// recovery, and instant `<5ms` `session/fork` tab isolation.
export function buildDeterministicCompactionSummary({
  priorSummary = '',
  tasks = [],
  customInstructions = '',
} = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t.prompt === 'string') : [];
  const firstPrompt = list[0]?.prompt ? String(list[0].prompt).replace(/\s+/g, ' ').trim().slice(0, 260) : '';
  const latestTask = list.length > 0 ? list[list.length - 1] : null;
  const latestPrompt = latestTask?.prompt ? String(latestTask.prompt).replace(/\s+/g, ' ').trim().slice(0, 260) : '';

  const objectiveBullets = [];
  if (firstPrompt) objectiveBullets.push(`- Initial goal: ${firstPrompt}`);
  if (latestPrompt && latestPrompt !== firstPrompt) objectiveBullets.push(`- Latest request: ${latestPrompt}`);
  if (objectiveBullets.length === 0 && priorSummary) {
    objectiveBullets.push('- Continuing compacted multi-turn session.');
  }
  if (objectiveBullets.length === 0) objectiveBullets.push('- (none)');

  const detailBullets = [];
  if (customInstructions && String(customInstructions).trim()) {
    detailBullets.push(`- Compaction focus: ${String(customInstructions).trim().slice(0, 300)}`);
  }
  if (priorSummary && String(priorSummary).trim()) {
    const carried = String(priorSummary).trim().slice(0, 1_600).replace(/\n+/g, ' ');
    detailBullets.push(`- Prior summary context: ${carried}`);
  }
  if (detailBullets.length === 0) detailBullets.push('- (none)');

  const completedBullets = list.slice(-8).map((t, idx) => {
    const p = String(t.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const r = String(t.reply || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    return `- Turn ${Math.max(1, list.length - Math.min(8, list.length) + idx + 1)}: asked "${p}" -> ${r || '(completed)'}`;
  });

  const files = extractRelevantFilesFromText([
    priorSummary,
    ...list.flatMap((t) => [t.prompt, t.reply]),
  ]);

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
    latestPrompt ? `- Ready to continue after: ${latestPrompt}` : '- (none)',
    '',
    '### Blocked',
    '- (none)',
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
      `[Recent Turn #${i + 1} User]: ${truncateCompactionField(t.prompt, 1_600)}`,
      `[Recent Turn #${i + 1} Assistant]: ${truncateCompactionField(t.reply || '', 2_000)}`,
    ].join('\n')).join('\n\n');
    parts.push('[Preserved Recent Verbatim Turns]', formattedRecent);
  }
  return parts.join('\n\n');
}
