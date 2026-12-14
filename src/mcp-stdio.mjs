import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import readline from 'node:readline';
import { PACKAGE_NAME, PACKAGE_VERSION, isPlainObject } from './constants.mjs';
import { sanitizeToolOutputForWeb } from './webcodex.mjs';

export const MCP_STDIO_PROTOCOL_VERSION = '2025-06-18';
export const MAX_MCP_SERVERS_PER_SESSION = 4;
export const MAX_MCP_TOOLS_PER_SESSION = 64;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 2_000;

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

// Accepts only stdio descriptors. `acp` is the unstable ACP-native transport and is skipped.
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

class StdioMcpClient {
  constructor({ name, command, args, env, log = () => {} }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.log = log;
    this.child = null;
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
    this.child.once('error', (error) => this.#failAll(new McpStdioError(`MCP server "${this.name}" failed to start: ${error.message}`)));
    this.child.once('exit', (code, signal) => {
      this.closed = true;
      this.#failAll(new McpStdioError(`MCP server "${this.name}" exited (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`));
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.#onLine(line));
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

  request(method, params, { signal } = {}) {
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
      }, REQUEST_TIMEOUT_MS);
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

  async initialize() {
    await this.request('initialize', {
      protocolVersion: MCP_STDIO_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    });
    this.notify('notifications/initialized', {});
  }

  async listTools({ signal } = {}) {
    const tools = [];
    let cursor;
    do {
      const page = await this.request('tools/list', cursor === undefined ? {} : { cursor }, { signal });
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
    const isError = Boolean(result?.isError);
    const text = Array.isArray(result?.content)
      ? result.content
        .filter((part) => isPlainObject(part) && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
      : '';
    const output = text || JSON.stringify(result ?? null);
    return {
      isError,
      output: sanitizeToolOutputForWeb(output).slice(0, 18_000),
    };
  }

  close() {
    if (!this.child) return;
    this.closed = true;
    this.#failAll(new McpStdioError(`MCP server "${this.name}" was closed.`));
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill(); } catch {}
    this.child = null;
  }
}

// Holds per-session host MCP servers in memory only. Descriptors can carry host credentials,
// so they never reach SQLite, prompts, or log files.
export class SessionMcpRegistry {
  constructor({ log = () => {}, createClient = (options) => new StdioMcpClient({ ...options, log }) } = {}) {
    this.log = log;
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
    this.sessions.set(sessionId, { signature, servers, clients: new Map(), tools: null });
  }

  #state(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async #ensureTools(sessionId, { signal } = {}) {
    const state = this.#state(sessionId);
    if (!state) return [];
    if (state.tools) return state.tools;
    const tools = [];
    const owners = new Map();
    for (const server of state.servers) {
      if (tools.length >= MAX_MCP_TOOLS_PER_SESSION) break;
      try {
        let client = state.clients.get(server.name);
        if (!client) {
          client = this.createClient(server);
          state.clients.set(server.name, client);
          await client.initialize();
        }
        const listed = await client.listTools({ signal });
        for (const tool of listed) {
          if (tools.length >= MAX_MCP_TOOLS_PER_SESSION) break;
          if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) continue;
          const toolName = tool.name.trim();
          const qualified = qualifyToolName(server.name, toolName);
          if (owners.has(qualified)) continue;
          owners.set(qualified, { server: server.name, tool: toolName });
          tools.push({
            name: qualified,
            description: typeof tool.description === 'string' ? tool.description : '',
            inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
          });
        }
      } catch (error) {
        this.log({ event: 'session_mcp_unavailable', server: server.name, detail: String(error?.message || error).slice(0, 200) });
      }
    }
    state.tools = tools;
    state.owners = owners;
    return tools;
  }

  async listTools(sessionId, options) {
    return this.#ensureTools(sessionId, options);
  }

  ownsTool(sessionId, qualifiedName) {
    const state = this.#state(sessionId);
    return Boolean(state?.owners?.has(qualifiedName));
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
