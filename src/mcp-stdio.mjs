import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import readline from 'node:readline';
import { PACKAGE_NAME, PACKAGE_VERSION, isPlainObject } from './constants.mjs';
import { sanitizeToolOutputForWeb } from './webcodex.mjs';

export const MCP_STDIO_PROTOCOL_VERSION = '2025-06-18';
export const MAX_MCP_SERVERS_PER_SESSION = 4;
export const MAX_MCP_TOOLS_PER_SESSION = 64;
export const DISCOVERY_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 2_000;
const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_MCP_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;

export class McpStdioError extends Error {
  constructor(message, code = 'ERR_MCP_STDIO') {
    super(message);
    this.name = 'McpStdioError';
    this.code = code;
  }
}

function envEntries(raw) {
  const out = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (typeof item.name !== 'string' || !item.name.trim()) continue;
    if (typeof item.value !== 'string') continue;
    out[item.name.trim()] = item.value;
  }
  return out;
}

// Accepts only ACP v1 baseline stdio descriptors; unstable `acp` or non-stdio descriptors are skipped.
export function normalizeMcpServers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const type = item.type ?? 'stdio';
    if (type !== 'stdio') continue;
    if (typeof item.name !== 'string' || !item.name.trim()) continue;
    if (typeof item.command !== 'string' || !isAbsolute(item.command)) continue;
    if (!Array.isArray(item.args) || item.args.some((arg) => typeof arg !== 'string')) continue;
    const name = item.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      command: item.command,
      args: [...item.args],
      env: envEntries(item.env),
    });
    if (out.length >= MAX_MCP_SERVERS_PER_SESSION) break;
  }
  return out;
}

export function qualifyToolName(serverName, toolName) {
  return `${String(serverName).replace(/[^A-Za-z0-9_-]/g, '_')}__${toolName}`;
}

function extractMcpToolOutput(result, toolName = 'tool') {
  const isError = Boolean(result?.isError);
  const textParts = [];
  const images = [];

  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (!isPlainObject(part)) continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (
        part.type === 'image' &&
        typeof part.data === 'string' &&
        part.data.length > 0 &&
        part.data.length <= MAX_MCP_IMAGE_BASE64_CHARS &&
        SUPPORTED_IMAGE_MIMES.has(String(part.mimeType || '').toLowerCase()) &&
        images.length < 4
      ) {
        const mimeType = String(part.mimeType).toLowerCase();
        const ext = mimeType.split('/')[1] === 'jpeg' ? 'jpg' : mimeType.split('/')[1];
        images.push({
          mimeType,
          dataBase64: part.data.replace(/^data:[^;]+;base64,/i, '').trim(),
          filename: `${String(toolName).replace(/[^A-Za-z0-9_-]/g, '_')}-${images.length + 1}.${ext}`,
        });
      } else if (part.type === 'resource' && isPlainObject(part.resource)) {
        if (typeof part.resource.text === 'string') {
          textParts.push(part.resource.text);
        } else if (
          typeof part.resource.blob === 'string' &&
          part.resource.blob.length > 0 &&
          part.resource.blob.length <= MAX_MCP_IMAGE_BASE64_CHARS &&
          SUPPORTED_IMAGE_MIMES.has(String(part.resource.mimeType || '').toLowerCase()) &&
          images.length < 4
        ) {
          const mimeType = String(part.resource.mimeType).toLowerCase();
          const ext = mimeType.split('/')[1] === 'jpeg' ? 'jpg' : mimeType.split('/')[1];
          images.push({
            mimeType,
            dataBase64: part.resource.blob.replace(/^data:[^;]+;base64,/i, '').trim(),
            filename: `${String(toolName).replace(/[^A-Za-z0-9_-]/g, '_')}-${images.length + 1}.${ext}`,
          });
        }
      }
    }
  }

  let rawText = textParts.join('\n').trim();
  if (!rawText) {
    if (images.length > 0) {
      rawText = `[Attached ${images.length} image(s) from ${toolName}]`;
    } else {
      rawText = JSON.stringify(result?.structuredContent ?? result ?? null);
    }
  }

  return {
    isError,
    output: sanitizeToolOutputForWeb(rawText).slice(0, 18_000),
    images,
  };
}

class StdioMcpClient {
  constructor({
    name,
    command,
    args,
    env,
    log = () => {},
    discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
  }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.log = log;
    this.discoveryTimeoutMs = discoveryTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.rl = null;
    this.pending = new Map();
    this.nextId = 0;
    this.stderrTail = '';
    this.closed = false;
  }

  #childEnv() {
    const base = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'USER']) {
      if (process.env[key] !== undefined) base[key] = process.env[key];
    }
    return { ...base, ...this.env };
  }

  start() {
    if (this.child) return;
    this.child = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.#childEnv(),
    });
    this.child.once('error', (error) => {
      this.closed = true;
      this.#failAll(new McpStdioError(`MCP server "${this.name}" failed to start: ${error.message}`));
    });
    this.child.once('exit', (code, signal) => {
      this.closed = true;
      this.#failAll(new McpStdioError(`MCP server "${this.name}" exited (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`));
    });
    this.child.stdin.on('error', (error) => {
      if (this.closed) return;
      this.closed = true;
      this.#failAll(new McpStdioError(`MCP server "${this.name}" stdin error: ${error.message}`));
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.#onLine(line));
  }

  #onLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainObject(message)) return;
    if (message.id === undefined) return; // server-initiated notification
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener?.('abort', entry.onAbort);
    if (message.error) {
      const detail = typeof message.error?.message === 'string' ? message.error.message : 'MCP server returned an error.';
      entry.reject(new McpStdioError(sanitizeToolOutputForWeb(detail).slice(0, 400)));
      return;
    }
    entry.resolve(message.result ?? null);
  }

  #failAll(error) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener?.('abort', entry.onAbort);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  request(method, params, { signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.closed) return Promise.reject(new McpStdioError(`MCP server "${this.name}" is not running.`));
    this.start();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpStdioError(`MCP request "${method}" was cancelled.`, 'ERR_ABORTED'));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        reject(new McpStdioError(`MCP server "${this.name}" did not answer "${method}" in time.`));
      }, timeoutMs);
      timer.unref?.();
      if (signal?.aborted) {
        clearTimeout(timer);
        reject(new McpStdioError(`MCP request "${method}" was cancelled.`, 'ERR_ABORTED'));
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, signal, onAbort });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
  }

  notify(method, params) {
    if (this.closed) return;
    this.start();
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`);
  }

  async initialize({ signal } = {}) {
    await this.request('initialize', {
      protocolVersion: MCP_STDIO_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    }, { signal, timeoutMs: this.discoveryTimeoutMs });
    this.notify('notifications/initialized', {});
  }

  async listTools({ signal } = {}) {
    const tools = [];
    let cursor;
    do {
      const page = await this.request('tools/list', cursor === undefined ? {} : { cursor }, { signal, timeoutMs: this.discoveryTimeoutMs });
      if (Array.isArray(page?.tools)) tools.push(...page.tools);
      cursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor !== undefined && tools.length < MAX_MCP_TOOLS_PER_SESSION);
    return tools;
  }

  async callTool(name, args, { signal } = {}) {
    const result = await this.request('tools/call', {
      name,
      arguments: isPlainObject(args) ? args : {},
    }, { signal });
    return extractMcpToolOutput(result, name);
  }

  close() {
    if (!this.child && this.closed) return;
    this.closed = true;
    this.#failAll(new McpStdioError(`MCP server "${this.name}" was closed.`));
    try { this.rl?.close(); } catch {}
    this.rl = null;
    try { this.child?.stdin?.end(); } catch {}
    try { this.child?.kill(); } catch {}
    this.child = null;
  }
}

// Holds per-session host MCP servers in memory only. Descriptors can carry host credentials
// (e.g. T3_ACP_MCP_AUTHORIZATION), so they never reach SQLite, prompts, or log files.
export class SessionMcpRegistry {
  constructor({
    log = () => {},
    discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS,
    createClient = (options) => new StdioMcpClient({ discoveryTimeoutMs, ...options, log }),
  } = {}) {
    this.log = log;
    this.discoveryTimeoutMs = discoveryTimeoutMs;
    this.createClient = createClient;
    this.sessions = new Map();
  }

  setServers(sessionId, rawServers) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    const servers = normalizeMcpServers(rawServers);
    const existing = this.sessions.get(sessionId);
    const signature = JSON.stringify(servers);
    if (existing && existing.signature === signature) return;
    if (existing) this.closeSession(sessionId);
    if (servers.length === 0) return;
    this.sessions.set(sessionId, { signature, servers, clients: new Map(), tools: null, owners: null, toolsPromise: null });
  }

  #state(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async #ensureTools(sessionId, { signal } = {}) {
    const state = this.#state(sessionId);
    if (!state) return [];
    if (state.tools) return state.tools;
    if (state.toolsPromise) return state.toolsPromise;
    if (signal?.aborted) return [];

    let discovery;
    discovery = (async () => {
      const tools = [];
      const owners = new Map();
      let hadError = false;
      let wasAborted = Boolean(signal?.aborted);
      try {
        for (const server of state.servers) {
          if (signal?.aborted) {
            wasAborted = true;
            break;
          }
          if (tools.length >= MAX_MCP_TOOLS_PER_SESSION) break;
          let client = state.clients.get(server.name);
          const createdHere = !client;
          try {
            if (!client) {
              client = this.createClient(server);
              state.clients.set(server.name, client);
              await client.initialize({ signal });
            }
            const listed = await client.listTools({ signal });
            for (const tool of listed) {
              if (tools.length >= MAX_MCP_TOOLS_PER_SESSION) break;
              if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) continue;
              const toolName = tool.name.trim();
              const qualified = qualifyToolName(server.name, toolName);
              if (owners.has(qualified)) continue;
              const rawAnnotations = isPlainObject(tool.annotations) ? tool.annotations : {};
              const readOnlyHint = rawAnnotations.readOnlyHint === true;
              const destructiveHint = readOnlyHint ? false : (rawAnnotations.destructiveHint === true);
              const idempotentHint = rawAnnotations.idempotentHint === true;
              const openWorldHint = rawAnnotations.openWorldHint === true;
              const annotations = {
                readOnlyHint,
                destructiveHint,
                idempotentHint,
                openWorldHint,
              };
              owners.set(qualified, {
                server: server.name,
                tool: toolName,
                readOnlyHint,
                destructiveHint,
                idempotentHint,
                openWorldHint,
                annotations,
              });
              tools.push({
                name: qualified,
                description: typeof tool.description === 'string' ? tool.description : '',
                inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
                readOnlyHint,
                destructiveHint,
                idempotentHint,
                openWorldHint,
                annotations,
                mcpServer: server.name,
                mcpTool: toolName,
              });
            }
          } catch (error) {
            hadError = true;
            if (signal?.aborted || error?.code === 'ERR_ABORTED') {
              wasAborted = true;
            }
            if (createdHere && client) {
              state.clients.delete(server.name);
              try { client.close(); } catch {}
            }
            this.log({ event: 'session_mcp_unavailable', server: server.name, detail: String(error?.message || error).slice(0, 200) });
            if (wasAborted) break;
          }
        }
        const stillCurrent = this.sessions.get(sessionId) === state;
        if (stillCurrent && !wasAborted && (!hadError || tools.length > 0)) {
          state.tools = tools;
          state.owners = owners;
        }
        return tools;
      } finally {
        if (state.toolsPromise === discovery) {
          state.toolsPromise = null;
        }
      }
    })();

    state.toolsPromise = discovery;
    return discovery;
  }

  async listTools(sessionId, options) {
    return this.#ensureTools(sessionId, options);
  }

  describeTool(sessionId, qualifiedName) {
    const state = this.#state(sessionId);
    return state?.owners?.get(qualifiedName) || null;
  }

  ownsTool(sessionId, qualifiedName) {
    return Boolean(this.describeTool(sessionId, qualifiedName));
  }

  async callTool(sessionId, qualifiedName, args, { signal } = {}) {
    const state = this.#state(sessionId);
    const owner = state?.owners?.get(qualifiedName);
    if (!owner) throw new McpStdioError(`Unknown host MCP tool "${qualifiedName}".`, 'ERR_MCP_TOOL_UNKNOWN');
    const client = state.clients.get(owner.server);
    if (!client) throw new McpStdioError(`Host MCP server "${owner.server}" is not connected.`, 'ERR_MCP_SERVER_OFFLINE');
    return client.callTool(owner.tool, args, { signal });
  }

  closeSession(sessionId) {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    for (const client of state.clients.values()) {
      try { client.close(); } catch {}
    }
    this.sessions.delete(sessionId);
  }

  closeAll() {
    for (const sessionId of [...this.sessions.keys()]) this.closeSession(sessionId);
  }
}
