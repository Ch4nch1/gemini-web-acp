import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { serveAcp } from '../../src/acp.mjs';
import { configureT3Settings } from '../../src/cli.mjs';

function createRpcPeer(acpInput, acpOutput) {
  const rl = readline.createInterface({ input: acpOutput, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let nextId = 1;
  return {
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

test('T3 Code contract: t3-code-provider-test discovery probe is 100% side-effect free (zero daemon/browser calls)', async () => {
  let daemonTouched = false;
  const forbiddenBackend = {
    createSession: async () => { daemonTouched = true; },
    updateSession: async () => { daemonTouched = true; },
    closeSession: async () => { daemonTouched = true; },
    submitTask: async () => { daemonTouched = true; },
    cancelTask: async () => { daemonTouched = true; },
    async *streamTaskEvents() { daemonTouched = true; yield {}; },
  };

  const input = new PassThrough();
  const output = new PassThrough();
  const servePromise = serveAcp({ input, output, backend: forbiddenBackend });
  const peer = createRpcPeer(input, output);

  const init = await peer.call('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 't3-code-provider-test', version: '0.0.0' },
  });
  assert.equal(init.result.protocolVersion, 1);
  assert.notEqual(init.result.agentCapabilities?.mcpCapabilities?.acp, true);
  assert.deepEqual(init.result.authMethods, []);

  const sess = await peer.call('session/new', {
    cwd: '/tmp/t3-web-probe',
    mcpServers: [{ type: 'acp', name: 't3-code', serverId: 't3-code' }],
  });
  assert.ok(typeof sess.result.sessionId === 'string' && sess.result.sessionId.length > 0);
  const modelOpt = sess.result.configOptions.find((opt) => opt.category === 'model');
  assert.ok(modelOpt && modelOpt.options.some((o) => o.value === 'Carbon'));

  peer.close();
  await servePromise;
  assert.equal(daemonTouched, false);
});

test('host MCP descriptors cannot trigger backend operations during session setup', async () => {
  const calls = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const backend = new Proxy({}, { get: (_target, name) => (...args) => { calls.push({ name, args }); } });
  const serving = serveAcp({ input, output, backend });
  const peer = createRpcPeer(input, output);
  try {
    await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const result = await peer.call('session/new', {
      cwd: '/tmp',
      mcpServers: [{ type: 'acp', name: 't3-code', serverId: 't3-code' }],
    });
    assert.ok(result.result.sessionId);
    assert.deepEqual(calls, []);
  } finally {
    peer.close();
    await serving;
  }
});

test('T3 Code settings installer registers gemini-web-acp non-destructively with backup', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gwa-t3-settings-'));
  const userdata = join(tmp, 'userdata');
  const backups = join(tmp, 'backups');
  try {
    mkdirSync(userdata, { recursive: true });
    const settingsPath = join(userdata, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({
      providerInstances: {
        'gemini-mac-gui-acp': { driver: 'acpRegistry', enabled: true },
      },
    }, null, 2));

    const applied = configureT3Settings({
      t3BaseDir: tmp,
      commandPath: '/Users/test/Desktop/gemini-web-acp/src/cli.mjs',
      apply: true,
      backupRoot: backups,
    });
    assert.equal(applied.applied, true);
    assert.ok(applied.backup && readFileSync(applied.backup, 'utf8').includes('gemini-mac-gui-acp'));

    const updated = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(updated.providerInstances['gemini-mac-gui-acp'].enabled, true);
    assert.equal(updated.providerInstances['gemini-web-acp'].driver, 'acpRegistry');
    assert.deepEqual(updated.providerInstances['gemini-web-acp'].config.commandArgs, ['acp']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
