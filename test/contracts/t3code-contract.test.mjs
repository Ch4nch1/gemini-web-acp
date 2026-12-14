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
      mcpServers: [{
        name: 't3-code', command: '/test/t3', args: ['acp-mcp-bridge'],
        env: [{ name: 'T3_ACP_MCP_AUTHORIZATION', value: 'test-only-secret' }],
      }],
    });
    assert.ok(result.result.sessionId);
    assert.ok(!JSON.stringify(result).includes('test-only-secret'));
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
        'existing-custom-acp': { driver: 'acpRegistry', enabled: true },
      },
    }, null, 2));

    const applied = configureT3Settings({
      t3BaseDir: tmp,
      commandPath: '/Users/test/Desktop/gemini-web-acp/src/cli.mjs',
      apply: true,
      backupRoot: backups,
    });
    assert.equal(applied.applied, true);
    assert.ok(applied.backup && readFileSync(applied.backup, 'utf8').includes('existing-custom-acp'));

    const updated = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(updated.providerInstances['existing-custom-acp'].enabled, true);
    assert.equal(updated.providerInstances['gemini-web-acp'].driver, 'acpRegistry');
    assert.deepEqual(updated.providerInstances['gemini-web-acp'].config.commandArgs, ['acp']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('host permission honours the ACP nested outcome and rejects everything else', async () => {
  const cases = [
    [{ outcome: { outcome: 'selected', optionId: 'allow-once' } }, true],
    [{ outcome: { outcome: 'selected', optionId: 'allow-always' } }, true],
    [{ outcome: { outcome: 'selected', optionId: 'reject-once' } }, false],
    [{ outcome: { outcome: 'cancelled' } }, false],
    [{ outcome: 'selected', optionId: 'allow-once' }, false],
    [null, false],
  ];
  for (const [result, expected] of cases) {
    const input = new PassThrough();
    const output = new PassThrough();
    const peer = createRpcPeer(input, output);
    let answered = null;
    const backend = {
      createSession: async () => ({ ok: true }),
      updateSession: async () => {},
      closeSession: async () => {},
      submitTask: async () => {},
      cancelTask: async () => {},
      answerToolPermission: (_taskId, payload) => { answered = payload; },
      async *streamTaskEvents() {
        yield { type: 'permission_request', callId: 'c1', name: 'host__t3_project_list', args: {} };
        yield { type: 'terminal', status: 'completed', task: { status: 'completed', reply: 'done' } };
      },
    };
    const { serveAcp } = await import('../../src/acp.mjs');
    const serving = serveAcp({ input, output, backend });
    try {
      await peer.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const sess = await peer.call('session/new', { cwd: '/tmp', mcpServers: [] });
      const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
      const prompt = peer.call('session/prompt', {
        sessionId: sess.result.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      });
      const permission = await new Promise((resolvePermission, rejectPermission) => {
        const timer = setTimeout(() => rejectPermission(new Error('no permission request')), 3000);
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'session/request_permission') {
            clearTimeout(timer);
            resolvePermission(msg);
          }
        });
      });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: permission.id, result })}\n`);
      await prompt;
      assert.equal(answered?.allowed, expected, JSON.stringify(result));
      rl.close();
    } finally {
      peer.close();
      await serving;
    }
  }
});
