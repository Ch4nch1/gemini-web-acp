import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { createDaemonBackend, serveAcp } from '../src/acp.mjs';
import { createDaemonServer, listenWithSandboxFallback, WebTaskCoordinator } from '../src/daemon.mjs';
import {
  assembleToolBatchOutput,
  createLoopGuardState,
  evaluateLoopGuard,
  executeLoopbackToolBatch,
  extractTouchedFilesFromBatch,
  isCannedRefusalReply,
  isCompleteLongAnswerForRescue,
  isTransientErrorReply,
  shouldProactiveRollover,
} from '../src/harness.mjs';
import { TaskStore } from '../src/store.mjs';
import { sanitizeToolOutputForWeb } from '../src/webcodex.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(predicate, limit = 200) {
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('Condition timed out.');
}

function extractPromptNonce(text) {
  const m1 = String(text || '').match(/Call nonce for this prompt:\s*([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = String(text || '').match(/nonce=([a-zA-Z0-9_-]+)/);
  return m2 ? m2[1] : null;
}

test('sanitizeToolOutputForWeb strips ANSI escapes and redacts local tokens and key-value secrets', () => {
  const ansiLine = '\u001b[32mPASS\u001b[0m src/daemon.mjs';
  const fakeSk = ['sk-', 'proj_1234567890abcdefghijklmnop'].join('');
  const fakeGh = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234'].join('');
  const fakeGoogle = ['AIza', 'SyA1234567890123456789012345678'].join('');
  const envDump = [
    ansiLine,
    `OPENAI=${fakeSk}`,
    `GITHUB=${fakeGh}`,
    `MAPS=${fakeGoogle}`,
    'DATABASE_PASSWORD="super_secret_db_value"',
    'AI 必须遵循：严禁硬编码密钥',
  ].join('\n');

  const cleaned = sanitizeToolOutputForWeb(envDump);
  assert.ok(!cleaned.includes('\u001b'));
  assert.ok(!cleaned.includes('proj_1234567890'));
  assert.ok(!cleaned.includes('ABCDEFGHIJKLMN'));
  assert.ok(!cleaned.includes('SyA1234567890'));
  assert.ok(!cleaned.includes('super_secret_db_value'));
  assert.ok(cleaned.includes('[REDACTED]'));
  assert.ok(cleaned.includes('DATABASE_PASSWORD="<REDACTED>"'));
  assert.ok(cleaned.includes('工程约定：避免硬编码密钥'));
});

test('executeLoopbackToolBatch runs contiguous read-only tools concurrently while enforcing sequential write barriers and 24K fair-share budget', async () => {
  let active = 0;
  let maxConcurrent = 0;
  const startOrder = [];
  const finishOrder = [];

  const calls = [
    { name: 'read_files', arguments: { id: 'r1' } },
    { name: 'search_project_texts', arguments: { id: 'r2' } },
    { name: 'observe_jobs', arguments: { id: 'r3' } },
    { name: 'edit_project_files', arguments: { id: 'w1' } },
    { name: 'read_files', arguments: { id: 'r4' } },
  ];

  const { entries, formattedBatch } = await executeLoopbackToolBatch(calls, {
    mode: 'task',
    concurrency: 4,
    totalBudgetChars: 3_600,
    perToolMaxChars: 3_000,
    executeCall: async (name, args) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      startOrder.push(args.id);
      if (args.id === 'w1') {
        // Mutating barrier must run completely alone after r1..r3 finish and before r4 starts
        assert.equal(active, 1);
        assert.deepEqual([...finishOrder].sort(), ['r1', 'r2', 'r3']);
      }
      await delay(args.id === 'r1' ? 35 : 15);
      finishOrder.push(args.id);
      active -= 1;

      if (args.id === 'r2') {
        // Oversized output to verify fair-share donation from short siblings + clean line truncation
        const bigLines = Array.from({ length: 120 }, (_, i) => `line_${i + 1}: ${'x'.repeat(40)}`).join('\n');
        return { isError: false, output: bigLines };
      }
      return { isError: false, output: `short_${args.id}` };
    },
  });

  assert.equal(maxConcurrent, 3);
  assert.equal(startOrder.indexOf('w1'), 3);
  assert.equal(startOrder.indexOf('r4'), 4);
  assert.equal(entries.length, 5);
  // Output preserves original [1]..[5] order despite r1 finishing slower than r2/r3
  assert.ok(formattedBatch.indexOf('short_r1') < formattedBatch.indexOf('line_1:'));
  assert.ok(formattedBatch.includes('short_w1'));
  assert.ok(formattedBatch.includes('short_r4'));
  assert.ok(formattedBatch.includes('truncated to fit batch budget'));
  assert.ok(formattedBatch.length <= 3_750);
});

test('Break-Loop circuit breaker fires on >=2 identical consecutive failures and >=3 repeated identical calls', () => {
  const guard = createLoopGuardState();

  const f1 = evaluateLoopGuard(guard, [{ name: 'edit_project_files', arguments: { path: 'a.ts' }, isError: true }]);
  assert.equal(f1.triggered, false);

  const f2 = evaluateLoopGuard(guard, [{ name: 'edit_project_files', arguments: { path: 'a.ts' }, isError: true }]);
  assert.equal(f2.triggered, true);
  assert.equal(f2.code, 'CONSECUTIVE_IDENTICAL_FAILURE');

  // Successful call resets consecutive failure streak, then 3rd identical read triggers REPEATED_IDENTICAL_CALL
  assert.equal(evaluateLoopGuard(guard, [{ name: 'read_files', arguments: { items: ['b.ts'] }, isError: false }]).triggered, false);
  assert.equal(evaluateLoopGuard(guard, [{ name: 'read_files', arguments: { items: ['b.ts'] }, isError: false }]).triggered, false);
  const r3 = evaluateLoopGuard(guard, [{ name: 'read_files', arguments: { items: ['b.ts'] }, isError: false }]);
  assert.equal(r3.triggered, true);
  assert.equal(r3.code, 'REPEATED_IDENTICAL_CALL');
});

test('Coordinator rescues >=400-char streamed answers, auto-retries canned refusals, and rolls over on ERR_CONTEXT_LIMIT', async () => {
  assert.equal(isCannedRefusalReply("Sorry, I can't help with that."), true);
  assert.equal(isTransientErrorReply('Something went wrong. Please try again.'), true);
  assert.equal(isCompleteLongAnswerForRescue('Detailed explanation.\n'.repeat(25)), true);

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  const sentTurns = [];
  wsHub.isOnline = () => true;

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:demo',
      };
    },
    async callTool() {
      return { isError: false, output: 'name: demo' };
    },
  };

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentTurns.push(payload);
    queueMicrotask(() => {
      if (payload.text.includes('CASE_RESCUE')) {
        const longGood = `Here is the complete architectural audit:\n${'Verified module boundary and invariants. '.repeat(12)}`;
        wsHub.emit('event', { type: 'STREAM_DELTA', turnId: payload.turnId, fullText: longGood });
        wsHub.emit('event', {
          type: 'TURN_ERROR',
          turnId: payload.turnId,
          code: 'ERR_UPSTREAM_PAGE',
          detail: 'Something went wrong',
        });
        return;
      }

      if (payload.text.includes('CASE_REFUSAL') || payload.text.includes('standard local software engineering')) {
        const refusalAttempts = sentTurns.filter(
          (t) => t.text.includes('CASE_REFUSAL') || t.text.includes('standard local software engineering'),
        ).length;
        if (refusalAttempts === 1) {
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            finalText: "Sorry, I'm just a text-based AI and cannot assist with that.",
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_refusal1'].join('/'),
          });
        } else {
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            finalText: 'Recovered clean engineering analysis on retry.',
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_refusal1'].join('/'),
          });
        }
        return;
      }

      if (payload.text.includes('CASE_ROLLOVER')) {
        if (!payload.text.includes('Context Window Rollover Handoff')) {
          wsHub.emit('event', {
            type: 'TURN_ERROR',
            turnId: payload.turnId,
            code: 'ERR_CONTEXT_LIMIT',
            detail: 'Conversation is too long.',
          });
        } else {
          assert.equal(payload.newChat, true);
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            finalText: 'Completed seamlessly in rolled-over clean tab.',
            conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_fresh2'].join('/'),
          });
        }
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    retryDelayMs: 10,
    timeoutMs: 800,
  });

  try {
    coordinator.submit({ taskId: 't_rescue', prompt: 'CASE_RESCUE', mode: 'task', directory: process.cwd() });
    await until(() => store.get('t_rescue')?.status === 'completed');
    assert.ok(store.get('t_rescue').reply.includes('Here is the complete architectural audit:'));

    coordinator.submit({ taskId: 't_refusal', prompt: 'CASE_REFUSAL', mode: 'task', directory: process.cwd() });
    await until(() => store.get('t_refusal')?.status === 'completed');
    assert.equal(store.get('t_refusal').reply, 'Recovered clean engineering analysis on retry.');

    coordinator.submit({ taskId: 't_rollover', prompt: 'CASE_ROLLOVER', mode: 'task', directory: process.cwd() });
    await until(() => store.get('t_rollover')?.status === 'completed');
    assert.equal(store.get('t_rollover').reply, 'Completed seamlessly in rolled-over clean tab.');
  } finally {
    store.close();
  }
});

test('SQLite legacy schema migrates cleanly to support plan mode, blocks mutating tools in plan mode, and allows switching plan -> task on the same session', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gwa-plan-mig-'));
  const sqliteFile = join(tmp, 'legacy.sqlite3');

  // Seed legacy v0.2.0 schema with CHECK (mode IN ('task', 'chat'))
  const rawDb = new DatabaseSync(sqliteFile);
  rawDb.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      roots_json TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('task', 'chat')),
      model TEXT NOT NULL DEFAULT 'default',
      tool_transport TEXT NOT NULL DEFAULT 'loopback' CHECK (tool_transport IN ('loopback', 'native', 'none')),
      attach_directory TEXT,
      conversation_url TEXT,
      conversation_id TEXT,
      tab_id INTEGER,
      last_task_id TEXT,
      first_marker TEXT,
      last_marker TEXT,
      window_title TEXT,
      synced_external_count INTEGER NOT NULL DEFAULT 0,
      turns INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('legacy_s1', '/tmp', '["/tmp"]', 'task', 'default', 'loopback', '/tmp', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 1, 1000, 1000);
  `);
  rawDb.close();

  const store = new TaskStore({ dbPath: sqliteFile });
  const token = 'p'.repeat(64);
  const executedTools = [];
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [
          { name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
          { name: 'edit_project_files', description: 'Edit files', inputSchema: { type: 'object', properties: {} } },
        ],
        url: '',
        projectRef: 'agent:local:plan-test',
      };
    },
    async callTool(name, args) {
      executedTools.push({ name, args });
      return { isError: false, output: `ok:${name}` };
    },
  };

  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });

  let stepCounter = 0;
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    stepCounter += 1;
    const nonce = extractPromptNonce(payload.text);
    queueMicrotask(() => {
      const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_plan1'].join('/');
      if (stepCounter === 1) {
        // Turn 1 (plan mode): tries both read_files (allowed) and edit_project_files (blocked!)
        const callOut = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [
                { tool: 'read_files', arguments: { items: [{ path: 'README.md' }] } },
                { tool: 'edit_project_files', arguments: { operations: [] } },
              ],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: callOut, conversationUrl: convUrl });
      } else if (stepCounter === 2) {
        assert.match(payload.text, /Plan Mode Read-Only Gate/);
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Proposed 2-step implementation plan (no files mutated).',
          conversationUrl: convUrl,
        });
      } else if (stepCounter === 3) {
        // Turn 2 (switched to task mode on SAME session!): edit_project_files is now allowed!
        const writeOut = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [{ tool: 'edit_project_files', arguments: { operations: [{ op: 'create', path: 'new.ts' }] } }],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: writeOut, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Implemented approved plan.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);

  const input = new PassThrough();
  const output = new PassThrough();
  const servePromise = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });

  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      input.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      })}\n`);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let rpcId = 1;
  const callAcp = (method, params) => new Promise((resolve) => {
    const id = rpcId++;
    pending.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    // Verify migrated legacy row survived and can switch to plan mode
    const migrated = store.updateSessionOptions('legacy_s1', { mode: 'plan' });
    assert.equal(migrated.mode, 'plan');

    await callAcp('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const newSess = await callAcp('session/new', { cwd: tmp });
    const sid = newSess.result.sessionId;
    assert.ok(newSess.result.modes.availableModes.some((m) => m.id === 'plan'));

    await callAcp('session/set_mode', { sessionId: sid, modeId: 'plan' });

    const planRes = await callAcp('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: 'Analyze and propose a plan' }],
    });
    assert.equal(planRes.result.stopReason, 'end_turn');
    // Only read_files reached WebCodex during plan mode; edit_project_files was blocked at the gate!
    assert.deepEqual(executedTools.map((t) => t.name), ['read_files']);

    // Switch same session from plan -> task after turn 1 and execute write!
    const switchRes = await callAcp('session/set_mode', { sessionId: sid, modeId: 'task' });
    assert.ok(!switchRes.error);

    const execRes = await callAcp('session/prompt', {
      sessionId: sid,
      prompt: [{ type: 'text', text: 'Go ahead and implement the plan' }],
    });
    assert.equal(execRes.result.stopReason, 'end_turn');
    assert.deepEqual(executedTools.map((t) => t.name), ['read_files', 'edit_project_files']);
  } finally {
    input.end();
    rl.close();
    await servePromise;
    await endpoint.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('STALLED_READ_LOOP fires after 3 fruitless read batches and proactive context rollover hands off touchedFiles & tool outputs cleanly', async () => {
  const guard = createLoopGuardState();
  assert.equal(
    evaluateLoopGuard(guard, [{ name: 'search_project_texts', arguments: { query: 'missing_a' }, isError: false, output: 'No matches found' }]).triggered,
    false,
  );
  assert.equal(
    evaluateLoopGuard(guard, [{ name: 'search_project_texts', arguments: { query: 'missing_b' }, isError: false, output: '(empty tool output)' }]).triggered,
    false,
  );
  const stalled = evaluateLoopGuard(guard, [
    { name: 'search_project_texts', arguments: { query: 'missing_c' }, isError: false, output: '0 matches in workspace' },
  ]);
  assert.equal(stalled.triggered, true);
  assert.equal(stalled.code, 'STALLED_READ_LOOP');

  assert.deepEqual(
    extractTouchedFilesFromBatch([
      { name: 'edit_project_files', isError: false, arguments: { operations: [{ op: 'edit', path: 'src/daemon.mjs' }, { op: 'create', path: 'src/harness.mjs' }] } },
    ]),
    ['src/daemon.mjs', 'src/harness.mjs'],
  );
  assert.equal(shouldProactiveRollover({ tabSteps: 8, tabApproxChars: 1000 }).needed, true);
  assert.equal(shouldProactiveRollover({ tabSteps: 2, tabApproxChars: 62_000 }).needed, true);

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;

  const sentTurns = [];
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [
          { name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
          { name: 'edit_project_files', description: 'Edit files', inputSchema: { type: 'object', properties: {} } },
        ],
        url: '',
        projectRef: 'agent:local:proactive-test',
      };
    },
    async callTool(name) {
      if (name === 'edit_project_files') {
        return { isError: false, output: 'Applied edit to src/feature.ts' };
      }
      return { isError: false, output: 'export const feature = 42;' };
    },
  };

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentTurns.push(payload);
    const nonce = extractPromptNonce(payload.text);
    queueMicrotask(() => {
      const tab1Url = ['https:', '', 'gemini.google.com', 'app', 'conv_proactive_tab1'].join('/');
      const tab2Url = ['https:', '', 'gemini.google.com', 'app', 'conv_proactive_tab2'].join('/');
      if (sentTurns.length === 1) {
        const step1 = [
          'Inspecting and editing src/feature.ts first.',
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [{ tool: 'edit_project_files', arguments: { operations: [{ op: 'edit', path: 'src/feature.ts' }] } }],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: step1, conversationUrl: tab1Url });
      } else if (sentTurns.length === 2) {
        // Step 2 reaches proactiveRolloverSteps=2 -> triggers proactive clean-tab rollover AFTER executing read_files!
        const step2 = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [{ tool: 'read_files', arguments: { items: [{ path: 'src/feature.ts' }] } }],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: step2, conversationUrl: tab1Url });
      } else {
        // Turn 3 MUST open a brand-new tab (newChat: true) carrying touchedFiles AND Latest Local WebCodex Tool Results!
        assert.equal(payload.newChat, true);
        assert.equal(payload.conversationUrl, null);
        assert.match(payload.text, /Context Window Rollover Handoff/);
        assert.match(payload.text, /Touched files \(1\): `src\/feature\.ts`/);
        assert.match(payload.text, /export const feature = 42;/);
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Verified feature = 42 in fresh rolled-over tab.',
          conversationUrl: tab2Url,
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    proactiveRolloverSteps: 2,
    timeoutMs: 800,
  });

  try {
    coordinator.submit({
      taskId: 't_proactive',
      sessionId: 'sess_proactive',
      prompt: 'Update and verify src/feature.ts',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_proactive')?.status === 'completed');
    const done = store.get('t_proactive');
    assert.ok(done.reply.includes('Verified feature = 42 in fresh rolled-over tab.'));
    assert.ok(coordinator.getTaskEvents('t_proactive').some((e) => e.type === 'proactive_rollover'));
  } finally {
    store.close();
  }
});

test('cancel waits for the page to settle instead of returning after the stop click', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const requested = [];
  wsHub.request = async (command, payload) => {
    requested.push({ command, payload });
    if (command === 'SEND_TURN') return { accepted: true };
    if (command === 'CANCEL_TURN') return { cancelled: true, clickedStop: true, settled: false, reason: 'still_generating' };
    return {};
  };
  const logs = [];
  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 5000, log: (e) => logs.push(e) });
  try {
    coordinator.submit({ taskId: 'c1', prompt: 'go', mode: 'task', directory: process.cwd() });
    for (let i = 0; i < 100 && !requested.some((r) => r.command === 'SEND_TURN'); i += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    await coordinator.cancel('c1');
    const cancel = requested.find((r) => r.command === 'CANCEL_TURN');
    assert.ok(cancel);
    assert.ok(logs.some((entry) => entry.event === 'cancel_did_not_settle'));
    assert.equal(store.get('c1').status, 'cancelled');
    // Let the cancelled task fiber finish before the database closes.
    for (let i = 0; i < 200 && coordinator.inFlightTasks.size > 0; i += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
  } finally {
    store.close();
  }
});
