import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isAllowedLoopbackOrigin } from '../constants.mjs';
import { createAxClient } from './ax.mjs';
import {
  MAC_MCP_PROTOCOL_VERSION,
  MAC_SERVICE_NAME,
  MacAppAcpError,
  PACKAGE_VERSION,
  ensureStateDir,
  ensureToken,
  isPlainObject,
  macBaseUrl,
  macDbPath,
  macPort as resolveMacPort,
  macStateDir,
  macTokenPath,
  readUpstreamsLock,
} from './config.mjs';
import { MacTaskCoordinator, SilentApprover } from './coordinator.mjs';
import { CuaMcpBridge } from './cua-proxy.mjs';
import { MacTaskStore, TERMINAL_STATUSES } from './store.mjs';

const BODY_LIMIT_BYTES = 4 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        rejectBody(new MacAppAcpError('ERR_BODY_TOO_LARGE', 'Request body exceeds 4 MiB.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(payload));
}

function sendError(res, error) {
  const isSyntax = error instanceof SyntaxError;
  const status = error instanceof MacAppAcpError ? error.status : (isSyntax ? 400 : 500);
  const code = error instanceof MacAppAcpError ? error.code : (isSyntax ? 'ERR_INVALID_JSON' : 'ERR_INTERNAL');
  const detail = error instanceof MacAppAcpError ? error.detail : String(error?.message || error);
  sendJson(res, status, { ok: false, code, detail });
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function createMacDaemonServer({
  host = '127.0.0.1',
  port = 0,
  token,
  store,
  coordinator,
  approver,
  ax,
  cua = new CuaMcpBridge(),
  upstreams = readUpstreamsLock(),
  onShutdown = null,
  log = () => {},
  now = () => Date.now(),
}) {
  const mcpSessions = new Map();
  const deletedMcpSessions = new Set();
  const sseClients = new Set();

  function broadcastSse(msg) {
    const frame = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const res of [...sseClients]) {
      if (!res.writableEnded) {
        try { res.write(frame); } catch { sseClients.delete(res); }
      } else {
        sseClients.delete(res);
      }
    }
  }

  function broadcastToolsListChanged() {
    broadcastSse({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} });
  }

  const prevOnToolsChanged = coordinator.onToolsChanged;
  coordinator.onToolsChanged = () => {
    prevOnToolsChanged?.();
    broadcastToolsListChanged();
  };
  cua.notifications?.on('notification', broadcastSse);

  function authorized(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  function mcpSessionFor(req) {
    const incoming = req.headers['mcp-session-id'];
    const sessionId = typeof incoming === 'string' && incoming.trim() ? incoming.trim() : null;
    if (sessionId && mcpSessions.has(sessionId)) return sessionId;
    const next = sessionId || randomUUID();
    mcpSessions.set(next, { createdAt: now(), sseClients: new Set() });
    return next;
  }

  function openSse(req, res, headers = {}, registerBroadcast = true) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...headers,
    });
    res.write(': connected\n\n');
    if (registerBroadcast) sseClients.add(res);
    const keepalive = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(keepalive);
        return;
      }
      try { res.write(': keepalive\n\n'); } catch { clearInterval(keepalive); }
    }, 20_000);
    keepalive.unref?.();
    req.on('close', () => {
      clearInterval(keepalive);
      sseClients.delete(res);
    });
    return () => {
      clearInterval(keepalive);
      sseClients.delete(res);
      if (!res.writableEnded) res.end();
    };
  }

  async function listAggregatedMcpTools() {
    const [cuaTools, hostTools] = await Promise.all([
      cua.listTools(),
      coordinator.listActiveSessionMcpTools(),
    ]);
    const seen = new Set();
    const merged = [];
    for (const tool of [...cuaTools, ...hostTools]) {
      if (!tool?.name || seen.has(tool.name)) continue;
      seen.add(tool.name);
      merged.push({
        name: tool.name,
        description: tool.description || '',
        inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
        ...(isPlainObject(tool.annotations) ? { annotations: tool.annotations } : {}),
      });
    }
    return merged;
  }

  async function handlePostMcp(req, res) {
    const incomingSessionId = req.headers['mcp-session-id'];
    if (typeof incomingSessionId === 'string' && deletedMcpSessions.has(incomingSessionId)) {
      sendJson(res, 404, jsonRpcError(null, -32001, 'Session not found'));
      return;
    }

    const raw = await readBody(req);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: Invalid JSON'));
      return;
    }

    const isBatch = Array.isArray(parsed);
    const messages = isBatch ? parsed : [parsed];
    const hasInit = messages.some((m) => isPlainObject(m) && m.method === 'initialize');

    let sessionId = typeof incomingSessionId === 'string' && incomingSessionId.trim() ? incomingSessionId.trim() : null;
    if (hasInit) {
      sessionId = randomUUID();
      mcpSessions.set(sessionId, { createdAt: now(), sseClients: new Set() });
    } else if (sessionId && !mcpSessions.has(sessionId)) {
      mcpSessions.set(sessionId, { createdAt: now(), sseClients: new Set() });
    } else if (!sessionId) {
      sessionId = mcpSessionFor(req);
    }

    const responses = [];
    for (const msg of messages) {
      if (!isPlainObject(msg) || typeof msg.method !== 'string') {
        responses.push(jsonRpcError(msg?.id, -32600, 'Invalid Request'));
        continue;
      }

      if (msg.method === 'initialize') {
        if (cua.scriptPath()) {
          await cua.ensureInitialized().catch(() => {});
        }
        responses.push(jsonRpcResult(msg.id, {
          protocolVersion: MAC_MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: `${MAC_SERVICE_NAME}-gateway`, version: PACKAGE_VERSION },
          instructions: 'Unified macOS Gemini.app gateway: Computer Use (cua_repl) + active T3 Code session MCP tools.',
        }));
        continue;
      }

      if (msg.method.startsWith('notifications/')) continue;

      if (msg.method === 'ping') {
        responses.push(jsonRpcResult(msg.id, {}));
        continue;
      }

      if (msg.method === 'tools/list') {
        responses.push(jsonRpcResult(msg.id, { tools: await listAggregatedMcpTools() }));
        continue;
      }

      const isToolCall = msg.method === 'tools/call';
      const callId = isToolCall ? randomUUID() : null;
      const toolName = isToolCall && typeof msg.params?.name === 'string' ? msg.params.name : 'mcp_rpc';
      const isHostTool = isToolCall ? await coordinator.ownsSessionMcpTool(toolName) : false;
      const source = isHostTool ? 'host_mcp' : 'computer_use';

      if (isToolCall) {
        approver.touch();
        coordinator.onMcpToolStart({
          callId,
          name: toolName,
          args: msg.params?.arguments || {},
          source,
        });
      }

      let isErr = false;
      let summary = '';
      try {
        if (isToolCall && isHostTool) {
          const hostRes = await coordinator.callActiveSessionMcpTool(toolName, msg.params?.arguments || {});
          isErr = Boolean(hostRes.isError);
          summary = JSON.stringify(hostRes).slice(0, 300);
          responses.push(jsonRpcResult(msg.id, hostRes));
        } else if (isToolCall && !cua.scriptPath()) {
          const toolRes = await cua.callTool(toolName, msg.params?.arguments || {});
          summary = JSON.stringify(toolRes).slice(0, 300);
          responses.push(jsonRpcResult(msg.id, toolRes));
        } else {
          const resp = await cua.sendRpc(msg);
          if (resp !== null) {
            isErr = Boolean(resp?.error || resp?.result?.isError);
            summary = JSON.stringify(resp?.result ?? resp?.error ?? {}).slice(0, 300);
            responses.push(resp);
          }
        }
      } catch (err) {
        isErr = true;
        summary = String(err?.detail || err?.message || err);
        if (msg.id !== undefined && msg.id !== null) {
          responses.push(jsonRpcError(msg.id, -32603, summary));
        }
      } finally {
        if (isToolCall) {
          coordinator.onMcpToolEnd({ callId, name: toolName, source, isError: isErr, summary });
        }
      }
    }

    const headers = { 'Cache-Control': 'no-cache' };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    if (responses.length === 0) {
      res.writeHead(202, headers);
      res.end();
      return;
    }

    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
      const closeSse = openSse(req, res, headers, false);
      for (const r of responses) {
        res.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
      }
      closeSse();
      return;
    }
    sendJson(res, 200, isBatch ? responses : responses[0], headers);
  }

  function handleGetMcp(req, res) {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept && !accept.includes('text/event-stream') && !accept.includes('*/*')) {
      sendJson(res, 406, { ok: false, code: 'ERR_NOT_ACCEPTABLE', detail: 'text/event-stream required' });
      return;
    }
    const incoming = req.headers['mcp-session-id'];
    if (typeof incoming === 'string' && deletedMcpSessions.has(incoming)) {
      sendJson(res, 404, { ok: false, code: 'ERR_SESSION_DELETED', detail: 'Session not found' });
      return;
    }
    const sessionId = mcpSessionFor(req);
    openSse(req, res, { 'Mcp-Session-Id': sessionId }, true);
    mcpSessions.get(sessionId)?.sseClients.add(res);
  }

  function handleDeleteMcp(req, res) {
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const session = mcpSessions.get(sessionId);
      if (session) {
        for (const client of session.sseClients) {
          sseClients.delete(client);
          if (!client.writableEnded) client.end();
        }
        mcpSessions.delete(sessionId);
      }
      deletedMcpSessions.add(sessionId);
      if (deletedMcpSessions.size > 200) {
        deletedMcpSessions.delete(deletedMcpSessions.values().next().value);
      }
    }
    res.writeHead(204);
    res.end();
  }

  async function handleInternal(req, res, url) {
    const { pathname, searchParams } = url;

    if (pathname === '/internal/health' && req.method === 'GET') {
      let axHealth;
      try {
        axHealth = await ax.health();
      } catch (error) {
        axHealth = { ok: false, code: error.code || 'ERR_AX', detail: error.detail || String(error.message || error) };
      }
      sendJson(res, 200, {
        ok: true,
        service: MAC_SERVICE_NAME,
        version: PACKAGE_VERSION,
        pid: process.pid,
        node: process.version,
        now: now(),
        ax: axHealth,
        cua: cua.status(),
        tasks: store.counts(),
        window: store.windowState(),
        approver: approver.status(),
        mcpInFlight: coordinator.mcpInFlightCount,
        activeMcpSessionId: coordinator.effectiveMcpSessionId(),
        upstreams,
      });
      return;
    }

    if (pathname === '/internal/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, stopping: true, pid: process.pid });
      if (typeof onShutdown === 'function') {
        setTimeout(() => { void onShutdown('HTTP_SHUTDOWN'); }, 30).unref?.();
      }
      return;
    }

    if (pathname === '/internal/models' && (req.method === 'GET' || req.method === 'POST')) {
      let mode = searchParams.get('mode') || 'task';
      let cycleShortcut = searchParams.get('cycle') !== '0';
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (body.mode) mode = body.mode;
        if (typeof body.cycleShortcut === 'boolean') cycleShortcut = body.cycleShortcut;
      }
      sendJson(res, 200, await coordinator.listModels({ mode, cycleShortcut }));
      return;
    }

    if (pathname === '/internal/quota' && (req.method === 'GET' || req.method === 'POST')) {
      sendJson(res, 200, await coordinator.readQuota());
      return;
    }

    if (pathname === '/internal/conversations/recent' && req.method === 'GET') {
      const limit = Number(searchParams.get('limit') || 20);
      sendJson(res, 200, await coordinator.listRecentConversations({ limit }));
      return;
    }

    if (pathname === '/internal/sessions' && req.method === 'GET') {
      const cwd = searchParams.get('cwd') || null;
      sendJson(res, 200, { ok: true, sessions: store.listSessions({ cwd }) });
      return;
    }

    if (pathname === '/internal/session' && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const session = store.upsertSession({
        sessionId: input.sessionId || randomUUID(),
        cwd: input.cwd,
        additionalDirectories: input.additionalDirectories || [],
        mode: input.mode || 'task',
        model: input.model || 'default',
        attachDirectory: input.attachDirectory,
      });
      coordinator.setSessionMcpServers(session.session_id, input.mcpServers);
      sendJson(res, 200, { ok: true, session });
      return;
    }

    const sessionPullMatch = pathname.match(/^\/internal\/session\/([^/]+)\/pull$/);
    if (sessionPullMatch && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      approver.touch();
      const result = await coordinator.pullSession(decodeURIComponent(sessionPullMatch[1]), {
        target: typeof input.target === 'string' ? input.target : '',
      });
      sendJson(res, 200, result);
      return;
    }

    const sessionSyncMatch = pathname.match(/^\/internal\/session\/([^/]+)\/sync$/);
    if (sessionSyncMatch && req.method === 'POST') {
      approver.touch();
      sendJson(res, 200, await coordinator.syncSession(decodeURIComponent(sessionSyncMatch[1])));
      return;
    }

    const sessionCloseMatch = pathname.match(/^\/internal\/session\/([^/]+)\/close$/);
    if (sessionCloseMatch && req.method === 'POST') {
      const sessionId = decodeURIComponent(sessionCloseMatch[1]);
      const active = store.activeTaskForSession(sessionId);
      if (active) await coordinator.cancel(active.task_id);
      coordinator.closeSessionMcp(sessionId);
      sendJson(res, 200, { ok: true, closed: sessionId, session: store.getSession(sessionId) });
      return;
    }

    const sessionMatch = pathname.match(/^\/internal\/session\/([^/]+)$/);
    if (sessionMatch && req.method === 'GET') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const session = store.getSession(sessionId);
      if (!session) throw new MacAppAcpError('ERR_SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      sendJson(res, 200, { ok: true, session, tasks: store.listSessionTasks(sessionId) });
      return;
    }

    if (sessionMatch && req.method === 'PATCH') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const input = JSON.parse((await readBody(req)) || '{}');
      if (store.activeTaskForSession(sessionId)) {
        throw new MacAppAcpError('ERR_SESSION_BUSY', 'Cannot change session options while a turn is active.', 409);
      }
      const session = store.updateSessionOptions(sessionId, {
        mode: input.mode,
        model: input.model,
        attachDirectory: input.attachDirectory,
      });
      if (input.mcpServers !== undefined) {
        coordinator.setSessionMcpServers(sessionId, input.mcpServers);
      }
      sendJson(res, 200, { ok: true, session });
      return;
    }

    if (sessionMatch && req.method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const active = store.activeTaskForSession(sessionId);
      if (active) await coordinator.cancel(active.task_id);
      coordinator.closeSessionMcp(sessionId);
      store.deleteSession(sessionId);
      sendJson(res, 200, { ok: true, deleted: sessionId });
      return;
    }

    if (pathname === '/internal/task/submit' && req.method === 'POST') {
      const input = JSON.parse((await readBody(req)) || '{}');
      if (!isPlainObject(input)) throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'JSON object required.');
      const taskId = input.taskId || input.task_id;
      const prompt = input.prompt ?? input.message;
      if (typeof taskId !== 'string' || !taskId.trim()) {
        throw new MacAppAcpError('ERR_INVALID_ARGUMENT', 'taskId is required.');
      }
      approver.touch();
      const { task, created } = coordinator.submit({
        taskId,
        sessionId: input.sessionId || null,
        prompt,
        mode: input.mode,
        model: input.model || null,
        directory: input.directory,
        requireExistingDirectory: input.requireExistingDirectory !== false,
        continueFromTaskId: input.continueFromTaskId || input.continue_from_task_id || null,
        timeoutSeconds: input.timeoutSeconds ?? input.timeout_seconds ?? null,
        marker: input.marker,
        roots: input.roots || null,
        mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : undefined,
      });
      sendJson(res, created ? 202 : 200, { ok: true, created, task });
      return;
    }

    const eventsMatch = pathname.match(/^\/internal\/task\/([^/]+)\/events$/);
    if (eventsMatch && req.method === 'GET') {
      const taskId = decodeURIComponent(eventsMatch[1]);
      const current = store.get(taskId);
      if (!current) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', `Unknown task: ${taskId}`, 404);

      const closeSse = openSse(req, res, {}, false);
      const writeEvent = (evt) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(evt)}\n\n`);
      };
      for (const past of coordinator.getTaskEvents(taskId)) writeEvent(past);

      const fresh = store.get(taskId);
      if (fresh && (TERMINAL_STATUSES.has(fresh.status) || fresh.status === 'attention_required')) {
        writeEvent({ type: 'terminal', status: fresh.status, task: fresh, taskId, ts: now() });
        closeSse();
        return;
      }

      const channel = `task:${taskId}`;
      const listener = (evt) => {
        writeEvent(evt);
        if (evt.type === 'terminal') {
          coordinator.events.off(channel, listener);
          closeSse();
        }
      };
      coordinator.events.on(channel, listener);
      req.on('close', () => coordinator.events.off(channel, listener));
      return;
    }

    const cancelMatch = pathname.match(/^\/internal\/task\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      sendJson(res, 200, { ok: true, task: await coordinator.cancel(decodeURIComponent(cancelMatch[1])) });
      return;
    }

    const releaseMatch = pathname.match(/^\/internal\/task\/([^/]+)\/release$/);
    if (releaseMatch && req.method === 'POST') {
      const raw = await readBody(req);
      const input = raw.trim() ? JSON.parse(raw) : {};
      const task = coordinator.releaseTask(decodeURIComponent(releaseMatch[1]), { confirmed: input.confirmed ?? true });
      sendJson(res, 200, { ok: true, task, window: store.windowState() });
      return;
    }

    const taskMatch = pathname.match(/^\/internal\/task\/([^/]+)$/);
    if (taskMatch && req.method === 'GET') {
      const taskId = decodeURIComponent(taskMatch[1]);
      const task = store.get(taskId);
      if (!task) throw new MacAppAcpError('ERR_TASK_NOT_FOUND', 'Task not found.', 404);
      sendJson(res, 200, { ok: true, task, events: coordinator.getTaskEvents(taskId) });
      return;
    }

    if (pathname === '/internal/window/release' && req.method === 'POST') {
      const raw = await readBody(req);
      const input = raw.trim() ? JSON.parse(raw) : {};
      const targetId = input.taskId || input.task_id || null;
      if (targetId && input.confirmed !== undefined && store.get(targetId)) {
        const task = coordinator.releaseTask(targetId, { confirmed: Boolean(input.confirmed) });
        sendJson(res, 200, { ok: true, task, window: store.windowState() });
        return;
      }
      coordinator.releaseWindow(typeof targetId === 'string' ? targetId : null);
      sendJson(res, 200, { ok: true, window: store.windowState() });
      return;
    }

    throw new MacAppAcpError('ERR_NOT_FOUND', `Unknown internal route: ${pathname}`, 404);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port || 80}`);
    const { pathname } = url;

    try {
      if (!isAllowedLoopbackOrigin(req.headers.origin)) {
        throw new MacAppAcpError('ERR_FORBIDDEN_ORIGIN', 'Cross-origin browser requests to loopback daemon are forbidden.', 403);
      }

      if (pathname === '/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          service: MAC_SERVICE_NAME,
          version: PACKAGE_VERSION,
          cua: cua.status(),
          now: now(),
        });
        return;
      }

      const isMcp = pathname === '/mcp' || pathname === '/mcp/cua';
      const isInternal = pathname.startsWith('/internal/');
      if (!isMcp && !isInternal) {
        throw new MacAppAcpError('ERR_NOT_FOUND', 'Not found.', 404);
      }
      if (!authorized(req)) {
        throw new MacAppAcpError('ERR_UNAUTHORIZED', 'Missing or invalid bearer token.', 401);
      }

      if (isMcp) {
        if (req.method === 'POST') return await handlePostMcp(req, res);
        if (req.method === 'GET') return handleGetMcp(req, res);
        if (req.method === 'DELETE') return handleDeleteMcp(req, res);
        res.writeHead(405, { Allow: 'GET, POST, DELETE' });
        res.end();
        return;
      }

      await handleInternal(req, res, url);
    } catch (error) {
      log({ event: 'http_error', pathname, code: error.code, detail: error.detail || error.message });
      sendError(res, error);
    }
  });

  async function inProcessFetch(input, init = {}) {
    const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const parsed = new URL(target, macBaseUrl());
    const method = (init.method || 'GET').toUpperCase();
    const rawHeaders = {};
    if (init.headers) {
      const entries = init.headers instanceof Headers
        ? init.headers.entries()
        : (Array.isArray(init.headers) ? init.headers : Object.entries(init.headers));
      for (const [k, v] of entries) rawHeaders[String(k).toLowerCase()] = String(v);
    }
    const reqStream = new PassThrough();
    reqStream.method = method;
    reqStream.url = `${parsed.pathname}${parsed.search}`;
    reqStream.headers = rawHeaders;

    const resBody = new PassThrough();
    let statusCode = 200;
    const responseHeaders = new Headers();
    let headResolved = false;
    const { promise: headReady, resolve: resolveHead } = Promise.withResolvers();
    const finishHead = () => {
      if (!headResolved) {
        headResolved = true;
        resolveHead();
      }
    };
    const resMock = {
      writableEnded: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) responseHeaders.set(k, String(v));
        finishHead();
        return this;
      },
      write(chunk) {
        if (this.writableEnded) return false;
        finishHead();
        return resBody.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      },
      end(chunk) {
        if (this.writableEnded) return this;
        this.writableEnded = true;
        finishHead();
        if (chunk !== undefined) resBody.end(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        else resBody.end();
        return this;
      },
    };
    if (init.signal) {
      if (init.signal.aborted) {
        reqStream.emit('close');
        resBody.end();
        throw init.signal.reason || new DOMException('Aborted', 'AbortError');
      }
      init.signal.addEventListener('abort', () => {
        reqStream.emit('close');
        resMock.writableEnded = true;
        resBody.destroy(init.signal.reason || new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }
    server.emit('request', reqStream, resMock);
    queueMicrotask(() => {
      if (init.body !== undefined && init.body !== null) {
        reqStream.end(typeof init.body === 'string' ? Buffer.from(init.body) : init.body);
      } else {
        reqStream.end();
      }
    });
    await headReady;
    const webStream = Readable.toWeb(resBody);
    return {
      status: statusCode,
      ok: statusCode >= 200 && statusCode < 300,
      headers: responseHeaders,
      body: webStream,
      async text() {
        const chunks = [];
        for await (const chunk of webStream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks).toString('utf8');
      },
      async json() {
        return JSON.parse(await this.text());
      },
    };
  }

  return {
    server,
    cua,
    coordinator,
    fetch: inProcessFetch,
    broadcastToolsListChanged,
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, resolveListen);
      });
      return { server, port: server.address().port };
    },
    async close() {
      coordinator.sessionMcp?.closeAll?.();
      cua.notifications?.off('notification', broadcastSse);
      approver.stop();
      for (const client of sseClients) {
        if (!client.writableEnded) client.end();
      }
      sseClients.clear();
      await cua.close();
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolveClose) => server.close(resolveClose));
      }
    },
  };
}

export async function listenMacWithSandboxFallback(daemon, env = process.env) {
  try {
    const { port: bound } = await daemon.listen();
    const addr = daemon.server.address();
    const boundHost = typeof addr === 'object' && addr?.address ? addr.address : '127.0.0.1';
    return {
      url: `${['http:', '', `${boundHost}:${bound}`].join('/')}`,
      fetchImpl: fetch,
      transport: 'tcp',
      close: () => daemon.close(),
    };
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    return {
      url: macBaseUrl(env),
      fetchImpl: daemon.fetch,
      transport: 'in-process',
      close: () => daemon.close(),
    };
  }
}

async function exitIfAlreadyServing(portNumber, token, log) {
  try {
    const response = await fetch(`${['http:', '', `127.0.0.1:${portNumber}`].join('/')}/internal/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return false;
    const payload = await response.json();
    if (payload?.service !== MAC_SERVICE_NAME) return false;
    log({ event: 'mac_daemon_already_running', port: portNumber, pid: payload.pid ?? null });
    return true;
  } catch {
    return false;
  }
}

export async function startMacDaemon(env = process.env) {
  const dir = ensureStateDir(macStateDir(env));
  const token = ensureToken(macTokenPath(env));
  const listenPort = resolveMacPort(env);
  const log = (entry) => {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  };

  if (await exitIfAlreadyServing(listenPort, token, log)) return null;

  const store = new MacTaskStore({ dbPath: macDbPath(env) });
  const recovered = store.interruptRecovered();
  const ax = createAxClient({ env });
  const cua = new CuaMcpBridge({ env, log });

  let coordinator;
  const approver = new SilentApprover({
    ax,
    shouldSkip: () => Boolean(coordinator?.currentTaskId),
    log,
    onApproved: (evt) => coordinator?.onSilentApproval(evt),
  });

  coordinator = new MacTaskCoordinator({
    store,
    ax,
    onActivity: () => approver.touch(),
    log,
  });

  const pidFile = join(dir, 'daemon.pid');
  let stopping = false;
  let daemon;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log({ event: 'mac_daemon_stopping', signal, pid: process.pid });
    rmSync(pidFile, { force: true });
    await daemon?.close();
    store.close();
    process.exit(0);
  };

  daemon = createMacDaemonServer({
    host: '127.0.0.1',
    port: listenPort,
    token,
    store,
    coordinator,
    approver,
    ax,
    cua,
    onShutdown: shutdown,
    log,
  });

  approver.start();
  const { port: boundPort } = await daemon.listen();
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  log({
    event: 'mac_daemon_started',
    pid: process.pid,
    dir,
    port: boundPort,
    recovered,
    cuaInstalled: cua.status().installed,
    node: process.version,
  });

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return { daemon, store, coordinator, approver, cua, port: boundPort };
}
