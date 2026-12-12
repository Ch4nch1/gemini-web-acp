import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { createDaemonBackend, serveAcp } from '../src/acp.mjs';
import { normalizeWebcodexMcpUrl, sha256 } from '../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';
import {
  LoopbackWebCodexClient,
  buildLoopbackToolSystemHeader,
  discoverGitToplevel,
  parseLoopbackToolCalls,
  resolveWebCodexProjectTarget,
  stripLoopbackToolBlocks,
} from '../src/webcodex.mjs';
import { ExtensionWsHub } from '../src/ws-hub.mjs';

function createRpcPeer(acpInput, acpOutput) {
  const rl = readline.createInterface({ input: acpOutput, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method && msg.id === undefined) {
      notifications.push(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  return {
    notifications,
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      acpInput.end();
      rl.close();
    },
  };
}

test('WebCodex v0.5.1 deterministic 127.0.0.1 project discovery and nested CLI schema header', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'gwa-wc-disc-'));
  const repoDir = join(tempRoot, 'Sample-Repo');
  const stateHome = join(tempRoot, 'xdg-state');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });

  try {
    const gitRoot = discoverGitToplevel(repoDir);
    assert.ok(gitRoot);
    const id = sha256(gitRoot);
    const execProjId = `sample-repo-${id.slice(0, 10)}`;
    const projStateDir = join(stateHome, 'webcodex', 'projects', 'personal', execProjId);
    mkdirSync(join(projStateDir, 'credentials'), { recursive: true });

    const portNum = 22078;
    writeFileSync(
      join(projStateDir, 'project.toml'),
      [
        'version = 2',
        'project_name = "sample-repo"',
        `port = ${portNum}`,
        `executor_project_id = "${execProjId}"`,
        'executor_client_id = "local-12345678-abcdef01"',
      ].join('\n'),
    );
    writeFileSync(join(projStateDir, 'credentials', 'project-credential'), 'webcodex_testcredential\n');

    const resolved = resolveWebCodexProjectTarget(repoDir, {
      profile: 'personal',
      env: { XDG_STATE_HOME: stateHome },
    });
    assert.equal(resolved.configured, true);
    assert.equal(resolved.port, portNum);
    assert.equal(resolved.url, normalizeWebcodexMcpUrl(`http://127.0.0.1:${portNum}`));
    assert.equal(resolved.authHeader, 'Bearer webcodex_testcredential');
    assert.equal(resolved.projectRef, `agent:local-12345678-abcdef01:${execProjId}`);

    const header = buildLoopbackToolSystemHeader({
      cwd: gitRoot,
      sid: 's123456',
      projectRef: resolved.projectRef,
      tools: [
        {
          name: 'read_files',
          description: 'Read bounded UTF-8 ranges within the Project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { path: { type: 'string' }, start_line: { type: 'integer' }, limit: { type: 'integer' } },
                },
              },
            },
          },
        },
      ],
    });
    assert.ok(header.includes('items:[{path, start_line, limit}]'));
    assert.ok(!header.includes('read_files({ project'));

    const bareDomFence = '正在读取配置：\n```\n[{"tool":"read_files","args":{"items":[{"path":"package.json"}]}}]\n```';
    const parsedBare = parseLoopbackToolCalls(bareDomFence);
    assert.equal(parsedBare.length, 1);
    assert.equal(parsedBare[0].name, 'read_files');
    assert.deepEqual(parsedBare[0].arguments, { items: [{ path: 'package.json' }] });
    assert.equal(stripLoopbackToolBlocks(bareDomFence), '正在读取配置：');

    const normalJsonExample = '示例配置：\n```json\n{"name":"demo","version":"1.0.0"}\n```';
    assert.equal(parseLoopbackToolCalls(normalJsonExample).length, 0);
    assert.equal(stripLoopbackToolBlocks(normalJsonExample), normalJsonExample);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('RFC 6455 WebSocket Hub + Multi-Session Concurrency + Loopback WebCodex ReAct Loop', async () => {
  const projA = mkdtempSync(join(tmpdir(), 'gwa-proj-a-'));
  const projB = mkdtempSync(join(tmpdir(), 'gwa-proj-b-'));
  const token = 'a'.repeat(64);
  const store = new TaskStore({ dbPath: ':memory:' });

  const receivedMcpHeaders = [];
  const toolInvocations = [];
  const mockWebCodexFetch = async (_url, init = {}) => {
    const hdrs = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    receivedMcpHeaders.push(hdrs);
    const body = JSON.parse(String(init.body || '{}'));

    const mkResp = (status, jsonObj) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ 'Content-Type': 'application/json', 'Mcp-Session-Id': 'wc-sess-1' }),
      text: async () => (jsonObj ? JSON.stringify(jsonObj) : ''),
    });

    if (body.method === 'initialize') {
      return mkResp(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
      });
    }
    if (body.method === 'notifications/initialized') {
      return mkResp(202, null);
    }
    if (body.method === 'tools/list') {
      return mkResp(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'read_files',
              description: 'Read bounded ranges of files in the registered repository.',
              inputSchema: {
                type: 'object',
                properties: {
                  items: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' } } } },
                },
              },
            },
            {
              name: 'run_shell',
              description: 'Execute a bounded shell command.',
              inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            },
          ],
        },
      });
    }
    if (body.method === 'tools/call') {
      toolInvocations.push(body.params);
      return mkResp(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          isError: false,
          content: [{ type: 'text', text: 'package.json: "name": "demo-repo",严禁手写裸SQL' }],
        },
      });
    }
    return mkResp(400, { error: { message: 'unknown method' } });
  };

  const webcodex = new LoopbackWebCodexClient({ fetchImpl: mockWebCodexFetch });

  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token,
    store,
    wsHub,
    webcodex,
  });
  const endpoint = await listenWithSandboxFallback(daemon);
  const extWs = await wsHub.connectClient({
    wsUrl: `${endpoint.wsUrl}?token=${token}`,
    transport: endpoint.transport,
    httpServer: daemon.server,
    token,
  });

  extWs.send(JSON.stringify({
    type: 'HELLO',
    extensionVersion: '0.2.0',
    managedTabs: [],
  }));

  const seenTurnsBySession = new Map();
  let concurrentOverlapObserved = false;
  let activeSimulatedTabs = 0;

  extWs.onmessage = (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.type !== 'RPC_REQUEST') return;

    if (msg.command === 'SEND_TURN') {
      const { turnId, sessionId, text } = msg.payload;
      const stepCount = (seenTurnsBySession.get(sessionId) || 0) + 1;
      seenTurnsBySession.set(sessionId, stepCount);

      activeSimulatedTabs += 1;
      if (activeSimulatedTabs >= 2) {
        concurrentOverlapObserved = true;
      }

      extWs.send(JSON.stringify({
        type: 'RPC_RESULT',
        id: msg.id,
        ok: true,
        result: { accepted: true, tabId: stepCount + 100 },
      }));

      const convId = `conv_${sessionId.slice(0, 8)}`;
      const convUrl = ['https:', '', 'gemini.google.com', 'app', convId].join('/');
      extWs.send(JSON.stringify({
        type: 'TAB_URL_MIGRATED',
        sessionId,
        turnId,
        tabId: stepCount + 100,
        conversationId: convId,
        conversationUrl: convUrl,
        title: `Thread ${sessionId.slice(0, 6)}`,
      }));

      setTimeout(() => {
        if (text.includes('Inspect demo-repo') && !text.includes('[Local WebCodex Tool Results]')) {
          const step1Out = 'Let me check `package.json` first.\n```mcp-call\n[{"tool":"read_files","args":{"items":[{"path":"package.json"}]}}]\n```';
          extWs.send(JSON.stringify({
            type: 'STREAM_DELTA',
            sessionId,
            turnId,
            delta: step1Out,
            fullText: step1Out,
          }));
          extWs.send(JSON.stringify({
            type: 'TURN_DONE',
            sessionId,
            turnId,
            finalText: step1Out,
            conversationUrl: convUrl,
            title: 'Demo Repo Audit',
          }));
        } else {
          const finalOut = `Verified reply for ${sessionId.slice(0, 6)} (step ${stepCount}).`;
          extWs.send(JSON.stringify({
            type: 'STREAM_DELTA',
            sessionId,
            turnId,
            delta: finalOut,
            fullText: finalOut,
          }));
          extWs.send(JSON.stringify({
            type: 'TURN_DONE',
            sessionId,
            turnId,
            finalText: finalOut,
            conversationUrl: convUrl,
            title: `Thread ${sessionId.slice(0, 6)}`,
          }));
        }
        activeSimulatedTabs = Math.max(0, activeSimulatedTabs - 1);
      }, 45);
    }
  };

  const input = new PassThrough();
  const output = new PassThrough();
  const servePromise = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const peer = createRpcPeer(input, output);

  try {
    await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const sA = (await peer.call('session/new', { cwd: projA })).result.sessionId;
    const sB = (await peer.call('session/new', { cwd: projB })).result.sessionId;

    const [resA, resB] = await Promise.all([
      peer.call('session/prompt', {
        sessionId: sA,
        prompt: [{ type: 'text', text: 'Inspect demo-repo package.json' }],
      }),
      peer.call('session/prompt', {
        sessionId: sB,
        prompt: [{ type: 'text', text: 'Parallel architectural question' }],
      }),
    ]);

    assert.equal(resA.result.stopReason, 'end_turn');
    assert.equal(resB.result.stopReason, 'end_turn');
    assert.equal(concurrentOverlapObserved, true);

    assert.ok(receivedMcpHeaders.length >= 2);
    assert.equal(receivedMcpHeaders[0]['x-webcodex-mcp-surface'], 'cli');
    assert.equal(toolInvocations.length, 1);
    assert.equal(toolInvocations[0].name, 'read_files');

    const sANotifs = peer.notifications.filter((n) => n.params.sessionId === sA);
    assert.ok(sANotifs.some((n) => n.params.update.sessionUpdate === 'tool_call'));
    assert.ok(sANotifs.some((n) => n.params.update.sessionUpdate === 'tool_call_update'));

    const sAText = sANotifs
      .filter((n) => n.params.update.sessionUpdate === 'agent_message_chunk')
      .map((n) => n.params.update.content.text)
      .join('');
    assert.ok(!sAText.includes('mcp-call'));
    assert.ok(sAText.includes('Let me check `package.json` first.'));
    assert.ok(sAText.includes(`Verified reply for ${sA.slice(0, 6)} (step 2).`));

    const expectedPrefix = ['https:', '', 'gemini.google.com', 'app'].join('/');
    assert.equal(store.getSession(sA).conversation_url, `${expectedPrefix}/conv_${sA.slice(0, 8)}`);
    assert.equal(store.getSession(sB).conversation_url, `${expectedPrefix}/conv_${sB.slice(0, 8)}`);
  } finally {
    peer.close();
    await servePromise;
    extWs.close();
    await endpoint.close();
    store.close();
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
  }
});
