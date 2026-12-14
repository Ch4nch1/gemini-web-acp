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
  if (originalPrompt) {
    parts.push(`Original user request:\n${String(originalPrompt).trim().slice(0, 1_800)}`);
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
