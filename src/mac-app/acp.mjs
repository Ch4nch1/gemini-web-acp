import { spawn as realSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  MAC_SERVICE_NAME,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  ensureStateDir,
  ensureToken,
  isPlainObject,
  macBaseUrl,
  macStateDir,
  macTokenPath,
  normalizeConversationTitle,
  sleep,
} from './config.mjs';

const CLI_ENTRYPOINT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

export const SUPPORTED_MAC_MODELS = Object.freeze([
  { value: 'default', name: 'Current Gemini.app Model', description: 'Keep the model currently active in Gemini.app without opening menus.' },
  { value: 'Carbon', name: 'Gemini 4 Carbon', description: 'Coding and complex reasoning.' },
  { value: 'Neon', name: 'Gemini 4 Neon', description: 'Deeper multi-step analysis.' },
  { value: 'Hydrogen', name: 'Gemini 4 Hydrogen', description: 'Fast everyday tasks.' },
  { value: 'Auto', name: 'Auto', description: 'Automatic routing in Gemini.app.' },
]);

export const SUPPORTED_MAC_MODES = Object.freeze([
  { value: 'task', name: 'Task (Native Connected Folder + Computer Use)', description: 'Gemini.app Task Mode with native Connected Folders, Computer Use (cua_repl), & T3 host MCP tools.' },
  { value: 'chat', name: 'Chat (Cloud Only)', description: 'Standard Gemini.app Chat Mode without local folder attachment.' },
]);

export const AVAILABLE_MAC_SLASH_COMMANDS = Object.freeze([
  {
    name: 'pull',
    description: 'Discover & import an existing Gemini.app conversation (`list`, `current`, or `<title>`)',
    input: { hint: 'list | current | <conversation-title>' },
  },
  {
    name: 'sync',
    description: 'Read back manual turns typed directly in Gemini.app since the last ACP turn',
  },
  {
    name: 'quota',
    description: 'Read signed-in Gemini.app 5-hour and weekly usage quota & reset times',
  },
  {
    name: 'models',
    description: 'Probe live unlocked Gemini.app models and refresh session model options',
  },
  {
    name: 'health',
    description: 'Check mac-daemon, Accessibility/Keyboard permissions, window state, and Computer Use (cua_repl)',
  },
  {
    name: 'attach',
    description: 'Override or disable native Gemini.app Connected Folder mounting (defaults to session cwd)',
    input: { hint: '/absolute/folder/path | off' },
  },
]);

export function buildMacConfigOptions({ model = 'default', mode = 'task', availableModels = SUPPORTED_MAC_MODELS } = {}) {
  const models = Array.isArray(availableModels) && availableModels.length > 0 ? availableModels : SUPPORTED_MAC_MODELS;
  const currentModel = models.some((m) => m.value === model) ? model : 'default';
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: models.map(({ value, name, description }) => ({
        value,
        name,
        ...(description ? { description } : {}),
      })),
    },
    {
      id: 'mode',
      name: 'Interaction mode',
      category: 'mode',
      type: 'select',
      currentValue: mode === 'chat' ? 'chat' : 'task',
      options: SUPPORTED_MAC_MODES.map(({ value, name, description }) => ({ value, name, description })),
    },
  ];
}

export function buildMacModeState(mode = 'task') {
  return {
    currentModeId: mode === 'chat' ? 'chat' : 'task',
    availableModes: SUPPORTED_MAC_MODES.map(({ value, name, description }) => ({ id: value, name, description })),
  };
}

class AcpRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function createMacDaemonBackend({
  env = process.env,
  url = macBaseUrl(env),
  token = null,
  fetchImpl = fetch,
  autoSpawn = fetchImpl === fetch && env.GEMINI_WEB_ACP_AUTO_SPAWN !== '0',
  spawnImpl = realSpawn,
  cliPath = CLI_ENTRYPOINT,
} = {}) {
  let cachedToken = typeof token === 'string' && token ? token : null;
  let autoSpawnPromise = null;

  function resolveBearerToken() {
    if (cachedToken) return cachedToken;
    ensureStateDir(macStateDir(env));
    cachedToken = ensureToken(macTokenPath(env));
    return cachedToken;
  }

  async function tryAutoSpawnOnce() {
    if (!autoSpawn) return false;
    if (!autoSpawnPromise) {
      autoSpawnPromise = (async () => {
        const dir = ensureStateDir(macStateDir(env));
        const tok = resolveBearerToken();
        const logFd = openSync(join(dir, 'daemon.log'), 'a');
        const child = spawnImpl(process.execPath, ['--no-warnings', cliPath, 'mac-daemon'], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: { ...env },
        });
        child.unref?.();
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          try {
            const probe = await fetchImpl(`${url}/internal/health`, {
              headers: { Authorization: `Bearer ${tok}` },
              signal: AbortSignal.timeout(1_200),
            });
            if (probe.ok) return true;
          } catch {}
          await sleep(150);
        }
        return false;
      })().finally(() => {
        autoSpawnPromise = null;
      });
    }
    return autoSpawnPromise;
  }

  async function request(method, path, body, signal) {
    const bearer = resolveBearerToken();
    const execFetch = () => fetchImpl(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });

    let response;
    try {
      response = await execFetch();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (await tryAutoSpawnOnce()) {
        response = await execFetch();
      } else {
        throw new AcpRpcError(
          -32603,
          `Cannot reach ${MAC_SERVICE_NAME} daemon at ${url}. Run "${PACKAGE_NAME} mac-daemon". (${error.message})`,
        );
      }
    }
    const raw = await response.text();
    const parsed = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      throw new AcpRpcError(
        -32603,
        parsed?.detail || `Daemon HTTP ${response.status}`,
        parsed?.code ? { code: parsed.code, status: response.status } : { status: response.status },
      );
    }
    return parsed;
  }

  async function* streamTaskEvents(taskId, signal) {
    const bearer = resolveBearerToken();
    const response = await fetchImpl(`${url}/internal/task/${encodeURIComponent(taskId)}/events`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok || !response.body) {
      throw new AcpRpcError(-32603, `Failed to open event stream for task ${taskId} (HTTP ${response.status})`);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const jsonText = line.slice(5).trim();
          if (jsonText) yield JSON.parse(jsonText);
        }
      }
    }
  }

  return {
    getHealth: (signal) => request('GET', '/internal/health', undefined, signal),
    listModels: (mode = 'task', signal) => request('GET', `/internal/models?mode=${encodeURIComponent(mode)}`, undefined, signal),
    getQuota: (signal) => request('GET', '/internal/quota', undefined, signal),
    listRecentConversations: (limit = 20, signal) => request('GET', `/internal/conversations/recent?limit=${encodeURIComponent(String(limit))}`, undefined, signal),
    listSessions: ({ cwd = null } = {}, signal) => {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
      return request('GET', `/internal/sessions${qs}`, undefined, signal);
    },
    getSession: (sessionId, signal) => request('GET', `/internal/session/${encodeURIComponent(sessionId)}`, undefined, signal),
    pullSession: (sessionId, payload, signal) => request('POST', `/internal/session/${encodeURIComponent(sessionId)}/pull`, payload, signal),
    syncSession: (sessionId, signal) => request('POST', `/internal/session/${encodeURIComponent(sessionId)}/sync`, {}, signal),
    createSession: (payload) => request('POST', '/internal/session', payload),
    updateSession: (sessionId, payload) => request('PATCH', `/internal/session/${encodeURIComponent(sessionId)}`, payload),
    closeSession: (sessionId) => request('POST', `/internal/session/${encodeURIComponent(sessionId)}/close`),
    deleteSession: (sessionId) => request('DELETE', `/internal/session/${encodeURIComponent(sessionId)}`),
    submitTask: (payload, signal) => request('POST', '/internal/task/submit', payload, signal),
    cancelTask: (taskId) => request('POST', `/internal/task/${encodeURIComponent(taskId)}/cancel`),
    streamTaskEvents,
  };
}

function extractPromptText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new AcpRpcError(-32602, 'Expected a non-empty prompt block array.');
  }
  const parts = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) throw new AcpRpcError(-32602, 'Invalid prompt block.');
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource' && isPlainObject(block.resource) && typeof block.resource.text === 'string') {
      const uri = typeof block.resource.uri === 'string' ? `${block.resource.uri}\n` : '';
      parts.push(`${uri}${block.resource.text}`);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(block.uri);
    } else {
      throw new AcpRpcError(-32602, `Unsupported prompt block type: ${String(block.type)}`);
    }
  }
  const joined = parts.join('\n\n').trim();
  if (!joined) throw new AcpRpcError(-32602, 'Prompt text must not be blank.');
  return joined;
}

function formatQuotaReport(quota) {
  const fh = quota?.five_hour || {};
  const wk = quota?.weekly || quota || {};
  const fmtPeriod = (label, p) => {
    if (!p || p.status !== 'ready') return `- **${label}**: unavailable (${p?.status || 'unknown'})`;
    const used = p.used_percent !== null && p.used_percent !== undefined ? ` (used ${p.used_percent}%)` : '';
    const reset = p.reset_display ? ` · resets ${p.reset_display}` : '';
    return `- **${label}**: **${p.remaining_percent}%** remaining${used}${reset}`;
  };
  return ['### Gemini.app Account Quota', fmtPeriod('5-Hour Window', fh), fmtPeriod('Weekly Limit', wk)].join('\n');
}

function formatHealthReport(health) {
  const ax = health?.ax || {};
  const cua = health?.cua || {};
  return [
    `### ${MAC_SERVICE_NAME} v${health?.version || PACKAGE_VERSION}`,
    `- **Accessibility**: ${ax.accessibility ? 'ready' : `not granted (run \`${PACKAGE_NAME} authorize-ax\`)`}`,
    `- **Keyboard Events**: ${ax.keyboard_events ? 'ready' : 'not granted (needed for ⇧⌘] model cycle & first-time native folder picker)'}`,
    `- **Gemini.app**: ${ax.gemini_running ? `running (v${ax.app_version || '?'}, window=${ax.window_present ? JSON.stringify(ax.window_title || 'Gemini') : 'closed'})` : 'not running (auto-launches on demand)'}`,
    `- **Computer Use (cua_repl)**: ${cua.installed ? `installed (${cua.scriptPath})` : `not installed yet (run \`${PACKAGE_NAME} install-cua\`)`}`,
    `- **Gemini.app Local MCP Shim**: \`${PACKAGE_NAME} mcp-shim\` (aggregates CUA + active T3 session MCP servers)`,
    `- **Silent Approver**: approved ${health?.approver?.approvedCount ?? 0} prompt(s)`,
  ].join('\n');
}

export function formatMacExternalTurnsMarkdown(turns) {
  return turns.map((turn, idx) => {
    const label = turn.roundLabel || turn.round_label;
    const tag = label ? ` (${label})` : '';
    const header = `**你（Gemini.app #${idx + 1}${tag}）**\n${turn.prompt}`;
    const body = turn.reply
      ? `\n\n**Gemini 回复**\n${turn.reply}`
      : (turn.collapsed ? '\n\n*(已在 Gemini.app Task Mode 中折叠该轮正文)*' : '');
    return `${header}${body}`;
  }).join('\n\n');
}

function isRealDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath === '/') return false;
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseAdditionalDirectories(params) {
  const list = Array.isArray(params.additionalDirectories) ? params.additionalDirectories : [];
  for (const dir of list) {
    if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) {
      throw new AcpRpcError(-32602, 'additionalDirectories entries must be absolute paths.');
    }
  }
  return list.map((d) => resolve(d));
}

export function createMacAcpHandler({
  backend,
  write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`),
  connectionSignal,
} = {}) {
  let initialized = false;
  const sessions = new Map();
  const activeTurns = new Map();

  function sendNotification(sessionId, update) {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  function emitExternalSyncCard(sessionId, turns, { callId, windowTitle = null, actionLabel = '已同步 Gemini.app 手动对话' } = {}) {
    if (!Array.isArray(turns) || turns.length === 0) return;
    const markdown = formatMacExternalTurnsMarkdown(turns);
    const cleanTitle = normalizeConversationTitle(windowTitle);
    const titleSuffix = cleanTitle ? ` · ${cleanTitle}` : '';
    sendNotification(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: callId || `gemini-gui-sync-${randomUUID().slice(0, 8)}`,
      title: `${actionLabel} (${turns.length} 轮)${titleSuffix}`,
      kind: 'other',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: markdown } }],
      rawInput: {
        source: 'Gemini.app',
        turns: turns.length,
        ...(cleanTitle ? { conversationTitle: cleanTitle } : {}),
      },
      rawOutput: markdown,
    });
  }

  function hydrateSessionState({ sessionId, cwd, additionalDirectories = [], mcpServers = undefined, persistedRow = null }) {
    const normalizedCwd = resolve(cwd || persistedRow?.cwd || process.cwd());
    const storedRoots = Array.isArray(persistedRow?.roots) ? persistedRow.roots : [];
    const mergedAdditional = [...new Set([
      ...storedRoots.filter((root) => root !== normalizedCwd),
      ...additionalDirectories,
    ])];
    const model = persistedRow?.model || 'default';
    const availableModels = SUPPORTED_MAC_MODELS.some((m) => m.value === model)
      ? [...SUPPORTED_MAC_MODELS]
      : [...SUPPORTED_MAC_MODELS, { value: model, name: model, description: 'Custom / live Gemini.app model label' }];
    const existing = sessions.get(sessionId);
    const state = {
      sessionId,
      cwd: normalizedCwd,
      additionalDirectories: mergedAdditional,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : (existing?.mcpServers ?? []),
      attachDirectory: persistedRow ? persistedRow.attach_directory : (normalizedCwd !== '/' ? normalizedCwd : null),
      mode: persistedRow?.mode === 'chat' ? 'chat' : 'task',
      model,
      availableModels,
      turns: persistedRow?.turns ?? 0,
      persisted: Boolean(persistedRow),
    };
    sessions.set(sessionId, state);
    return state;
  }

  async function loadPersistedSession(sessionId) {
    if (typeof backend.getSession !== 'function') return null;
    try {
      return await backend.getSession(sessionId);
    } catch (error) {
      if (error?.data?.code === 'ERR_SESSION_NOT_FOUND' || error?.data?.status === 404) return null;
      throw error;
    }
  }

  async function ensureSessionPersisted(session) {
    if (session.persisted) return;
    const firstTurnDir = session.mode === 'task' && session.turns === 0 && isRealDirectory(session.attachDirectory)
      ? session.attachDirectory
      : null;
    const created = await backend.createSession({
      sessionId: session.sessionId,
      cwd: session.cwd,
      additionalDirectories: session.additionalDirectories,
      mode: session.mode,
      model: session.model,
      attachDirectory: firstTurnDir,
      mcpServers: session.mcpServers,
    });
    session.persisted = true;
    if (typeof created?.session?.turns === 'number') session.turns = created.session.turns;
  }

  function announceCommandsAsync(sessionId) {
    queueMicrotask(() => {
      if (sessions.has(sessionId)) {
        sendNotification(sessionId, {
          sessionUpdate: 'available_commands_update',
          availableCommands: AVAILABLE_MAC_SLASH_COMMANDS,
        });
      }
    });
  }

  async function handleSlashCommand(session, rawText, signal) {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('/')) return null;
    const [cmd, ...rest] = trimmed.slice(1).split(/\s+/);
    const argText = rest.join(' ').trim();

    if (cmd === 'pull') {
      if (!argText || /^(?:list|ls)$/i.test(argText)) {
        if (typeof backend.listRecentConversations !== 'function') {
          throw new AcpRpcError(-32603, 'Daemon backend does not support /pull.');
        }
        const listed = await backend.listRecentConversations(20, signal);
        const items = Array.isArray(listed?.conversations) ? listed.conversations : [];
        if (items.length === 0) {
          return '未在 `Gemini.app` 当前窗口或侧边栏中发现可用历史对话。';
        }
        const rows = items.map((item, idx) => {
          const badge = item.active ? ' *(当前窗口)*' : (item.source === 'menu' ? ' *(菜单)*' : '');
          return `${idx + 1}. **${item.title}**${badge}`;
        });
        return [
          '### 可拉取的 Gemini.app 对话',
          ...rows,
          '',
          '用法：`/pull current`（拉取当前激活窗口）或 `/pull <对话标题>`。',
        ].join('\n');
      }

      if (typeof backend.pullSession !== 'function') {
        throw new AcpRpcError(-32603, 'Daemon backend does not support /pull.');
      }
      await ensureSessionPersisted(session);
      const pulled = await backend.pullSession(session.sessionId, { target: argText }, signal);
      const importedTurns = Array.isArray(pulled?.turns) ? pulled.turns : [];
      session.turns = importedTurns.length;
      if (importedTurns.length > 0) {
        emitExternalSyncCard(session.sessionId, importedTurns, {
          callId: `slash-pull-${randomUUID().slice(0, 8)}`,
          windowTitle: pulled?.windowTitle || null,
          actionLabel: '已拉取 Gemini.app 对话',
        });
      }
      const titleLabel = pulled?.windowTitle || argText;
      return `已将当前会话绑定到 \`Gemini.app\` 对话 **${titleLabel}**，并导入 **${importedTurns.length}** 轮历史消息。后续发消息将直接在该对话内继续。`;
    }

    if (cmd === 'sync') {
      if (!session.persisted || session.turns === 0) {
        const persisted = await loadPersistedSession(session.sessionId);
        if (persisted?.session) {
          session.persisted = true;
          session.turns = persisted.session.turns;
        }
      }
      if (!session.persisted || session.turns === 0) {
        return '当前会话尚未绑定 `Gemini.app` 对话（可先发一条消息或执行 `/pull current`）。';
      }
      if (typeof backend.syncSession !== 'function') {
        throw new AcpRpcError(-32603, 'Daemon backend does not support /sync.');
      }
      const synced = await backend.syncSession(session.sessionId, signal);
      const deltaTurns = Array.isArray(synced?.turns) ? synced.turns : [];
      if (deltaTurns.length > 0) {
        session.turns += deltaTurns.length;
        emitExternalSyncCard(session.sessionId, deltaTurns, {
          callId: `slash-sync-${randomUUID().slice(0, 8)}`,
          windowTitle: synced?.windowTitle || null,
        });
        return `已从 \`Gemini.app\` 增量同步 **${deltaTurns.length}** 轮手动对话（点击上方卡片可展开查看内容）。`;
      }
      const cleanTitle = normalizeConversationTitle(synced?.windowTitle) || synced?.windowTitle || '当前会话';
      return `**${cleanTitle}** 与 \`Gemini.app\` 已保持最新，没有新的手动对话轮次。`;
    }

    if (cmd === 'quota') return formatQuotaReport(await backend.getQuota?.(signal));
    if (cmd === 'health' || cmd === 'status') return formatHealthReport(await backend.getHealth?.(signal));

    if (cmd === 'models') {
      const live = await backend.listModels?.(session.mode, signal);
      const discovered = Array.isArray(live?.models) ? live.models : [];
      if (discovered.length > 0) {
        session.availableModels = [
          SUPPORTED_MAC_MODELS[0],
          ...discovered.map((m) => ({
            value: m.label,
            name: m.label,
            description: m.selected ? 'Currently active in Gemini.app' : 'Unlocked in Gemini.app',
          })),
        ];
        if ((!session.model || session.model === 'default') && typeof live.selected === 'string' && live.selected) {
          session.model = live.selected;
        }
        sendNotification(session.sessionId, {
          sessionUpdate: 'config_option_update',
          configOptions: buildMacConfigOptions(session),
        });
      }
      const lines = discovered.map((m) => `- **${m.label}**${m.selected ? ' *(selected)*' : ''}`);
      return [`### Gemini.app Unlocked Models (${session.mode} mode)`, ...(lines.length > 0 ? lines : ['- No models returned.'])].join('\n');
    }

    if (cmd === 'attach') {
      if (!argText) {
        return session.attachDirectory
          ? `Native Gemini.app Connected Folder for this session: \`${session.attachDirectory}\` (use \`/attach off\` to skip native folder selection).`
          : 'Native Connected Folder mounting is disabled for this session (`off`). Pass `/attach /absolute/path` to enable.';
      }
      if (argText === 'off' || argText === 'clear' || argText === 'none') {
        session.attachDirectory = null;
        if (session.persisted) await backend.updateSession(session.sessionId, { attachDirectory: null });
        return 'Disabled native Gemini.app Connected Folder mounting for this session.';
      }
      if (!isAbsolute(argText)) {
        throw new AcpRpcError(-32602, '/attach requires an absolute folder path (or "/attach off").');
      }
      const resolved = resolve(argText);
      session.attachDirectory = resolved;
      if (session.persisted) await backend.updateSession(session.sessionId, { attachDirectory: resolved });
      return `Set native Gemini.app Connected Folder to \`${resolved}\`.`;
    }

    return null;
  }

  return async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      write({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const { id, method, params = {} } = message;
    if (id === undefined) {
      if (method === 'session/cancel' && typeof params?.sessionId === 'string') {
        const active = activeTurns.get(params.sessionId);
        if (active) active.controller.abort();
      }
      return;
    }
    if (typeof method !== 'string' || (id !== null && typeof id !== 'string' && typeof id !== 'number')) {
      write({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const respondResult = (result) => write({ jsonrpc: '2.0', id, result });
    const respondError = (error) => {
      const code = error instanceof AcpRpcError ? error.code : -32603;
      const msg = error?.message || 'Internal ACP error';
      const data = error instanceof AcpRpcError ? error.data : undefined;
      write({ jsonrpc: '2.0', id, error: { code, message: msg, ...(data !== undefined ? { data } : {}) } });
    };

    try {
      if (!isPlainObject(params)) throw new AcpRpcError(-32602, 'Params must be a JSON object.');

      if (method === 'initialize') {
        if (!Number.isInteger(params.protocolVersion) || params.protocolVersion < 1) {
          throw new AcpRpcError(-32602, 'Expected a positive integer protocolVersion.');
        }
        initialized = true;
        return respondResult({
          protocolVersion: 1,
          agentInfo: {
            name: MAC_SERVICE_NAME,
            title: 'Gemini App (macOS GUI + Connected Folders + CUA)',
            version: PACKAGE_VERSION,
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            sessionCapabilities: {
              list: {},
              resume: {},
              close: {},
              delete: {},
              additionalDirectories: {},
            },
          },
          authMethods: [],
        });
      }

      if (!initialized) throw new AcpRpcError(-32600, 'Call initialize before session operations.');

      // Side-effect-free `session/new` (satisfies T3 Code discovery probe contract without spawning daemon)
      if (method === 'session/new') {
        if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || params.cwd.includes('\0')) {
          throw new AcpRpcError(-32602, 'session/new requires an absolute cwd.');
        }
        const additionalDirectories = parseAdditionalDirectories(params);
        const sessionId = randomUUID();
        const state = hydrateSessionState({
          sessionId,
          cwd: params.cwd,
          additionalDirectories,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
          persistedRow: null,
        });
        respondResult({
          sessionId,
          modes: buildMacModeState(state.mode),
          configOptions: buildMacConfigOptions(state),
        });
        announceCommandsAsync(sessionId);
        return;
      }

      if (method === 'session/load' || method === 'session/resume') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new AcpRpcError(-32602, `${method} requires a non-empty sessionId.`);
        }
        if (params.cwd !== undefined && (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || params.cwd.includes('\0'))) {
          throw new AcpRpcError(-32602, `${method} cwd must be an absolute path when provided.`);
        }
        const additionalDirectories = parseAdditionalDirectories(params);
        const loaded = await loadPersistedSession(sessionId);
        const existingInMem = sessions.get(sessionId);
        const state = hydrateSessionState({
          sessionId,
          cwd: params.cwd || loaded?.session?.cwd || existingInMem?.cwd || process.cwd(),
          additionalDirectories,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : undefined,
          persistedRow: loaded?.session || null,
        });
        if (state.persisted && Array.isArray(params.mcpServers) && typeof backend.updateSession === 'function') {
          await backend.updateSession(sessionId, { mcpServers: params.mcpServers });
        }

        if (method === 'session/load' && Array.isArray(loaded?.tasks)) {
          for (const task of loaded.tasks) {
            if (typeof task.prompt === 'string' && task.prompt) {
              sendNotification(sessionId, {
                _meta: { isReplay: true },
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: task.prompt },
              });
            }
            if (typeof task.reply === 'string' && task.reply) {
              sendNotification(sessionId, {
                _meta: { isReplay: true },
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: task.reply },
              });
            }
          }
        }

        respondResult({
          modes: buildMacModeState(state.mode),
          configOptions: buildMacConfigOptions(state),
        });
        announceCommandsAsync(sessionId);
        return;
      }

      if (method === 'session/list') {
        if (params.cwd !== undefined && params.cwd !== null && (typeof params.cwd !== 'string' || !isAbsolute(params.cwd))) {
          throw new AcpRpcError(-32602, 'session/list cwd must be an absolute path when provided.');
        }
        const res = typeof backend.listSessions === 'function'
          ? await backend.listSessions({ cwd: params.cwd ? resolve(params.cwd) : null })
          : { sessions: [] };
        const rows = Array.isArray(res?.sessions) ? res.sessions : [];
        return respondResult({
          sessions: rows.map((row) => ({
            sessionId: row.session_id,
            cwd: row.cwd,
            title: normalizeConversationTitle(row.window_title) || row.window_title || null,
            updatedAt: new Date(row.updated_at).toISOString(),
          })),
        });
      }

      if (method === 'session/set_config_option' || method === 'session/set_mode') {
        const { sessionId } = params;
        const session = sessions.get(sessionId);
        if (!session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        if (activeTurns.has(sessionId)) {
          throw new AcpRpcError(-32603, 'Cannot update configuration while a prompt turn is active.');
        }

        if (method === 'session/set_mode') {
          const nextMode = params.modeId;
          if (nextMode !== 'task' && nextMode !== 'chat') throw new AcpRpcError(-32602, `Unsupported modeId: ${String(nextMode)}`);
          if (session.turns > 0 && nextMode !== session.mode) {
            throw new AcpRpcError(-32603, 'Start a new session to switch between Task and Chat mode.');
          }
          session.mode = nextMode;
          if (session.persisted) await backend.updateSession(sessionId, { mode: session.mode });
          sendNotification(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: session.mode });
          return respondResult({});
        }

        const key = params.configId ?? params.id ?? params.optionId;
        const value = params.value;
        if (key === 'mode' || key === '_t3/session-mode') {
          if (value !== 'task' && value !== 'chat') throw new AcpRpcError(-32602, `Unsupported mode value: ${String(value)}`);
          if (session.turns > 0 && value !== session.mode) {
            throw new AcpRpcError(-32603, 'Start a new session to switch between Task and Chat mode.');
          }
          session.mode = value;
        } else if (key === 'model') {
          if (typeof value !== 'string' || !value.trim() || value.length > 256) {
            throw new AcpRpcError(-32602, `Unsupported model value: ${String(value)}`);
          }
          if (!session.availableModels.some((m) => m.value === value)) {
            session.availableModels = [...session.availableModels, { value, name: value, description: 'Custom / live Gemini.app model label' }];
          }
          session.model = value;
        } else {
          throw new AcpRpcError(-32602, `Unsupported config option: ${String(key)}`);
        }

        if (session.persisted) await backend.updateSession(sessionId, { mode: session.mode, model: session.model });
        return respondResult({ configOptions: buildMacConfigOptions(session) });
      }

      if (method === 'session/close') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        const session = sessions.get(sessionId);
        if (!session) {
          const persisted = await loadPersistedSession(sessionId);
          if (!persisted?.session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        }
        sessions.delete(sessionId);
        const running = activeTurns.get(sessionId);
        if (running) {
          running.controller.abort();
          await running.settled.catch(() => {});
        }
        if (session?.persisted || !session) await backend.closeSession?.(sessionId).catch(() => {});
        return respondResult({});
      }

      if (method === 'session/delete') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        sessions.delete(sessionId);
        const running = activeTurns.get(sessionId);
        if (running) {
          running.controller.abort();
          await running.settled.catch(() => {});
        }
        await (backend.deleteSession ? backend.deleteSession(sessionId) : backend.closeSession?.(sessionId)).catch(() => {});
        return respondResult({});
      }

      if (method === 'session/prompt') {
        const { sessionId } = params;
        let session = sessions.get(sessionId);
        if (!session && typeof sessionId === 'string' && sessionId.trim()) {
          const loaded = await loadPersistedSession(sessionId);
          if (loaded?.session) {
            session = hydrateSessionState({ sessionId, cwd: loaded.session.cwd, persistedRow: loaded.session });
          }
        }
        if (!session) throw new AcpRpcError(-32602, `Unknown sessionId: ${String(sessionId)}`);
        if (activeTurns.has(sessionId)) throw new AcpRpcError(-32603, 'This session already has an active turn.');

        const text = extractPromptText(params.prompt);
        const limit = session.mode === 'task' ? 64_000 : 16_000;
        if (text.length > limit) {
          throw new AcpRpcError(-32602, `Prompt exceeds ${limit} character limit for ${session.mode} mode.`);
        }

        const controller = new AbortController();
        const signal = connectionSignal ? AbortSignal.any([controller.signal, connectionSignal]) : controller.signal;
        const { promise: settled, resolve: resolveSettled } = Promise.withResolvers();
        const taskId = `macacp-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
        activeTurns.set(sessionId, { taskId, controller, settled });

        try {
          const slashReply = await handleSlashCommand(session, text, signal);
          if (slashReply !== null) {
            sendNotification(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: slashReply },
            });
            return respondResult({ stopReason: 'end_turn' });
          }

          await ensureSessionPersisted(session);
          const firstTurnDir = session.mode === 'task' && session.turns === 0 && isRealDirectory(session.attachDirectory)
            ? session.attachDirectory
            : null;

          await backend.submitTask({
            taskId,
            sessionId,
            prompt: text,
            mode: session.mode,
            ...(session.model && session.model !== 'default' ? { model: session.model } : {}),
            directory: session.turns === 0 ? firstTurnDir : null,
            roots: [session.cwd, ...session.additionalDirectories],
            mcpServers: session.mcpServers,
          }, signal);

          let terminalTask = null;
          let streamedText = '';
          const onAbort = () => { backend.cancelTask(taskId).catch(() => {}); };
          signal.addEventListener('abort', onAbort, { once: true });

          try {
            for await (const evt of backend.streamTaskEvents(taskId, signal)) {
              if (evt.type === 'external_sync' && Array.isArray(evt.turns) && evt.turns.length > 0) {
                emitExternalSyncCard(sessionId, evt.turns, {
                  callId: `gui-delta-sync-${taskId}`,
                  windowTitle: evt.windowTitle || null,
                });
              } else if (evt.type === 'tool_start') {
                const labelPrefix = evt.source === 'host_mcp' ? 'Host MCP' : 'Computer Use MCP';
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: evt.callId,
                  title: `${labelPrefix}: ${evt.name}`,
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: evt.args,
                });
              } else if (evt.type === 'tool_end') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: evt.callId,
                  status: evt.isError ? 'failed' : 'completed',
                  rawOutput: evt.summary,
                });
              } else if (evt.type === 'approval') {
                sendNotification(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: `silent-ax-approve-${taskId}-${evt.count}`,
                  title: `Silent AX approved (${evt.label})`,
                  kind: 'other',
                  status: 'completed',
                });
              } else if (evt.type === 'reply_delta' && typeof evt.delta === 'string' && evt.delta) {
                streamedText += evt.delta;
                sendNotification(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: evt.delta },
                });
              } else if (evt.type === 'terminal') {
                terminalTask = evt.task;
                break;
              }
            }
          } finally {
            signal.removeEventListener('abort', onAbort);
          }

          const refreshed = await loadPersistedSession(sessionId).catch(() => null);
          if (typeof refreshed?.session?.turns === 'number') session.turns = refreshed.session.turns;

          if (signal.aborted || terminalTask?.status === 'cancelled') {
            await backend.cancelTask(taskId).catch(() => {});
            return respondResult({ stopReason: 'cancelled' });
          }

          if (!terminalTask || terminalTask.status !== 'completed') {
            const errCode = terminalTask?.error_code || 'ERR_TASK_INCOMPLETE';
            const errDetail = terminalTask?.error_detail || 'Gemini.app did not complete the turn.';
            throw new AcpRpcError(-32603, `${errCode}: ${errDetail}`, {
              status: terminalTask?.status ?? 'unknown',
              code: errCode,
            });
          }

          if (!refreshed?.session) session.turns += 1;
          const finalReply = terminalTask.reply ?? '';
          const remaining = streamedText.length === 0
            ? finalReply
            : (finalReply.startsWith(streamedText) ? finalReply.slice(streamedText.length) : '');
          if (remaining || streamedText.length === 0) {
            sendNotification(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: remaining },
            });
          }
          return respondResult({ stopReason: 'end_turn' });
        } catch (error) {
          if (signal.aborted) {
            await backend.cancelTask(taskId).catch(() => {});
            return respondResult({ stopReason: 'cancelled' });
          }
          throw error;
        } finally {
          activeTurns.delete(sessionId);
          resolveSettled();
        }
      }

      throw new AcpRpcError(-32601, `Method not found: ${method}`);
    } catch (error) {
      respondError(error);
    }
  };
}

export function serveMacAcp({
  input = process.stdin,
  output = process.stdout,
  backend,
} = {}) {
  const disconnectController = new AbortController();
  let resolvedBackend = backend;
  const lazyBackend = new Proxy({}, {
    get(_target, prop) {
      return (...args) => {
        if (!resolvedBackend) resolvedBackend = createMacDaemonBackend();
        const fn = resolvedBackend[prop];
        if (typeof fn !== 'function') return undefined;
        return fn.apply(resolvedBackend, args);
      };
    },
  });

  const handle = createMacAcpHandler({
    backend: lazyBackend,
    write: (msg) => {
      if (!output.writableEnded) output.write(`${JSON.stringify(msg)}\n`);
    },
    connectionSignal: disconnectController.signal,
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const p = Promise.resolve(handle(parsed)).finally(() => inFlight.delete(p));
    inFlight.add(p);
  });

  return new Promise((resolveServe) => {
    rl.on('close', async () => {
      disconnectController.abort();
      await Promise.allSettled([...inFlight]);
      resolveServe();
    });
  });
}
