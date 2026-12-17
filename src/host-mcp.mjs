import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import {
  MCP_PROTOCOL_VERSION,
  PACKAGE_VERSION,
  baseUrl,
  hostMcpMode,
  tokenPath,
} from './constants.mjs';

const READONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const HOST_TOOLS = [
  {
    name: 'gemini_submit_task',
    description: 'Submit a Gemini Web Task Mode turn in an isolated managed tab (legacy full mode only; mutating workspace tools require an interactive ACP approval channel).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        taskId: { type: 'string' },
        session_id: { type: 'string' },
        sessionId: { type: 'string' },
        message: { type: 'string' },
        prompt: { type: 'string' },
        directory: { type: 'string' },
        cwd: { type: 'string' },
        timeout_seconds: { type: 'integer', minimum: 30, maximum: 3600, default: 300 },
        model: { type: 'string' },
        continue_from_task_id: { type: 'string' },
        mode: { type: 'string', enum: ['task', 'plan', 'chat'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_submit_chat',
    description: 'Submit a Gemini Web Chat Mode turn in an isolated managed tab (legacy full mode only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        taskId: { type: 'string' },
        session_id: { type: 'string' },
        sessionId: { type: 'string' },
        message: { type: 'string' },
        prompt: { type: 'string' },
        timeout_seconds: { type: 'integer', minimum: 30, maximum: 3600, default: 300 },
        model: { type: 'string' },
        continue_from_task_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_list_models',
    description: 'List unlocked Gemini Web models for the signed-in browser profile.',
    annotations: READONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['chat', 'task', 'plan'] } },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_get_weekly_quota',
    description: 'Read signed-in Gemini Web 5-hour and weekly usage quota.',
    annotations: READONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gemini_get_result',
    description: 'Read live progress, WebCodex tool events, or final reply for a task ID.',
    annotations: READONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_health',
    description: 'Report daemon, extension WebSocket, managed browser profile, quota circuit, and 127.0.0.1 WebCodex MCP status.',
    annotations: READONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gemini_get_usage_ledger',
    description: 'Read the local zero-quota usage ledger derived from persisted tasks (per-window turn counts, prompt/reply characters, ReAct steps, per-model split) for this daemon.',
    annotations: READONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gemini_release',
    description: 'Release an uncertain or timed-out task tracking record (legacy full mode only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        taskId: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_cancel_task',
    description: 'Cancel a queued or running task and press Stop in its Gemini Web tab (legacy full mode only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
];

export const READONLY_HOST_TOOLS = HOST_TOOLS.filter((tool) => tool.annotations?.readOnlyHint === true);
const READONLY_HOST_TOOL_NAMES = new Set(READONLY_HOST_TOOLS.map((tool) => tool.name));

export function resolveHostMcpTools(mode = 'readonly') {
  return mode === 'full' ? HOST_TOOLS : READONLY_HOST_TOOLS;
}

const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

export function serveHostMcp({
  input = process.stdin,
  output = process.stdout,
  url = baseUrl(),
  token = readFileSync(tokenPath(), 'utf8').trim(),
  fetchImpl = fetch,
  env = process.env,
  mode,
} = {}) {
  const effectiveMode = mode === 'full' || mode === 'readonly' ? mode : hostMcpMode(env);
  const exposedTools = resolveHostMcpTools(effectiveMode);

  async function callDaemon(method, path, body) {
    const response = await fetchImpl(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await response.text();
    const parsed = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      const err = new Error(parsed?.detail || `HTTP ${response.status}`);
      err.code = parsed?.code || 'ERR_HTTP';
      throw err;
    }
    return parsed;
  }

  function resolveId(args) {
    const id = args.task_id ?? args.taskId;
    if (typeof id !== 'string' || !id.trim()) {
      throw Object.assign(new Error('task_id (or taskId) is required.'), { code: 'ERR_INVALID_ARGUMENT' });
    }
    return id.trim();
  }

  async function invokeTool(name, args) {
    if (effectiveMode !== 'full' && !READONLY_HOST_TOOL_NAMES.has(name)) {
      throw Object.assign(
        new Error(
          `Tool "${name}" is disabled because host-mcp defaults to read-only observability (no interactive ACP approval channel). Use "gemini-web-acp acp" for interactive sessions, or set GEMINI_WEB_ACP_HOST_MCP_MODE=full (or pass --full) to re-enable legacy task submission.`,
        ),
        { code: 'ERR_HOST_MCP_READONLY' },
      );
    }
    if (name === 'gemini_health') return callDaemon('GET', '/internal/health');
    if (name === 'gemini_list_models') return callDaemon('GET', `/internal/models?mode=${encodeURIComponent(args.mode || 'task')}`);
    if (name === 'gemini_get_weekly_quota') return callDaemon('GET', '/internal/quota');
    if (name === 'gemini_get_usage_ledger') return callDaemon('GET', '/internal/usage');
    if (name === 'gemini_get_result') return callDaemon('GET', `/internal/task/${encodeURIComponent(resolveId(args))}`);
    if (name === 'gemini_submit_task' || name === 'gemini_submit_chat') {
      const prompt = args.message ?? args.prompt;
      if (typeof prompt !== 'string' || !prompt.trim()) {
        throw Object.assign(new Error('message (or prompt) is required.'), { code: 'ERR_INVALID_ARGUMENT' });
      }
      const taskId = (args.task_id || args.taskId || `gwa-${randomUUID()}`).trim();
      const sessionId = args.session_id || args.sessionId || null;
      const taskMode = name === 'gemini_submit_chat' ? 'chat' : (args.mode || 'task');
      const directory = taskMode !== 'chat' ? (args.directory || args.cwd || null) : null;
      return callDaemon('POST', '/internal/task/submit', {
        taskId,
        ...(sessionId ? { sessionId } : {}),
        prompt,
        mode: taskMode,
        ...(args.model ? { model: args.model } : {}),
        ...(directory ? { directory } : {}),
        ...(args.continue_from_task_id ? { continueFromTaskId: args.continue_from_task_id } : {}),
        ...(args.timeout_seconds ? { timeoutSeconds: args.timeout_seconds } : {}),
      });
    }
    if (name === 'gemini_cancel_task') return callDaemon('POST', `/internal/task/${encodeURIComponent(resolveId(args))}/cancel`);
    if (name === 'gemini_release') {
      const id = resolveId(args);
      return callDaemon('POST', `/internal/task/${encodeURIComponent(id)}/release`, {
        confirmed: args.confirmed ?? true,
      });
    }
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'ERR_UNKNOWN_TOOL' });
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const { id, method, params } = msg;
    if (typeof method !== 'string' || method.startsWith('notifications/')) return;
    if (method === 'initialize') {
      const requestedVer = params?.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOLS.has(requestedVer) ? requestedVer : MCP_PROTOCOL_VERSION;
      output.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'gemini-web-host-mcp', version: PACKAGE_VERSION },
          instructions: effectiveMode === 'full'
            ? 'Gemini Web Bridge host MCP (full legacy mode; mutating workspace tools still require an interactive ACP approval channel).'
            : 'Gemini Web Bridge read-only observability MCP (health, models, quota, task result).',
        },
      })}\n`);
      return;
    }
    if (method === 'ping') {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`);
      return;
    }
    if (method === 'tools/list') {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: exposedTools } })}\n`);
      return;
    }
    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string') {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } })}\n`);
        return;
      }
      try {
        const res = await invokeTool(params.name, params.arguments || {});
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] } })}\n`);
      } catch (error) {
        output.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: `${error.code || 'ERR_TOOL'}: ${error.message}` }] },
        })}\n`);
      }
      return;
    }
    if (id !== undefined) {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })}\n`);
    }
  });
  return rl;
}
