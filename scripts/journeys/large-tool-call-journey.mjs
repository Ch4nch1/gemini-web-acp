#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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

const FENCE = String.fromCharCode(96).repeat(3);

function usage() {
  return 'Usage: node scripts/journeys/large-tool-call-journey.mjs <--fixture|--real> [--allow-concurrent]';
}

async function createFixtureEnvironment() {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-large-call-wt-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'gwa-large-call-state-'));
  const token = ensureToken(tokenPath({ GEMINI_WEB_ACP_DIR: stateDir }));
  const store = new TaskStore({ dbPath: join(stateDir, 'tasks.sqlite3') });
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const logs = [];
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token,
    store,
    wsHub,
    log: (entry) => logs.push(entry),
    env: { ...process.env, GEMINI_WEB_ACP_DIR: stateDir, GEMINI_WEB_ACP_BUILTIN_TOOLS: '1' },
  });
  const endpoint = await listenWithSandboxFallback(daemon);
  const parsedPort = endpoint.transport === 'tcp' ? new URL(endpoint.url).port : '18769';
  const env = {
    ...process.env,
    GEMINI_WEB_ACP_DIR: stateDir,
    GEMINI_WEB_ACP_PORT: String(parsedPort),
    GEMINI_WEB_ACP_BUILTIN_TOOLS: '1',
  };
  syncExtensionBootstrapFile({ env, wsUrl: endpoint.wsUrl, token });

  const sendTurnPayloads = [];
  const syntheticConvUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_fixture_large_call'].join('/');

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
          mode: msg.payload?.mode || 'task',
          selected: '4 Hydrogen',
          models: [{ label: '4 Hydrogen', description: 'Fast', selected: true }],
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
        result: { accepted: true, tabId: 91 },
      }));
      if (newChat || !conversationUrl) {
        extWs.send(JSON.stringify({
          type: 'TAB_URL_MIGRATED',
          sessionId,
          turnId,
          tabId: 91,
          conversationId: 'conv_fixture_large_call',
          conversationUrl: targetConvUrl,
          title: 'Large Tool Call Journey',
        }));
      }
      const nonceM = String(text || '').match(/(?:nonce[=:]\s*"?|"nonce":")([a-f0-9]{8})/i);
      const nonce = nonceM ? nonceM[1] : 'deadbeef';
      const step = sendTurnPayloads.length;
      let finalReply = 'LARGE_CALL_RECOVERED';
      if (step === 1) {
        const bigContent = Array.from({ length: 120 }, (_, i) => `LINE_${String(i + 1).padStart(3, '0')}: ${'x'.repeat(32)}`).join('\n');
        const truncated = JSON.stringify({
          gwa_mcp_call: {
            nonce,
            calls: [{
              tool: 'edit_project_files',
              arguments: {
                operations: [{ op: 'create', path: 'large-smoke-output.md', content: bigContent }],
              },
            }],
          },
        }).slice(0, -3);
        finalReply = `${FENCE}json\n${truncated}\n${FENCE}`;
      } else if (step === 2) {
        const broken = '{"gwa_mcp_call":{"nonce":"' + nonce + '","calls":[{"tool":"edit_project_files","arguments":{"operations":[{"op":"create","path":"large-smoke-output.md","content":"unterminated';
        finalReply = `${FENCE}json\n${broken}\n${FENCE}`;
      } else if (step === 3) {
        const smokeTagM = String(sendTurnPayloads[0]?.text || '').match(/SMOKE-[A-F0-9]{8}/i);
        const smokeTag = smokeTagM ? smokeTagM[0] : 'SMOKE-FIXTURE';
        const recoveredContent = [
          `# Large Tool Call Smoke (${smokeTag})`,
          ...Array.from({ length: 40 }, (_, i) => `- Entry ${String(i + 1).padStart(3, '0')}: verified after progressive split retry`),
        ].join('\n') + '\n';
        const valid = JSON.stringify({
          gwa_mcp_call: {
            nonce,
            calls: [{
              tool: 'edit_project_files',
              arguments: {
                operations: [{ op: 'create', path: 'large-smoke-output.md', content: recoveredContent }],
              },
            }],
          },
        }).slice(0, -1);
        finalReply = `${FENCE}json\n${valid}\n${FENCE}`;
      } else {
        finalReply = 'LARGE_CALL_RECOVERED: wrote large-smoke-output.md cleanly.';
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
          title: 'Large Tool Call Journey',
        }));
      }, 15);
      return;
    }
    if (msg.command === 'CLOSE_TAB') {
      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { closed: true, tabId: 91 },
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
    logs,
    async cleanup() {
      try { extWs.close(); } catch {}
      await endpoint.close();
      store.close();
      rmSync(workDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

export async function runLargeToolCallJourney({ target = '--fixture', allowConcurrent = false } = {}) {
  if (!['--fixture', '--real'].includes(target)) {
    throw new Error(usage());
  }

  const isReal = target === '--real';
  const fixture = isReal ? null : await createFixtureEnvironment();
  const realWorkDir = isReal ? mkdtempSync(join(tmpdir(), 'gwa-large-call-real-')) : null;
  const daemonUrl = isReal ? baseUrl(process.env) : fixture.url;
  const tokFile = tokenPath(process.env);
  const daemonToken = isReal
    ? (existsSync(tokFile) ? readFileSync(tokFile, 'utf8').trim() : '')
    : fixture.token;
  const doFetch = isReal ? fetch : fixture.fetchImpl;
  const workCwd = isReal ? realWorkDir : fixture.workDir;
  const useSubprocess = isReal || fixture.transport === 'tcp';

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
    if (!allowConcurrent) {
      assert.equal(
        health.body?.activeSessionsCount ?? 0,
        0,
        'Refusing to run journey while another session turn is active (pass --allow-concurrent for multi-tab smoke)',
      );
    }

    let stdin;
    let stdout;
    let closed;
    if (useSubprocess) {
      const child = spawn(
        process.execPath,
        ['--no-warnings', join(repoRoot(), 'src', 'cli.mjs'), 'acp', '--yolo'],
        { env: isReal ? process.env : fixture.env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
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
      closed = serveAcp({ input: stdin, output: stdout, backend, yolo: true }).then(() => ({ code: 0, signal: null }));
    }

    const pending = new Map();
    const notifications = [];
    const toolUpdates = [];
    const lines = readline.createInterface({ input: stdout });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.method === 'session/request_permission') {
        const allowOption = (msg.params?.options || []).find((o) => o.kind === 'allow_once') || msg.params?.options?.[0];
        stdin.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            outcome: {
              outcome: 'selected',
              optionId: allowOption?.optionId || 'allow_once',
            },
          },
        })}\n`);
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
      } else if (msg.method === 'session/update') {
        notifications.push(msg.params);
        const kind = msg.params?.update?.sessionUpdate;
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          toolUpdates.push(msg.params.update);
        }
      }
    });

    let nextId = 1;
    const call = async (method, params, timeoutMs = isReal ? 180_000 : 15_000) => {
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
    const smokeTag = `SMOKE-${randomBytes(4).toString('hex').toUpperCase()}`;
    const targetFile = join(workCwd, 'large-smoke-output.md');
    const startedAt = Date.now();

    try {
      await call('initialize', {
        protocolVersion: 2,
        clientInfo: { name: 'large-tool-call-journey', version: '1.0.0' },
        clientCapabilities: {
          session: { compaction: {} },
          elicitation: { form: {} },
        },
      });

      ({ sessionId } = await call('session/new', { cwd: workCwd, mcpServers: [] }));
      await call('session/set_mode', { sessionId, modeId: 'task' });
      if (isReal) {
        await call('session/set_config_option', { sessionId, configId: 'model', value: 'Hydrogen' });
      }

      const promptText = isReal
        ? [
            'Create a file named large-smoke-output.md in the current workspace using edit_project_files (op: "create").',
            `The file MUST start with the heading "# Large Tool Call Smoke (${smokeTag})" and contain 80 numbered Markdown bullet lines (01 through 80), each ~60 characters long describing a distinct software testing principle so the total file size is at least 4,500 bytes.`,
            'Do NOT use run_shell to generate the file; write the content directly with edit_project_files (you may split into multiple edits if needed).',
            'After writing the file, reply with DONE and the file name.',
          ].join('\n')
        : `Create large-smoke-output.md with tag ${smokeTag} using edit_project_files.`;

      const turnIdx = notifications.length;
      const res = await call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: promptText }],
      });
      assert.equal(res.stopReason, 'end_turn');
      const reply = collectTurnText(sessionId, turnIdx).trim();

      assert.equal(existsSync(targetFile), true, `Expected ${targetFile} to be created on disk`);
      const writtenContent = readFileSync(targetFile, 'utf8');
      assert.ok(writtenContent.includes(smokeTag), `Expected written file to contain ${smokeTag}`);
      assert.ok(writtenContent.length >= (isReal ? 2_500 : 1_500), `Expected substantial file content, got ${writtenContent.length} bytes`);

      const persisted = await daemonGet(`/internal/session/${encodeURIComponent(sessionId)}`);
      assert.equal(persisted.ok, true);

      if (!isReal) {
        assert.equal(fixture.sendTurnPayloads.length, 4);
        assert.match(fixture.sendTurnPayloads[1].text, /missing 3 closing brackets \("\]\}\}"\) at end/);
        assert.match(fixture.sendTurnPayloads[1].text, /Split large edits into smaller single-file/);
        assert.match(fixture.sendTurnPayloads[2].text, /unterminated string literal/);
        assert.match(fixture.sendTurnPayloads[2].text, /Final protocol retry:/);
        assert.match(fixture.sendTurnPayloads[2].text, /under 3,000 chars/);
        const retryLogs = fixture.logs.filter((e) => e.event === 'invalid_tool_envelope_retry');
        assert.equal(retryLogs.length, 2);
        assert.ok(retryLogs[0].bodyChars >= 4_000);
        assert.ok(retryLogs[0].tailPreview.length > 0);
        const repairLogs = fixture.logs.filter((e) => e.event === 'repaired_tool_envelope');
        assert.equal(repairLogs.length, 1);
        assert.equal(repairLogs[0].repairs[0].appendedBraces, 1);
      }

      await call('session/close', { sessionId });

      return {
        ok: true,
        driver: 'acp-stdio',
        target,
        subprocess: useSubprocess,
        elapsedMs: Date.now() - startedAt,
        smokeTag,
        writtenBytes: writtenContent.length,
        toolUpdatesCount: toolUpdates.length,
        conversationUrl: persisted.body?.session?.conversation_url || null,
        replyPreview: reply.slice(0, 120),
        ...(isReal ? {} : { retryCount: 2, sendTurns: fixture.sendTurnPayloads.length }),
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
    if (realWorkDir) rmSync(realWorkDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const target = args[0];
  const allowConcurrent = args.includes('--allow-concurrent');
  if (!['--fixture', '--real'].includes(target) || args.length > 2 || (args.length === 2 && !allowConcurrent)) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
  } else {
    const out = await runLargeToolCallJourney({ target, allowConcurrent });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}
