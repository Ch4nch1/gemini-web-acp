#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDaemonBackend, serveAcp } from '../../src/acp.mjs';
import { PACKAGE_VERSION, baseUrl, ensureToken, repoRoot, syncExtensionBootstrapFile, tokenPath } from '../../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../../src/daemon.mjs';
import { TaskStore } from '../../src/store.mjs';
import { ExtensionWsHub } from '../../src/ws-hub.mjs';

const VALID_MODES = new Set(['eof', 'close', 'broken-pipe']);

function usage() {
  return 'Usage: node scripts/journeys/disconnect-journey.mjs <--fixture|--real> [eof|close|broken-pipe]';
}

async function createFixtureEnvironment() {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-disconnect-wt-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'gwa-disconnect-state-'));
  const token = ensureToken(tokenPath({ GEMINI_WEB_ACP_DIR: stateDir }));
  const store = new TaskStore({ dbPath: join(stateDir, 'tasks.sqlite3') });
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token,
    store,
    wsHub,
    env: { ...process.env, GEMINI_WEB_ACP_DIR: stateDir, GEMINI_WEB_ACP_BUILTIN_TOOLS: '0' },
  });
  const endpoint = await listenWithSandboxFallback(daemon);
  const parsedPort = endpoint.transport === 'tcp' ? new URL(endpoint.url).port : '18769';
  const env = {
    ...process.env,
    GEMINI_WEB_ACP_DIR: stateDir,
    GEMINI_WEB_ACP_PORT: String(parsedPort),
    GEMINI_WEB_ACP_BUILTIN_TOOLS: '0',
  };
  syncExtensionBootstrapFile({ env, wsUrl: endpoint.wsUrl, token });

  const cancelCommands = [];
  const extWs = await wsHub.connectClient({
    wsUrl: `${endpoint.wsUrl}?token=${token}`,
    transport: endpoint.transport,
    httpServer: daemon.server,
    token,
  });
  extWs.send(JSON.stringify({ type: 'HELLO', extensionVersion: PACKAGE_VERSION, managedTabs: [] }));
  extWs.onmessage = (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.type !== 'RPC_REQUEST') return;
    if (msg.command === 'SEND_TURN') {
      // Accept submission immediately and keep generating until CANCEL_TURN arrives.
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { accepted: true, tabId: 77 },
      }));
      extWs.send(JSON.stringify({
        type: 'TURN_STAGE',
        sessionId: msg.payload.sessionId,
        turnId: msg.payload.turnId,
        stage: 'submitted',
      }));
    } else if (msg.command === 'CANCEL_TURN') {
      cancelCommands.push(msg.payload);
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { ok: true, cancelled: true, clickedStop: true, settled: true },
      }));
    } else if (msg.command === 'CLOSE_TAB') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { closed: true, tabId: 77 },
      }));
    } else if (msg.command === 'LIST_MODELS') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: {
          ok: true,
          selected: '日常帮助 — 氦',
          models: [
            { label: '日常帮助 — 氦', description: '日常帮助 氦 新', selected: true },
            { label: '更深入的分析 — Neon', description: '更深入的分析 Neon', selected: false },
          ],
        },
      }));
    }
  };
  await delay(25);

  return {
    transport: endpoint.transport,
    url: endpoint.url,
    token,
    fetchImpl: endpoint.fetchImpl,
    workDir,
    env,
    cancelCommands,
    async cleanup() {
      try { extWs.close(); } catch {}
      await endpoint.close();
      store.close();
      rmSync(workDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function createAcpTransport({ transport, env, url, token, fetchImpl }) {
  const cliPath = join(repoRoot(), 'src', 'cli.mjs');
  if (transport === 'tcp') {
    const child = spawn(process.execPath, ['--no-warnings', cliPath, 'acp'], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = new Promise((resolveClose) => {
      child.once('error', (error) => resolveClose({ error }));
      child.once('close', (code, signal) => resolveClose({ code, signal }));
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      closed,
      isSubprocess: true,
    };
  }

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const backend = createDaemonBackend({ url, token, fetchImpl, autoStart: false });
  const closed = serveAcp({ input: stdin, output: stdout, backend }).then(
    () => ({ code: 0, signal: null }),
    (error) => ({ error }),
  );
  return {
    stdin,
    stdout,
    closed,
    isSubprocess: false,
  };
}

export async function runDisconnectJourney({ target = '--fixture', mode = 'eof' } = {}) {
  if (!['--fixture', '--real'].includes(target) || !VALID_MODES.has(mode)) {
    throw new Error(usage());
  }

  const isReal = target === '--real';
  const fixture = isReal ? null : await createFixtureEnvironment();
  const daemonUrl = isReal ? baseUrl(process.env) : fixture.url;
  const tokFile = tokenPath(process.env);
  const daemonToken = isReal
    ? (existsSync(tokFile) ? readFileSync(tokFile, 'utf8').trim() : '')
    : fixture.token;
  const doFetch = isReal ? fetch : fixture.fetchImpl;
  const workCwd = isReal ? repoRoot() : fixture.workDir;

  const daemonGet = async (path) => {
    const res = await doFetch(`${daemonUrl}${path}`, {
      headers: { Authorization: `Bearer ${daemonToken}` },
    });
    const body = await res.json();
    return { status: res.status, ok: res.ok, body };
  };

  try {
    // Guarded pre-check: never disturb an active turn on the live daemon.
    const initialHealth = await daemonGet('/internal/health');
    assert.equal(initialHealth.ok, true, `Daemon health check failed (${initialHealth.status})`);
    assert.equal(initialHealth.body?.ws?.online, true, 'Browser extension WebSocket is offline');
    assert.equal(
      initialHealth.body?.activeSessionsCount ?? 0,
      0,
      'Refusing to run disconnect journey while another session turn is active',
    );

    const acp = createAcpTransport({
      transport: isReal ? 'tcp' : fixture.transport,
      env: isReal ? process.env : fixture.env,
      url: daemonUrl,
      token: daemonToken,
      fetchImpl: doFetch,
    });

    const pending = new Map();
    let turnResponse;
    const responseOrder = [];
    let transportError;
    acp.stdin.on('error', (err) => {
      if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_DESTROYED') {
        transportError = err;
      }
    });

    const turnReqId = 5;
    const lines = readline.createInterface({ input: acp.stdout });
    lines.on('error', () => {});
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        transportError = new Error(`Adapter wrote non-JSON output: ${line}`);
        return;
      }
      if (message.id === turnReqId) turnResponse = message;
      if (message.id === turnReqId || message.id === 6) responseOrder.push(message.id);
      pending.get(message.id)?.(message);
    });

    const send = (msg) => acp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    const bound = (promise, ms, label = 'Journey step') => Promise.race([
      promise,
      delay(ms, undefined, { ref: false }).then(() => {
        throw new Error(`${label} timed out after ${ms}ms`);
      }),
    ]);
    const request = async (id, method, params, timeoutMs = 8000) => {
      try {
        return await bound(
          new Promise((r) => {
            pending.set(id, r);
            send({ id, method, params });
          }),
          timeoutMs,
          method,
        );
      } finally {
        pending.delete(id);
      }
    };
    const success = async (id, method, params, timeoutMs = 8000) => {
      const resp = await request(id, method, params, timeoutMs);
      assert.ok(resp.result && !resp.error, `${method} failed: ${resp.error?.message ?? 'missing result'}`);
      return resp.result;
    };

    const prompt = `Disconnect journey ${randomUUID()}. List 120 ordinary household items, one per line. Do not call any tools.`;
    let sessionId = null;

    try {
      const initRes = await success(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(initRes.protocolVersion, 1);

      ({ sessionId } = await success(2, 'session/new', { cwd: workCwd, mcpServers: [] }));
      await success(3, 'session/set_mode', { sessionId, modeId: 'chat' });
      await success(4, 'session/set_config_option', { sessionId, configId: 'model', value: 'Hydrogen' });

      // Phase A: Submission verification (strictly separated from completion verification; single attempt).
      send({
        id: turnReqId,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: prompt }] },
      });

      const submitDeadline = Date.now() + (isReal ? 25_000 : 4_000);
      let submittedTask = null;
      while (!turnResponse && !transportError && Date.now() < submitDeadline) {
        const sess = await daemonGet(`/internal/session/${encodeURIComponent(sessionId)}`);
        if (sess.ok && Array.isArray(sess.body?.tasks)) {
          const running = sess.body.tasks.find((t) => t.status === 'running');
          if (running) {
            submittedTask = running;
            break;
          }
        }
        await delay(isReal ? 150 : 25);
      }
      if (transportError) throw transportError;
      assert.ok(submittedTask && !turnResponse, 'Expected active running task in SQLite before triggering disconnect');

      // Phase B: Trigger disconnect & verify deterministic cancellation + lock release.
      if (mode === 'close') {
        assert.deepEqual(await success(6, 'session/close', { sessionId }, 20_000), {});
        assert.deepEqual(turnResponse?.result, { stopReason: 'cancelled' });
        assert.deepEqual(responseOrder, [turnReqId, 6]);
        const rejected = await request(7, 'session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: 'Closed-session prompt must be rejected.' }],
        });
        assert.equal(rejected.error?.code, -32602);
      } else if (mode === 'broken-pipe') {
        lines.close();
        acp.stdout.destroy();
        send({ id: 6, method: 'ping', params: {} });
        const exitOutcome = await bound(acp.closed, 20_000, 'broken-pipe exit');
        assert.deepEqual(exitOutcome, { code: 0, signal: null });
        assert.equal(turnResponse, undefined);
      } else {
        acp.stdin.end();
        const exitOutcome = await bound(acp.closed, 20_000, 'eof exit');
        assert.deepEqual(exitOutcome, { code: 0, signal: null });
        assert.equal(turnResponse, undefined);
      }

      if (transportError) throw transportError;

      // Verify daemon settled the cancelled task and freed active session slots.
      const settleDeadline = Date.now() + (isReal ? 15_000 : 3_000);
      let settledTask = null;
      let afterHealth = null;
      while (Date.now() < settleDeadline) {
        const taskCheck = await daemonGet(`/internal/task/${encodeURIComponent(submittedTask.task_id)}`);
        afterHealth = await daemonGet('/internal/health');
        if (
          taskCheck.ok &&
          taskCheck.body?.task?.status === 'cancelled' &&
          (afterHealth.body?.activeSessionsCount ?? 0) === 0
        ) {
          settledTask = taskCheck.body.task;
          break;
        }
        await delay(isReal ? 150 : 25);
      }
      assert.ok(settledTask, 'Daemon did not transition disconnected task to cancelled');
      assert.equal(afterHealth?.body?.activeSessionsCount ?? -1, 0);
      if (!isReal) {
        assert.ok(fixture.cancelCommands.length >= 1, 'Expected CANCEL_TURN dispatched over WebSocket');
      }

      return {
        ok: true,
        target,
        mode,
        subprocess: acp.isSubprocess,
        taskId: submittedTask.task_id,
        cancelledInSqlite: true,
        activeSessionsAfter: 0,
        ...(mode === 'close' ? { closedSessionRejected: true } : { turnResponseReceived: false }),
      };
    } finally {
      if (sessionId && isReal) {
        await doFetch(`${daemonUrl}/internal/session/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${daemonToken}` },
        }).catch(() => {});
      }
      try { lines.close(); } catch {}
      try { acp.stdin.end(); } catch {}
      await bound(acp.closed, 10_000, 'acp shutdown').catch(() => {});
    }
  } finally {
    await fixture?.cleanup();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [target, mode = 'eof', extra] = process.argv.slice(2);
  if (!['--fixture', '--real'].includes(target) || !VALID_MODES.has(mode) || extra !== undefined) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
  } else {
    const out = await runDisconnectJourney({ target, mode });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}
