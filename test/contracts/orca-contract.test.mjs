import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDaemonBackend, serveAcp } from '../../src/acp.mjs';
import { classifyCliInvocation } from '../../src/cli.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../../src/daemon.mjs';
import { TaskStore } from '../../src/store.mjs';
import { ExtensionWsHub } from '../../src/ws-hub.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(ROOT, 'src', 'cli.mjs');

function createOrcaPeer(acpInput, acpOutput) {
  const rl = readline.createInterface({ input: acpOutput, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolveFn = pending.get(msg.id);
      pending.delete(msg.id);
      resolveFn(msg);
    }
  });
  let nextId = 1;
  return {
    call(method, params) {
      const id = nextId++;
      return new Promise((r) => {
        pending.set(id, r);
        acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params) {
      acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    close() {
      acpInput.end();
      rl.close();
    },
  };
}

test('Orca contract: --version >= 0.68.0 and polymorphic CLI flags enter ACP mode', () => {
  const res = spawnSync(process.execPath, ['--no-warnings', CLI, '--version'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(res.stdout.trim());
  assert.ok(m && (Number(m[1]) > 0 || Number(m[2]) >= 68));

  for (const argv of [
    ['--acp'],
    ['--experimental-acp'],
    ['--yolo', '--acp'],
    ['--acp', '--approval-mode', 'yolo', '--model', 'Carbon'],
    ['acp'],
  ]) {
    assert.equal(classifyCliInvocation(argv).mode, 'acp');
  }
});

test('Orca contract: mid-turn session/cancel dispatches CANCEL_TURN over WebSocket to the session tab', async () => {
  const worktree = mkdtempSync(join(tmpdir(), 'gwa-orca-wt-'));
  const token = 'd'.repeat(64);
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new ExtensionWsHub({ token, heartbeatIntervalMs: 0 });
  const daemon = createDaemonServer({ host: '127.0.0.1', port: 0, token, store, wsHub });
  const endpoint = await listenWithSandboxFallback(daemon);

  let cancelReceived = false;
  let sendTurnAccepted = false;
  const extWs = await wsHub.connectClient({
    wsUrl: `${endpoint.wsUrl}?token=${token}`,
    transport: endpoint.transport,
    httpServer: daemon.server,
    token,
  });
  extWs.send(JSON.stringify({ type: 'HELLO', extensionVersion: '0.1.0', managedTabs: [] }));
  extWs.onmessage = (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.type !== 'RPC_REQUEST') return;
    if (msg.command === 'SEND_TURN') {
      sendTurnAccepted = true;
      extWs.send(JSON.stringify({ type: 'RPC_RESULT', id: msg.id, ok: true, result: { accepted: true, tabId: 42 } }));
    } else if (msg.command === 'CANCEL_TURN') {
      cancelReceived = true;
      extWs.send(JSON.stringify({ type: 'RPC_RESULT', id: msg.id, ok: true, result: { cancelled: true, clickedStop: true } }));
    }
  };

  const input = new PassThrough();
  const output = new PassThrough();
  const servePromise = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const orca = createOrcaPeer(input, output);

  try {
    await orca.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = (await orca.call('session/new', { cwd: worktree, mcpServers: [] })).result;

    const promptPromise = orca.call('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Long running Gemini Web analysis' }],
    });

    // Wait until the task fiber actually dispatched SEND_TURN to the extension (a fixed sleep races
    // on slow CI runners where the queued kick() microtask may not have launched the task yet, and a
    // cancel that lands pre-dispatch legitimately sends no CANCEL_TURN).
    for (let i = 0; i < 200 && !sendTurnAccepted; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(sendTurnAccepted, true, 'Expected SEND_TURN to reach the extension before cancelling');
    orca.notify('session/cancel', { sessionId });

    const reply = await promptPromise;
    assert.equal(reply.result.stopReason, 'cancelled');
    assert.equal(cancelReceived, true, 'Expected CANCEL_TURN RPC sent to extension over WebSocket');
  } finally {
    orca.close();
    await servePromise;
    extWs.close();
    await endpoint.close();
    store.close();
    rmSync(worktree, { recursive: true, force: true });
  }
});
