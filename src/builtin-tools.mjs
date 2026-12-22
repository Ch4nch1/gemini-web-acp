import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isPlainObject, sha256 } from './constants.mjs';
import { sanitizeToolOutputForWeb } from './webcodex.mjs';

export const BUILTIN_INTERACTIVE_TOOL_NAMES = new Set(['ask_user', 'update_plan']);
export const BUILTIN_WORKSPACE_TOOL_NAMES = new Set([
  'read_files',
  'search_project_texts',
  'edit_project_files',
  'run_shell',
]);

export const ASK_USER_TOOL_SCHEMA = Object.freeze({
  name: 'ask_user',
  description: 'Ask the user 1-3 structured clarification questions (multiple-choice options, boolean yes/no, or free-text input) via an interactive ACP elicitation form card.',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Concise summary of what input is needed.' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            question: { type: 'string' },
            type: { type: 'string', enum: ['string', 'boolean'] },
            options: { type: 'array', items: { type: 'string' } },
            required: { type: 'boolean' },
          },
        },
      },
    },
    required: ['message'],
  },
});

export const UPDATE_PLAN_TOOL_SCHEMA = Object.freeze({
  name: 'update_plan',
  description: 'Publish or update the structured task checklist in the ACP host UI (`pending`, `in_progress`, `completed`).',
  inputSchema: {
    type: 'object',
    properties: {
      entries: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['entries'],
  },
});

export const BUILTIN_WORKSPACE_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'read_files',
    description: 'Read bounded UTF-8 line ranges within the workspace and return sha256 read revisions.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Exact worktree path or project name when multiple Git worktrees are reachable.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              start_line: { type: 'integer' },
              limit: { type: 'integer' },
            },
            required: ['path'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'search_project_texts',
    description: 'Search UTF-8 text files inside the workspace for a literal or regular-expression pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Exact worktree path or project name when multiple Git worktrees are reachable.' },
        query: { type: 'string' },
        path: { type: 'string' },
        is_regex: { type: 'boolean' },
        case_sensitive: { type: 'boolean' },
        max_results: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'edit_project_files',
    description: 'Apply atomic file edits (`replace`, `create`, `delete`, `move`) inside the workspace with optional `expected_read_revision` optimistic locking.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Exact worktree path or project name when multiple Git worktrees are reachable.' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['replace', 'create', 'delete', 'move'] },
              path: { type: 'string' },
              old_text: { type: 'string' },
              new_text: { type: 'string' },
              content: { type: 'string' },
              expected_read_revision: { type: 'string' },
              to_path: { type: 'string' },
            },
            required: ['op', 'path'],
          },
        },
      },
      required: ['operations'],
    },
  },
  {
    name: 'run_shell',
    description: 'Execute a bounded shell command inside the workspace directory.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Exact worktree path or project name when multiple Git worktrees are reachable.' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer' },
      },
      required: ['command'],
    },
  },
]);

const VALID_PLAN_PRIORITIES = new Set(['high', 'medium', 'low']);
const VALID_PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed']);

// Standard ACP v1 `sessionUpdate: "plan"` normalizer (agentclientprotocol/codex-acp docs/plans.md):
// Defaults missing priority to "medium" and enforces non-empty content + valid status enum.
export function normalizeAcpPlanEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  const entries = [];
  for (const item of rawEntries.slice(0, 32)) {
    if (!isPlainObject(item)) continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) continue;
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : 'pending';
    const status = rawStatus === 'inprogress'
      ? 'in_progress'
      : (VALID_PLAN_STATUSES.has(rawStatus) ? rawStatus : 'pending');
    const rawPriority = typeof item.priority === 'string' ? item.priority.trim().toLowerCase() : 'medium';
    const priority = VALID_PLAN_PRIORITIES.has(rawPriority) ? rawPriority : 'medium';
    entries.push({ content: content.slice(0, 500), priority, status });
  }
  return entries;
}

// Builds a spec-compliant ACP v1 `elicitation/create` (`mode: "form"`) request payload
// verified against agent-client-protocol schema-v1 and T3 Code adapter.ts:6145-6198.
export function buildAcpFormElicitationPayload({ sessionId, toolCallId = null, args = {} } = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const message = typeof safeArgs.message === 'string' && safeArgs.message.trim()
    ? safeArgs.message.trim().slice(0, 1_000)
    : 'Please provide additional details to continue.';
  const rawQuestions = Array.isArray(safeArgs.questions) && safeArgs.questions.length > 0
    ? safeArgs.questions.slice(0, 4)
    : [{
        id: 'response',
        title: 'Response',
        question: message,
        type: 'string',
        options: Array.isArray(safeArgs.options) ? safeArgs.options : [],
        required: true,
      }];

  const properties = {};
  const required = [];
  const usedIds = new Set();

  rawQuestions.forEach((q, idx) => {
    const item = isPlainObject(q) ? q : { question: String(q || '') };
    const baseId = typeof item.id === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,47}$/.test(item.id.trim())
      ? item.id.trim()
      : `question_${idx + 1}`;
    const propId = usedIds.has(baseId) ? `${baseId}_${idx + 1}` : baseId;
    usedIds.add(propId);

    const title = typeof item.title === 'string' && item.title.trim()
      ? item.title.trim().slice(0, 120)
      : `Question ${idx + 1}`;
    const description = typeof item.question === 'string' && item.question.trim()
      ? item.question.trim().slice(0, 500)
      : (typeof item.description === 'string' && item.description.trim()
          ? item.description.trim().slice(0, 500)
          : message);
    const enumOpts = Array.isArray(item.options)
      ? item.options
          .filter((opt) => typeof opt === 'string' && opt.trim())
          .map((opt) => opt.trim().slice(0, 200))
          .slice(0, 8)
      : [];

    if (item.type === 'boolean' && enumOpts.length === 0) {
      properties[propId] = { type: 'boolean', title, description };
    } else if (enumOpts.length > 0) {
      properties[propId] = { type: 'string', title, description, enum: enumOpts };
    } else {
      properties[propId] = { type: 'string', title, description };
    }

    if (item.required !== false) {
      required.push(propId);
    }
  });

  return {
    sessionId,
    ...(toolCallId ? { toolCallId } : {}),
    mode: 'form',
    message,
    requestedSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  };
}

// Strict ACP v1 CreateElicitationResponse parser (`elicitation.mdx`):
// `content` is meaningful ONLY when `action === 'accept'`; `decline` and `cancel` ignore `content`.
export function parseAcpElicitationResponse(result) {
  if (!isPlainObject(result) || typeof result.action !== 'string') {
    return { action: 'cancel', content: null };
  }
  if (result.action === 'accept') {
    return {
      action: 'accept',
      content: isPlainObject(result.content) ? result.content : {},
    };
  }
  if (result.action === 'decline') {
    return { action: 'decline', content: null };
  }
  return { action: 'cancel', content: null };
}

/* --------------- Built-in Zero-Dependency Workspace Fallback Tools */

const IGNORED_SEARCH_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  'target',
  'runtime-data',
]);

function canonicalizeAllowedRoots(cwd, roots = []) {
  const candidates = [cwd, ...(Array.isArray(roots) ? roots : [])]
    .filter((p) => typeof p === 'string' && p.trim() && isAbsolute(p.trim()));
  const out = [];
  for (const candidate of candidates) {
    try {
      const real = realpathSync(resolve(candidate));
      if (real !== '/' && !out.includes(real)) out.push(real);
    } catch {}
  }
  return out;
}

function isInsideRoot(targetReal, rootReal) {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal.startsWith(prefix);
}

function resolveConfinedPath(rawPath, { cwd, roots, mustExist = true } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('File path must be a non-empty string.');
  }
  const allowedRoots = canonicalizeAllowedRoots(cwd, roots);
  if (allowedRoots.length === 0) {
    throw new Error('No valid workspace root directory is configured for this session.');
  }
  const baseRoot = allowedRoots[0];
  const candidate = isAbsolute(rawPath.trim()) ? resolve(rawPath.trim()) : resolve(baseRoot, rawPath.trim());

  if (mustExist) {
    if (!existsSync(candidate)) {
      throw new Error(`Path does not exist: ${rawPath}`);
    }
    const real = realpathSync(candidate);
    if (!allowedRoots.some((root) => isInsideRoot(real, root))) {
      throw new Error(`Path "${rawPath}" escapes allowed workspace roots.`);
    }
    return { resolved: real, baseRoot };
  }

  // For file creation / move destination: resolve the nearest existing ancestor via realpathSync
  // so symlinked parent directories cannot escape the workspace root.
  let probe = candidate;
  const trailing = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    trailing.unshift(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    probe = parent;
  }
  const ancestorReal = realpathSync(probe);
  const fullTarget = trailing.length > 0 ? join(ancestorReal, ...trailing) : ancestorReal;
  if (!allowedRoots.some((root) => isInsideRoot(fullTarget, root))) {
    throw new Error(`Target path "${rawPath}" escapes allowed workspace roots.`);
  }
  if (existsSync(fullTarget)) {
    const st = lstatSync(fullTarget);
    if (st.isSymbolicLink()) {
      const linkReal = realpathSync(fullTarget);
      if (!allowedRoots.some((root) => isInsideRoot(linkReal, root))) {
        throw new Error(`Symlink target "${rawPath}" escapes allowed workspace roots.`);
      }
    }
  }
  return { resolved: fullTarget, baseRoot };
}

function fileRevision(bufOrText) {
  return `sha256:${sha256(bufOrText)}`;
}

function executeBuiltinReadFiles(args, { cwd, roots }) {
  const items = Array.isArray(args?.items) ? args.items : [];
  if (items.length === 0) {
    return { isError: true, output: 'read_files requires a non-empty `items` array.' };
  }
  const sections = [];
  for (const rawItem of items.slice(0, 16)) {
    const item = isPlainObject(rawItem) ? rawItem : { path: String(rawItem || '') };
    const { resolved, baseRoot } = resolveConfinedPath(item.path ?? item.file_path, { cwd, roots, mustExist: true });
    const st = statSync(resolved);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${item.path ?? item.file_path}`);
    }
    if (st.size > 2 * 1024 * 1024) {
      throw new Error(`File exceeds 2 MiB builtin read limit (${st.size} bytes): ${item.path}`);
    }
    const rawBuf = readFileSync(resolved);
    const rev = fileRevision(rawBuf);
    const text = rawBuf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const startLine = Math.max(1, Number.isInteger(item.start_line) ? item.start_line : 1);
    const limit = Math.min(800, Math.max(1, Number.isInteger(item.limit) ? item.limit : 250));
    const endLine = Math.min(lines.length, startLine + limit - 1);
    const numbered = [];
    for (let ln = startLine; ln <= endLine; ln += 1) {
      numbered.push(`${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
    }
    const relLabel = relative(baseRoot, resolved) || resolved;
    sections.push(
      `=== ${relLabel} (lines ${startLine}-${endLine} of ${lines.length}, read_revision=${rev}) ===\n${numbered.join('\n')}`,
    );
  }
  return { isError: false, output: sanitizeToolOutputForWeb(sections.join('\n\n')) };
}

function executeBuiltinSearchTexts(args, { cwd, roots }) {
  const query = typeof args?.query === 'string' ? args.query : (typeof args?.pattern === 'string' ? args.pattern : '');
  if (!query) {
    return { isError: true, output: 'search_project_texts requires a non-empty `query` string.' };
  }
  const { resolved: searchTarget, baseRoot } = args?.path
    ? resolveConfinedPath(args.path, { cwd, roots, mustExist: true })
    : resolveConfinedPath('.', { cwd, roots, mustExist: true });

  const maxResults = Math.min(100, Math.max(1, Number.isInteger(args?.max_results) ? args.max_results : 40));
  const flags = args?.case_sensitive === true ? '' : 'i';
  let matcher;
  if (args?.is_regex === true) {
    matcher = new RegExp(query, flags);
  } else {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    matcher = new RegExp(escaped, flags);
  }

  const matches = [];
  const stack = [searchTarget];
  let scannedFiles = 0;

  while (stack.length > 0 && matches.length < maxResults && scannedFiles < 2_500) {
    const current = stack.pop();
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let entries = [];
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
        stack.push(join(current, entry.name));
      }
      continue;
    }
    if (!st.isFile() || st.size > 512 * 1024) continue;
    scannedFiles += 1;
    let buf;
    try {
      buf = readFileSync(current);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // skip binary files
    const lines = buf.toString('utf8').split(/\r?\n/);
    const rel = relative(baseRoot, current) || current;
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (matcher.test(lines[idx])) {
        matches.push(`${rel}:${idx + 1}: ${lines[idx].slice(0, 240)}`);
        if (matches.length >= maxResults) break;
      }
    }
  }

  if (matches.length === 0) {
    return { isError: false, output: 'No matches found.' };
  }
  return { isError: false, output: sanitizeToolOutputForWeb(matches.join('\n')) };
}

function executeBuiltinEditFiles(args, { cwd, roots }) {
  const operations = Array.isArray(args?.operations) ? args.operations : [];
  if (operations.length === 0) {
    return { isError: true, output: 'edit_project_files requires a non-empty `operations` array.' };
  }
  const summaries = [];
  for (const opItem of operations) {
    if (!isPlainObject(opItem)) throw new Error('Each operation must be an object.');
    const op = String(opItem.op || '').trim();
    const rawPath = opItem.path ?? opItem.file_path ?? opItem.target_path;

    if (op === 'create') {
      const { resolved, baseRoot } = resolveConfinedPath(rawPath, { cwd, roots, mustExist: false });
      const content = typeof opItem.content === 'string'
        ? opItem.content
        : (typeof opItem.new_text === 'string' ? opItem.new_text : '');
      mkdirSync(dirname(resolved), { recursive: true });
      writeFileSync(resolved, content, 'utf8');
      summaries.push(`created ${relative(baseRoot, resolved) || resolved} (read_revision=${fileRevision(content)})`);
    } else if (op === 'replace') {
      const { resolved, baseRoot } = resolveConfinedPath(rawPath, { cwd, roots, mustExist: true });
      const currentBuf = readFileSync(resolved);
      const currentRev = fileRevision(currentBuf);
      const hasExpectedRevision = typeof opItem.expected_read_revision === 'string' && opItem.expected_read_revision.trim().length > 0;
      if (hasExpectedRevision) {
        if (opItem.expected_read_revision.trim() !== currentRev) {
          throw new Error(
            `Revision mismatch on ${rawPath}: expected ${opItem.expected_read_revision.trim()}, actual ${currentRev}. Re-read the file first.`,
          );
        }
      }
      const currentText = currentBuf.toString('utf8');
      let nextText;
      if (typeof opItem.old_text === 'string') {
        if (opItem.old_text.length === 0) {
          throw new Error(`old_text on ${rawPath} must be non-empty.`);
        }
        const occurrences = currentText.split(opItem.old_text).length - 1;
        if (occurrences === 0) {
          throw new Error(`old_text not found in ${rawPath}.`);
        }
        if (occurrences > 1) {
          throw new Error(
            `Ambiguous old_text in ${rawPath}: matched ${occurrences} locations. Include more surrounding context lines.`,
          );
        }
        const matchIdx = currentText.indexOf(opItem.old_text);
        const replacement = typeof opItem.new_text === 'string' ? opItem.new_text : '';
        nextText = `${currentText.slice(0, matchIdx)}${replacement}${currentText.slice(matchIdx + opItem.old_text.length)}`;
      } else if (typeof opItem.content === 'string') {
        if (!hasExpectedRevision) {
          throw new Error(
            `Full-file replace on ${rawPath} without \`old_text\` requires \`expected_read_revision\`. Read the file first.`,
          );
        }
        nextText = opItem.content;
      } else {
        throw new Error(`replace on ${rawPath} requires \`old_text\` + \`new_text\` or full \`content\` + \`expected_read_revision\`.`);
      }
      writeFileSync(resolved, nextText, 'utf8');
      summaries.push(`updated ${relative(baseRoot, resolved) || resolved} (read_revision=${fileRevision(nextText)})`);
    } else if (op === 'delete') {
      const { resolved, baseRoot } = resolveConfinedPath(rawPath, { cwd, roots, mustExist: true });
      if (typeof opItem.expected_read_revision === 'string' && opItem.expected_read_revision.trim()) {
        const currentRev = fileRevision(readFileSync(resolved));
        if (opItem.expected_read_revision.trim() !== currentRev) {
          throw new Error(`Revision mismatch on ${rawPath}: expected ${opItem.expected_read_revision.trim()}, actual ${currentRev}.`);
        }
      }
      rmSync(resolved);
      summaries.push(`deleted ${relative(baseRoot, resolved) || resolved}`);
    } else if (op === 'move') {
      const { resolved: srcPath, baseRoot } = resolveConfinedPath(rawPath, { cwd, roots, mustExist: true });
      const rawDest = opItem.to_path ?? opItem.toPath;
      const { resolved: destPath } = resolveConfinedPath(rawDest, { cwd, roots, mustExist: false });
      if (typeof opItem.expected_read_revision === 'string' && opItem.expected_read_revision.trim()) {
        const currentRev = fileRevision(readFileSync(srcPath));
        if (opItem.expected_read_revision.trim() !== currentRev) {
          throw new Error(`Revision mismatch on ${rawPath}: expected ${opItem.expected_read_revision.trim()}, actual ${currentRev}.`);
        }
      }
      mkdirSync(dirname(destPath), { recursive: true });
      renameSync(srcPath, destPath);
      summaries.push(`moved ${relative(baseRoot, srcPath)} -> ${relative(baseRoot, destPath)}`);
    } else {
      throw new Error(`Unsupported edit_project_files op: "${op}".`);
    }
  }
  return { isError: false, output: summaries.join('\n') };
}

function executeBuiltinRunShell(args, { cwd, roots, signal }) {
  const command = typeof args?.command === 'string' ? args.command.trim() : '';
  if (!command) {
    return Promise.resolve({ isError: true, output: 'run_shell requires a non-empty `command` string.' });
  }
  const { resolved: execCwd } = args?.cwd
    ? resolveConfinedPath(args.cwd, { cwd, roots, mustExist: true })
    : resolveConfinedPath('.', { cwd, roots, mustExist: true });
  const timeoutMs = Math.min(120_000, Math.max(1_000, Number.isInteger(args?.timeout_ms) ? args.timeout_ms : 30_000));
  const shellBin = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
  // Unattended turns must never hang on interactive pagers or credential prompts inside
  // spawned CLI tools; only set defaults the daemon environment has not overridden.
  const shellEnv = {
    ...process.env,
    PAGER: process.env.PAGER || 'cat',
    GIT_PAGER: process.env.GIT_PAGER || 'cat',
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT || '0',
    SYSTEMD_COLOR: process.env.SYSTEMD_COLOR || '0',
    TERM: process.env.TERM || 'dumb',
  };

  return new Promise((resolveShell) => {
    execFile(
      shellBin,
      shellArgs,
      {
        cwd: execCwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        signal,
        env: shellEnv,
      },
      (error, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
        const clean = sanitizeToolOutputForWeb(combined).slice(0, 24_000);
        if (error) {
          const codeNote = typeof error.code === 'number' ? `exit code ${error.code}` : String(error.code || error.message);
          resolveShell({
            isError: true,
            output: clean ? `[${codeNote}]\n${clean}` : `[Command failed: ${codeNote}]`,
          });
          return;
        }
        resolveShell({
          isError: false,
          output: clean || '(command completed with empty output)',
        });
      },
    );
  });
}

export async function executeBuiltinWorkspaceTool(name, args, { cwd, roots = [], signal } = {}) {
  try {
    if (name === 'read_files') return executeBuiltinReadFiles(args, { cwd, roots });
    if (name === 'search_project_texts') return executeBuiltinSearchTexts(args, { cwd, roots });
    if (name === 'edit_project_files') return executeBuiltinEditFiles(args, { cwd, roots });
    if (name === 'run_shell') return await executeBuiltinRunShell(args, { cwd, roots, signal });
    return { isError: true, output: `Unknown builtin workspace tool: ${name}` };
  } catch (error) {
    return { isError: true, output: sanitizeToolOutputForWeb(String(error?.message || error)) };
  }
}
