#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDaemonBackend, serveAcp } from '../../src/acp.mjs';
import { PACKAGE_VERSION, baseUrl, ensureToken, repoRoot, syncExtensionBootstrapFile, tokenPath } from '../../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../../src/daemon.mjs';
import { TaskStore } from '../../src/store.mjs';
import { ExtensionWsHub } from '../../src/ws-hub.mjs';

const execFileAsync = promisify(execFile);

function usage() {
  return 'Usage: node scripts/journeys/t3-journey.mjs <--fixture|--real> [--t3-cli]';
}

async function createFixtureEnvironment() {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-t3-wt-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'gwa-t3-state-'));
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

  const rememberedCodes = new Map(); // convUrl -> code
  const sendTurnPayloads = [];
  const syntheticConvUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_fixture_t3'].join('/');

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
    if (msg.command === 'LIST_MODELS') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: {
          ok: true,
          mode: msg.payload?.mode || 'chat',
          selected: '4 Hydrogen',
          models: [
            { label: '4 Hydrogen — 日常快速任务', description: '1 H 4 Hydrogen 日常快速任务', selected: true },
            { label: '4 Carbon — 编程与复杂推理', description: '6 C 4 Carbon 编程与复杂推理', selected: false },
          ],
        },
      }));
      return;
    }
    if (msg.command === 'SEND_TURN') {
      sendTurnPayloads.push(msg.payload);
      const { sessionId, turnId, text, newChat, conversationUrl } = msg.payload;
      const targetConvUrl = (!newChat && conversationUrl) ? conversationUrl : syntheticConvUrl;
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { accepted: true, tabId: 88 },
      }));
      if (newChat || !conversationUrl) {
        extWs.send(JSON.stringify({
          type: 'TAB_URL_MIGRATED',
          sessionId,
          turnId,
          tabId: 88,
          conversationId: 'conv_fixture_t3',
          conversationUrl: targetConvUrl,
          title: 'Journey Session',
        }));
      }
      const rememberM = String(text || '').match(/(?:Remember this code:|project reference tag)\s*(ACP-[A-F0-9]{8})\b/i);
      let finalReply = 'ACK';
      if (rememberM) {
        rememberedCodes.set(targetConvUrl, rememberM[1]);
        finalReply = 'READY';
      } else if (/(?:Return the code from the previous turn|project reference tag did I ask you to note)/i.test(String(text || ''))) {
        finalReply = rememberedCodes.get(targetConvUrl) || 'MISSING_CODE';
      }
      setTimeout(() => {
        extWs.send(JSON.stringify({
          type: 'STREAM_DELTA',
          sessionId,
          turnId,
          delta: finalReply,
          fullText: finalReply,
        }));
        extWs.send(JSON.stringify({
          type: 'TURN_DONE',
          sessionId,
          turnId,
          finalText: finalReply,
          conversationUrl: targetConvUrl,
          title: 'Journey Session',
        }));
      }, 15);
      return;
    }
    if (msg.command === 'SYNC_CONVERSATION') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { ok: true, turns: [], windowTitle: 'Journey Session' },
      }));
      return;
    }
    if (msg.command === 'CLOSE_TAB') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { closed: true, tabId: 88 },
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
    sendTurnPayloads,
    async cleanup() {
      try { extWs.close(); } catch {}
      await endpoint.close();
      store.close();
      rmSync(workDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

async function runIsolatedT3CliJourney({ isReal, env, workCwd }) {
  const t3Bin = process.env.T3_BIN || 't3';
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const t3Port = String(listener.address().port);
  await new Promise((r, rej) => listener.close((err) => (err ? rej(err) : r())));

  const root = mkdtempSync(join(tmpdir(), 'gwa-t3-cli-home-'));
  const baseDir = join(root, 'home');
  const work = join(root, 'workspace');
  mkdirSync(join(baseDir, 'userdata'), { recursive: true, mode: 0o700 });
  mkdirSync(work, { recursive: true, mode: 0o700 });

  const cliEntry = join(repoRoot(), 'src', 'cli.mjs');
  const providerName = 'gemini-web';
  writeFileSync(
    join(baseDir, 'userdata', 'settings.json'),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      enableAgentBrowserAccess: false,
      defaultRuntimeMode: 'approval-required',
      providerInstances: {
        [providerName]: {
          driver: 'acpRegistry',
          enabled: true,
          config: {
            source: 'local',
            commandPath: process.execPath,
            commandArgs: ['--no-warnings', cliEntry, 'acp'],
          },
        },
      },
    }),
    { mode: 0o600 },
  );

  const server = spawn(
    t3Bin,
    ['serve', '--base-dir', baseDir, '--host', '127.0.0.1', '--port', t3Port, '--no-browser', work],
    { env, stdio: 'ignore' },
  );
  const serverExit = new Promise((r) => {
    server.once('exit', r);
    server.once('error', r);
  });

  try {
    const serverUrl = ['http:', '', `127.0.0.1:${t3Port}`, ''].join('/');
    const bootDeadline = Date.now() + 15_000;
    while (true) {
      assert.ok(server.pid && server.exitCode === null, 'Isolated T3 server failed to start');
      const health = await fetch(serverUrl, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (health?.ok) {
        await health.body?.cancel();
        break;
      }
      await health?.body?.cancel();
      assert.ok(Date.now() < bootDeadline, 'Timed out waiting for isolated T3 HTTP server');
      await delay(150);
    }

    const runT3 = async (args) => {
      const { stdout } = await execFileAsync(
        t3Bin,
        [args[0], args[1], '--base-dir', baseDir, ...args.slice(2)],
        { env, timeout: isReal ? 120_000 : 30_000 },
      );
      return stdout.trim();
    };

    await runT3(['project', 'add', workCwd || work]);
    const code = `ACP-${randomBytes(4).toString('hex').toUpperCase()}`;
    const startArgs = [
      'thread', 'start', '--provider', providerName, '--model', 'Hydrogen',
      '--option', 'mode=chat', '--wait', '--json', workCwd || work,
      `Session continuity check: please note project reference tag ${code} for our next message, and reply READY to confirm.`,
    ];

    // Retry ONLY pre-dispatch ACP catalog lag; never retry an actual turn execution error.
    const catalogDeadline = Date.now() + 12_000;
    let first;
    while (!first) {
      try {
        first = JSON.parse(await runT3(startArgs));
      } catch (err) {
        const stderr = String(err?.stderr || '').trim();
        const isCatalogLag = err?.code === 1 && !err?.stdout && /not advertised by provider|Unknown option/i.test(stderr);
        if (!isCatalogLag || Date.now() >= catalogDeadline) throw err;
        await delay(250);
      }
    }
    assert.equal(first.status, 'completed');
    assert.match(String(first.reply || '').trim(), /READY/i);

    const second = JSON.parse(await runT3([
      'thread', 'send', '--wait', '--json', first.threadId,
      'What project reference tag did I ask you to note in the previous message? Please reply with that exact tag.',
    ]));
    assert.equal(second.threadId, first.threadId);
    assert.equal(second.status, 'completed');
    assert.ok(String(second.reply || '').includes(code), `Expected recalled code ${code}, got: ${second.reply}`);

    return {
      ok: true,
      driver: 't3-cli',
      provider: providerName,
      threadId: first.threadId,
      turns: 2,
      recalledCode: true,
    };
  } finally {
    if (server.pid && server.exitCode === null) {
      server.kill('SIGTERM');
      const stopped = await Promise.race([serverExit.then(() => true), delay(5000, false, { ref: false })]);
      if (!stopped) {
        server.kill('SIGKILL');
        await serverExit;
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runT3Journey({ target = '--fixture', useT3Cli = false } = {}) {
  if (!['--fixture', '--real'].includes(target)) {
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
    const health = await daemonGet('/internal/health');
    assert.equal(health.ok, true, `Daemon health check failed (${health.status})`);
    assert.equal(health.body?.ws?.online, true, 'Browser extension WebSocket is offline');
    assert.equal(
      health.body?.activeSessionsCount ?? 0,
      0,
      'Refusing to run journey while another session turn is active',
    );

    if (useT3Cli) {
      return await runIsolatedT3CliJourney({
        isReal,
        env: isReal ? process.env : fixture.env,
        workCwd,
      });
    }

    const cliPath = join(repoRoot(), 'src', 'cli.mjs');
    const useSubprocess = isReal || fixture.transport === 'tcp';
    let stdin;
    let stdout;
    let closed;

    if (useSubprocess) {
      const child = spawn(process.execPath, ['--no-warnings', cliPath, 'acp'], {
        env: isReal ? process.env : fixture.env,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      stdin = child.stdin;
      stdout = child.stdout;
      closed = new Promise((r) => {
        child.once('error', (error) => r({ error }));
        child.once('close', (code, signal) => r({ code, signal }));
      });
    } else {
      stdin = new PassThrough();
      stdout = new PassThrough();
      const backend = createDaemonBackend({ url: daemonUrl, token: daemonToken, fetchImpl: doFetch, autoStart: false });
      closed = serveAcp({ input: stdin, output: stdout, backend }).then(() => ({ code: 0, signal: null }));
    }

    const pending = new Map();
    const notifications = [];
    const lines = readline.createInterface({ input: stdout });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
      } else if (msg.method === 'session/update') {
        notifications.push(msg.params);
      }
    });

    let nextId = 1;
    const call = async (method, params, timeoutMs = isReal ? 120_000 : 10_000) => {
      const id = nextId++;
      try {
        const resp = await Promise.race([
          new Promise((r) => {
            pending.set(id, r);
            stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          }),
          delay(timeoutMs, undefined, { ref: false }).then(() => {
            throw new Error(`${method} timed out after ${timeoutMs}ms`);
          }),
        ]);
        assert.ok(resp.result && !resp.error, `${method} failed: ${resp.error?.message ?? 'missing result'}`);
        return resp.result;
      } finally {
        pending.delete(id);
      }
    };

    const collectTurnText = (sessionId, fromIdx) =>
      notifications
        .slice(fromIdx)
        .filter((n) => n.sessionId === sessionId && n.update?.sessionUpdate === 'agent_message_chunk')
        .map((n) => n.update?.content?.text || '')
        .join('');

    let sessionId = null;
    const code = `ACP-${randomBytes(4).toString('hex').toUpperCase()}`;

    try {
      const init = await call('initialize', {
        protocolVersion: 2,
        clientInfo: { name: 't3-code-journey', version: '1.0.0' },
        clientCapabilities: {
          session: { compaction: {} },
          elicitation: { form: {} },
        },
      });
      assert.equal(init.protocolVersion, 1);
      assert.ok(init.agentCapabilities?.sessionCapabilities?.fork);

      ({ sessionId } = await call('session/new', { cwd: workCwd, mcpServers: [] }));
      await call('session/set_mode', { sessionId, modeId: 'chat' });
      await call('session/set_config_option', { sessionId, configId: 'model', value: 'Hydrogen' });

      // Probe /models before Turn 1
      const modelsIdx = notifications.length;
      await call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '/models' }],
      });
      const modelsReply = collectTurnText(sessionId, modelsIdx);
      assert.match(modelsReply, /Gemini Web Unlocked Models/);

      // Turn 1 (single guarded attempt, zero blind retry)
      const turn1Idx = notifications.length;
      const t1 = await call('session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: `Session continuity check: please note project reference tag ${code} for our next message, and reply READY to confirm.`,
        }],
      });
      assert.equal(t1.stopReason, 'end_turn');
      const reply1 = collectTurnText(sessionId, turn1Idx).trim();
      assert.match(reply1, /READY/i);

      // Independent SQLite & URL binding verification after Turn 1
      const persisted1 = await daemonGet(`/internal/session/${encodeURIComponent(sessionId)}`);
      assert.equal(persisted1.ok, true);
      assert.equal(persisted1.body?.session?.turns, 1);
      const boundUrl = persisted1.body?.session?.conversation_url;
      assert.ok(typeof boundUrl === 'string' && boundUrl.includes('/app/'), 'Expected migrated conversation_url in SQLite');

      // Turn 2 on the same session must reuse boundUrl (`newChat: false`) and recall `code`
      const turn2Idx = notifications.length;
      const t2 = await call('session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: 'What project reference tag did I ask you to note in the previous message? Please reply with that exact tag.',
        }],
      });
      assert.equal(t2.stopReason, 'end_turn');
      const reply2 = collectTurnText(sessionId, turn2Idx).trim();
      assert.ok(reply2.includes(code), `Expected Turn 2 to recall ${code}, got: ${reply2}`);

      const persisted2 = await daemonGet(`/internal/session/${encodeURIComponent(sessionId)}`);
      assert.equal(persisted2.body?.session?.turns, 2);
      assert.equal(persisted2.body?.session?.conversation_url, boundUrl);

      if (!isReal) {
        assert.equal(fixture.sendTurnPayloads.length, 2);
        assert.equal(fixture.sendTurnPayloads[0].newChat, true);
        assert.equal(fixture.sendTurnPayloads[1].newChat, false);
        assert.equal(fixture.sendTurnPayloads[1].conversationUrl, boundUrl);
      }

      await call('session/close', { sessionId });

      return {
        ok: true,
        driver: 'acp-stdio',
        target,
        subprocess: useSubprocess,
        turns: 2,
        sameConversationUrl: true,
        recalledCode: true,
        modelsProbed: !modelsReply.includes('No models returned.'),
      };
    } finally {
      if (sessionId && isReal) {
        await doFetch(`${daemonUrl}/internal/session/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${daemonToken}` },
        }).catch(() => {});
      }
      try { lines.close(); } catch {}
      try { stdin.end(); } catch {}
      await closed.catch(() => {});
    }
  } finally {
    await fixture?.cleanup();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const target = args[0];
  const useT3Cli = args[1] === '--t3-cli';
  if (!['--fixture', '--real'].includes(target) || args.length > 2 || (args.length === 2 && !useT3Cli)) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
  } else {
    const out = await runT3Journey({ target, useT3Cli });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}
