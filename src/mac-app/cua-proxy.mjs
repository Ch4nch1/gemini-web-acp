import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname } from 'node:path';
import readline from 'node:readline';
import {
  MAC_MCP_PROTOCOL_VERSION,
  MacAppAcpError,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  cuaRuntimeDir,
  isPlainObject,
  realUserHomeDir,
  resolveCuaMcpScript,
} from './config.mjs';

const DEFAULT_CUA_TIMEOUT_MS = 180_000;

export const FALLBACK_CUA_STATUS_TOOL = Object.freeze({
  name: 'computer_use_status',
  description: 'Check macOS Computer Use (codex-computer-use-mcp / cua_repl) runtime status inside the unsandboxed daemon.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
});

export class CuaMcpBridge {
  constructor({
    env = process.env,
    nodeBin = process.execPath,
    resolveScript = () => resolveCuaMcpScript(env),
    spawnImpl = realSpawn,
    timeoutMs = DEFAULT_CUA_TIMEOUT_MS,
    log = () => {},
  } = {}) {
    this.env = env;
    this.nodeBin = nodeBin;
    this.resolveScript = resolveScript;
    this.spawnImpl = spawnImpl;
    this.timeoutMs = timeoutMs;
    this.log = log;

    this.child = null;
    this.activeScript = null;
    this.initialized = false;
    this.initResult = null;
    this.initPromise = null;
    this.cachedTools = null;
    this.pending = new Map();
    this.nextInternalId = 1;
    this.notifications = new EventEmitter();
    this.notifications.setMaxListeners(100);
  }

  scriptPath() {
    return this.resolveScript() || null;
  }

  status() {
    const script = this.scriptPath();
    return {
      installed: Boolean(script),
      scriptPath: script,
      runtimeDir: cuaRuntimeDir(this.env),
      childAlive: Boolean(this.child && !this.child.killed),
      initialized: this.initialized,
      cachedToolNames: this.cachedTools ? this.cachedTools.map((t) => t.name) : [FALLBACK_CUA_STATUS_TOOL.name],
    };
  }

  spawnChild() {
    if (this.child && !this.child.killed) return this.activeScript;
    const script = this.scriptPath();
    if (!script) {
      throw new MacAppAcpError(
        'ERR_CUA_NOT_INSTALLED',
        `codex-computer-use-mcp is not installed yet. Run "${PACKAGE_NAME} install-cua" to provision it into ${cuaRuntimeDir(this.env)}.`,
        503,
      );
    }

    this.initialized = false;
    this.initResult = null;
    this.initPromise = null;
    this.cachedTools = null;
    this.activeScript = script;

    const home = realUserHomeDir(this.env);
    const envPath = `${dirname(this.nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
    this.log({ event: 'cua_child_spawn', script });

    const child = this.spawnImpl(this.nodeBin, [script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...this.env,
        HOME: home,
        PATH: envPath,
      },
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.log({ event: 'cua_non_json_stdout', line: trimmed.slice(0, 300) });
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (entry.origId !== undefined) msg.id = entry.origId;
        entry.resolve(msg);
        return;
      }
      if (msg.id === undefined && typeof msg.method === 'string') {
        this.notifications.emit('notification', msg);
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.log({ event: 'cua_stderr', detail: text.slice(0, 500) });
    });

    child.on('error', (error) => {
      this.log({ event: 'cua_child_error', detail: String(error?.message || error) });
    });

    child.on('exit', (code, signal) => {
      this.log({ event: 'cua_child_exit', code, signal });
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new MacAppAcpError(
          'ERR_CUA_EXITED',
          `Computer Use MCP server exited (code=${code}, signal=${signal}).`,
          502,
        ));
      }
      this.pending.clear();
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.initResult = null;
        this.initPromise = null;
        this.cachedTools = null;
      }
    });

    return script;
  }

  sendRawRpc(msg, timeoutMs = this.timeoutMs) {
    return new Promise((resolveRpc, rejectRpc) => {
      const internalId = this.nextInternalId++;
      const origId = msg.id;
      const forwarded = { ...msg, id: internalId };
      const timer = setTimeout(() => {
        this.pending.delete(internalId);
        rejectRpc(new MacAppAcpError('ERR_CUA_TIMEOUT', `Computer Use MCP request timed out after ${timeoutMs} ms.`, 504));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(internalId, {
        origId,
        timer,
        resolve: resolveRpc,
        reject: rejectRpc,
      });
      this.child.stdin.write(`${JSON.stringify(forwarded)}\n`);
    });
  }

  async ensureInitialized() {
    this.spawnChild();
    if (this.initialized && this.initResult) return this.initResult;
    const resp = await this.sendRpc({
      jsonrpc: '2.0',
      id: 'internal-init',
      method: 'initialize',
      params: {
        protocolVersion: MAC_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
      },
    });
    await this.sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return resp?.result;
  }

  async sendRpc(msg, timeoutMs = this.timeoutMs) {
    if (!isPlainObject(msg) || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    this.spawnChild();

    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'notifications/initialized' && this.initialized) {
        return null;
      }
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
      return null;
    }

    if (msg.method === 'initialize') {
      if (this.initialized && this.initResult) {
        return { jsonrpc: '2.0', id: msg.id, result: this.initResult };
      }
      if (!this.initPromise) {
        this.initPromise = this.sendRawRpc(msg, timeoutMs)
          .then((resp) => {
            if (resp?.result) {
              this.initialized = true;
              this.initResult = resp.result;
            }
            return resp;
          })
          .finally(() => {
            this.initPromise = null;
          });
      }
      const resp = await this.initPromise;
      return { ...resp, id: msg.id };
    }

    const resp = await this.sendRawRpc(msg, timeoutMs);
    if (msg.method === 'tools/list' && Array.isArray(resp?.result?.tools)) {
      this.cachedTools = resp.result.tools;
    }
    return resp;
  }

  async listTools() {
    if (!this.scriptPath()) {
      return [FALLBACK_CUA_STATUS_TOOL];
    }
    if (this.cachedTools) return this.cachedTools;
    try {
      await this.ensureInitialized();
      const resp = await this.sendRpc({ jsonrpc: '2.0', id: 'internal-tools-list', method: 'tools/list', params: {} }, 15_000);
      if (Array.isArray(resp?.result?.tools)) {
        this.cachedTools = resp.result.tools;
        return this.cachedTools;
      }
    } catch (error) {
      this.log({ event: 'cua_list_tools_error', detail: String(error?.message || error) });
    }
    return [FALLBACK_CUA_STATUS_TOOL];
  }

  async callTool(name, args = {}) {
    if (!this.scriptPath()) {
      if (name === 'computer_use_status') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              installed: false,
              transport: 'unsandboxed-loopback-http',
              runtimeDir: cuaRuntimeDir(this.env),
              installCommand: `${PACKAGE_NAME} install-cua`,
              detail: `codex-computer-use-mcp is not installed yet. Run "${PACKAGE_NAME} install-cua" once to enable full Computer Use (computer_use_status, js, js_reset).`,
            }, null, 2),
          }],
        };
      }
      throw new MacAppAcpError(
        'ERR_CUA_NOT_INSTALLED',
        `Run "${PACKAGE_NAME} install-cua" to install codex-computer-use-mcp.`,
        503,
      );
    }

    await this.ensureInitialized();
    const resp = await this.sendRpc({
      jsonrpc: '2.0',
      id: 'internal-tool-call',
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (resp?.error) {
      throw new MacAppAcpError('ERR_CUA_RPC', resp.error.message || 'Computer Use tool failed.', 502);
    }
    return resp?.result ?? { content: [{ type: 'text', text: '' }] };
  }

  async close() {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Computer Use bridge shutting down.'));
    }
    this.pending.clear();
    const active = this.child;
    this.child = null;
    if (active && !active.killed) {
      await new Promise((resolveKill) => {
        const timer = setTimeout(() => {
          try { active.kill('SIGKILL'); } catch {}
          resolveKill();
        }, 1500);
        timer.unref?.();
        active.once('exit', () => {
          clearTimeout(timer);
          resolveKill();
        });
        try { active.kill('SIGTERM'); } catch { resolveKill(); }
      });
    }
  }
}
