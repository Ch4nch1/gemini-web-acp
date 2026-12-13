import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { ExtensionWsHub } from '../src/ws-hub.mjs';

// A single ECONNRESET from the browser extension used to kill the whole daemon
// (unhandled EventEmitter 'error', runtime-data/daemon.log 2026-12-13T00:08:44+08).
// These tests pin the intent: one socket error is a disconnect, not a crash.

function wsUpgrade(port) {
  const client = net.connect(port, '127.0.0.1');
  client.write(
    'GET /ws/extension?token=t0ken HTTP/1.1\r\n' +
    'Host: 127.0.0.1\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}\r\n` +
    'Sec-WebSocket-Version: 13\r\n\r\n',
  );
  return client;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`condition not met within ${timeoutMs} ms`);
}

async function withHub(t, fn) {
  const logs = [];
  const hub = new ExtensionWsHub({ token: 't0ken', heartbeatIntervalMs: 0, log: (e) => logs.push(e) });
  const server = createServer();
  hub.attach(server);
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolveListen);
    });
  } catch (err) {
    hub.close();
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('TCP loopback listen blocked by sandbox');
      return;
    }
    throw err;
  }
  const { port } = server.address();
  try {
    await fn({ hub, logs, port });
  } finally {
    hub.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

test('extension socket reset logs the error and disconnects instead of crashing', async (t) => {
  await withHub(t, async ({ hub, logs, port }) => {
    const client = wsUpgrade(port);
    await once(client, 'connect');
    await waitFor(() => hub.isOnline());

    const disconnected = once(hub, 'disconnected');
    client.resetAndDestroy();
    await disconnected;

    assert.equal(hub.isOnline(), false);
    const err = logs.find((e) => e.event === 'extension_ws_error');
    assert.ok(err, 'extension_ws_error must be logged');
    assert.equal(err.code, 'ECONNRESET');
    assert.ok(logs.some((e) => e.event === 'extension_ws_disconnected'));
  });
});

test('hub accepts a new extension connection after the previous one was reset', async (t) => {
  await withHub(t, async ({ hub, port }) => {
    const first = wsUpgrade(port);
    await once(first, 'connect');
    await waitFor(() => hub.isOnline());

    const disconnected = once(hub, 'disconnected');
    first.resetAndDestroy();
    await disconnected;

    const second = wsUpgrade(port);
    await once(second, 'connect');
    await waitFor(() => hub.isOnline());
    assert.equal(hub.status().online, true);

    const closed = once(hub, 'disconnected');
    second.destroy();
    await closed;
  });
});
