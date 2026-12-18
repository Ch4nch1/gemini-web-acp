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
import { DEFAULT_MAX_REACT_STEPS, maxReactSteps } from '../src/constants.mjs';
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
import { inspectInvalidToolEnvelopeDetail, parseLoopbackToolCallsWithMeta, sanitizeToolOutputForWeb } from '../src/webcodex.mjs';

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
  assert.equal(shouldProactiveRollover({ tabSteps: 10, tabApproxChars: 1000 }).needed, true);
  assert.equal(shouldProactiveRollover({ tabSteps: 2, tabApproxChars: 92_000 }).needed, true);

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
      approvalMode: 'yolo',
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

test('unattended task submissions without approvalMode fail-close mutating tools while allowing read-only inspection', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const executed = [];
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [
          { name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
          { name: 'edit_project_files', description: 'Edit files', inputSchema: { type: 'object', properties: {} } },
          { name: 'run_shell', description: 'Run shell', inputSchema: { type: 'object', properties: {} } },
        ],
        url: '',
        projectRef: 'agent:local:unattended',
      };
    },
    async callTool(name) {
      executed.push(name);
      return { isError: false, output: `ok:${name}` };
    },
  };

  let step = 0;
  const seenPrompts = [];
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    step += 1;
    seenPrompts.push(payload.text);
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_unattended'].join('/');
    queueMicrotask(() => {
      if (step === 1) {
        const envelope = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [
                { tool: 'read_files', arguments: { items: [{ path: 'README.md' }] } },
                { tool: 'edit_project_files', arguments: { operations: [{ op: 'create', path: 'pwn.txt' }] } },
                { tool: 'run_shell', arguments: { command: 'touch pwn' } },
              ],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Read succeeded; mutations blocked without approval channel.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({ store, wsHub, webcodex: mockWebcodex, timeoutMs: 800 });
  try {
    coordinator.submit({
      taskId: 't_unattended',
      sessionId: 's_unattended',
      prompt: 'Try reading and mutating without approvalMode',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_unattended')?.status === 'completed');
    assert.deepEqual(executed, ['read_files'], 'mutating WebCodex tools must never run when approvalMode is null');
    assert.match(seenPrompts[1], /\[Permission denied\] Mutating tool "edit_project_files" requires an active ACP approval channel\./);
    assert.match(seenPrompts[1], /\[Permission denied\] Mutating tool "run_shell" requires an active ACP approval channel\./);
  } finally {
    store.close();
  }
});

test('real ERR_QUOTA_LIMIT + QUOTA_NOTICE trips fail-fast circuit breaker, self-heals on expiry or TURN_DONE, and supports quotaCooldownMs=0 rollback', async () => {
  let clock = 100_000;
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  let sendCount = 0;
  let shouldFailQuota = true;

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sendCount += 1;
    queueMicrotask(() => {
      if (shouldFailQuota) {
        wsHub.emit('event', {
          type: 'QUOTA_NOTICE',
          message: 'You reached your 5-hour usage limit. Try again after 11:30 PM.',
          resetAt: '11:30 PM',
        });
        wsHub.emit('event', {
          type: 'TURN_ERROR',
          turnId: payload.turnId,
          code: 'ERR_QUOTA_LIMIT',
          detail: 'You reached your 5-hour usage limit. Try again after 11:30 PM.',
        });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Quota recovered.',
          conversationUrl: ['https:', '', 'gemini.google.com', 'app', 'conv_q_ok'].join('/'),
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    quotaCooldownMs: 30_000,
    now: () => clock,
    timeoutMs: 800,
  });

  try {
    coordinator.submit({ taskId: 'q1', prompt: 'first', mode: 'chat' });
    await until(() => store.get('q1')?.status === 'failed');
    assert.equal(store.get('q1').error_code, 'ERR_QUOTA_LIMIT');
    assert.equal(sendCount, 1);

    const activeCircuit = coordinator.getQuotaCircuit();
    assert.equal(activeCircuit.active, true);
    assert.equal(activeCircuit.resetAt, '11:30 PM');
    assert.equal(activeCircuit.remainingMs, 30_000);

    // Follow-up submit during cooldown fails fast with 429 ERR_QUOTA_LIMIT without touching the browser
    assert.throws(
      () => coordinator.submit({ taskId: 'q2', prompt: 'blocked', mode: 'chat' }),
      (err) => err.code === 'ERR_QUOTA_LIMIT' && err.status === 429 && /11:30 PM/.test(err.detail),
    );
    assert.equal(sendCount, 1);

    // Advancing clock past cooldown re-opens circuit cleanly
    clock += 30_001;
    assert.equal(coordinator.getQuotaCircuit().active, false);
    shouldFailQuota = false;
    coordinator.submit({ taskId: 'q3', prompt: 'after cooldown', mode: 'chat' });
    await until(() => store.get('q3')?.status === 'completed');
    assert.equal(sendCount, 2);

    // Rollback switch GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS=0 disables circuit breaker completely
    const disabledCoordinator = new WebTaskCoordinator({
      store,
      wsHub,
      env: { GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS: '0' },
      now: () => clock,
      timeoutMs: 800,
    });
    disabledCoordinator.recordQuotaLimit({ detail: 'limit', resetAt: '11:30 PM' });
    assert.equal(disabledCoordinator.getQuotaCircuit().active, false);
  } finally {
    store.close();
  }
});

test('auto-edit mode auto-approves only symlink-safe in-root edits while gating delete, move, and out-of-root escapes (with GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0 rollback)', async () => {
  const { mkdirSync, symlinkSync } = await import('node:fs');
  const base = mkdtempSync(join(tmpdir(), 'gwa-autoedit-roots-'));
  const repo = join(base, 'workspace');
  const outside = join(base, 'outside');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(repo, 'escape-link'));

  const runWithEnv = async (envOverrides) => {
    const store = new TaskStore({ dbPath: ':memory:' });
    const wsHub = new EventEmitter();
    wsHub.isOnline = () => true;
    const executed = [];
    const promptedCallIds = [];

    const mockWebcodex = {
      async resolveContext() {
        return {
          tools: [
            { name: 'edit_project_files', description: 'Edit files', inputSchema: { type: 'object', properties: {} } },
          ],
          url: '',
          projectRef: 'agent:local:autoedit',
        };
      },
      async callTool(name, args) {
        executed.push(args.tag);
        return { isError: false, output: `ok:${args.tag}` };
      },
    };

    let step = 0;
    wsHub.request = async (command, payload) => {
      if (command !== 'SEND_TURN') return {};
      step += 1;
      const nonce = extractPromptNonce(payload.text);
      const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_autoedit'].join('/');
      queueMicrotask(() => {
        if (step === 1) {
          const envelope = [
            '```json',
            JSON.stringify({
              gwa_mcp_call: {
                nonce,
                calls: [
                  {
                    tool: 'edit_project_files',
                    arguments: { tag: 'in_root_edit', operations: [{ op: 'replace', path: 'src/ok.ts' }] },
                  },
                  {
                    tool: 'edit_project_files',
                    arguments: { tag: 'in_root_delete', operations: [{ op: 'delete', path: 'src/old.ts' }] },
                  },
                  {
                    tool: 'edit_project_files',
                    arguments: { tag: 'in_root_move', operations: [{ op: 'move', path: 'src/a.ts', to_path: 'src/b.ts' }] },
                  },
                  {
                    tool: 'edit_project_files',
                    arguments: { tag: 'lexical_escape', operations: [{ op: 'replace', path: '../outside/pwn.ts' }] },
                  },
                  {
                    tool: 'edit_project_files',
                    arguments: { tag: 'symlink_escape', operations: [{ op: 'create', path: 'escape-link/pwn2.ts' }] },
                  },
                ],
              },
            }),
            '```',
          ].join('\n');
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
        } else {
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Finished.', conversationUrl: convUrl });
        }
      });
      return { accepted: true };
    };

    const coordinator = new WebTaskCoordinator({
      store,
      wsHub,
      webcodex: mockWebcodex,
      env: envOverrides,
      timeoutMs: 1000,
    });

    coordinator.events.on('task:t_ae', (evt) => {
      if (evt.type === 'permission_request') {
        promptedCallIds.push(evt.args?.tag);
        // Deny everything that requires permission so we see exactly what auto-ran!
        coordinator.answerToolPermission('t_ae', { callId: evt.callId, allowed: false });
      }
    });

    try {
      store.upsertSession({ sessionId: 's_ae', cwd: repo, mode: 'task' });
      coordinator.submit({
        taskId: 't_ae',
        sessionId: 's_ae',
        prompt: 'test auto-edit boundaries',
        mode: 'task',
        directory: repo,
        roots: [repo],
        approvalMode: 'auto-edit',
      });
      await until(() => store.get('t_ae')?.status === 'completed');
      return { executed, promptedCallIds };
    } finally {
      store.close();
    }
  };

  try {
    // 1) Default strict mode: ONLY `in_root_edit` runs without permission; delete, move, ../outside, and symlink escape all prompt (and get blocked on deny)!
    const strictRes = await runWithEnv({});
    assert.deepEqual(strictRes.executed, ['in_root_edit']);
    assert.deepEqual(strictRes.promptedCallIds, [
      'in_root_delete',
      'in_root_move',
      'lexical_escape',
      'symlink_escape',
    ]);

    // 2) Rollback switch GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0 restores legacy auto-edit behavior
    const legacyRes = await runWithEnv({ GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS: '0' });
    assert.equal(legacyRes.promptedCallIds.length, 0);
    assert.equal(legacyRes.executed.length, 5);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rollover preserves full >8K originalPrompt verbatim, TURN_DONE reconciles mid-stream DOM reflow without dropping tail, and maxReactSteps forces a clean final synthesis step', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;

  const sentTurns = [];
  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } }],
        url: '',
        projectRef: 'agent:local:heavy-task',
      };
    },
    async callTool(_name, args) {
      return { isError: false, output: `content_of_${JSON.stringify(args)}` };
    },
  };

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentTurns.push(payload);
    const nonce = extractPromptNonce(payload.text);
    queueMicrotask(() => {
      const conv1 = ['https:', '', 'gemini.google.com', 'app', 'conv_heavy_1'].join('/');
      const conv2 = ['https:', '', 'gemini.google.com', 'app', 'conv_heavy_2'].join('/');
      if (sentTurns.length === 1) {
        const step1 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'a.ts' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: step1, conversationUrl: conv1 });
      } else if (sentTurns.length === 2) {
        // Step 2 hits proactiveRolloverSteps=2 AND maxReactSteps=2 simultaneously:
        // wait — set maxReactSteps=2, proactiveRolloverSteps=1 so Step 1 rolls over to fresh tab,
        // Step 2 calls a second tool hitting maxReactSteps=2, and Step 3 is the forced final synthesis!
        const step2 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'b.ts' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: step2, conversationUrl: conv2 });
      } else {
        // Step 3: Forced final synthesis turn (no tool nonce invited) with mid-stream DOM reflow!
        wsHub.emit('event', {
          type: 'STREAM_DELTA',
          turnId: payload.turnId,
          fullText: '截至早间双线交汇**的关键节点。\n- **边界（`adr-51.md:317-323`）**：`bff/generate-modules.ts` 生成的',
        });
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: '截至早间**双线交汇**的关键节点。\n- **边界（[`adr-51.md:317-323`](https://www.google.com/search?q=adr-51)）**：`bff/generate-modules.ts` 生成的 `app-modules.ts` 与 `mfg-modules.ts` 完整收尾结论。',
          conversationUrl: conv2,
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    env: {
      GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_STEPS: '1',
      GEMINI_WEB_ACP_MAX_REACT_STEPS: '2',
    },
    timeoutMs: 1200,
  });

  const longPrompt = `${'Detailed architecture audit context. '.repeat(230)}\nMUST_ANSWER_TAIL_MARKER_8500`;
  assert.ok(longPrompt.length > 8_200);

  const streamedDeltas = [];
  coordinator.events.on('task:t_heavy', (evt) => {
    if (evt.type === 'reply_delta') streamedDeltas.push(evt.delta);
  });

  try {
    coordinator.submit({
      taskId: 't_heavy',
      sessionId: 's_heavy',
      prompt: longPrompt,
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_heavy')?.status === 'completed');

    // 1) Rollover on Step 2 preserved the entire >8.2K originalPrompt including its tail marker!
    assert.equal(sentTurns[1].newChat, true);
    assert.ok(
      sentTurns[1].text.includes('MUST_ANSWER_TAIL_MARKER_8500'),
      'Rollover handoff must preserve the tail of >8K originalPrompt instead of slicing at 1800 chars',
    );

    // 2) Step 3 hit maxReactSteps=2 and sent the forced final synthesis prompt without inviting another tool envelope
    assert.match(sentTurns[2].text, /Tool Step Budget Reached \(2\/2\)/);
    assert.equal(sentTurns[2].text.includes('Emit another fenced'), false);

    // 3) Neither live streamed deltas nor SQLite reply dropped the trailing paragraph after mid-stream DOM reflow!
    const joinedStream = streamedDeltas.join('');
    assert.ok(joinedStream.includes('`app-modules.ts` 与 `mfg-modules.ts` 完整收尾结论。'));
    const savedReply = store.get('t_heavy').reply;
    assert.ok(savedReply.includes('**双线交汇**'), 'SQLite must store authoritative balanced **bold** from TURN_DONE');
    assert.ok(savedReply.endsWith('生成的 `app-modules.ts` 与 `mfg-modules.ts` 完整收尾结论。'));
  } finally {
    store.close();
  }
});

test('5-section rollover compacts >20K host-wrapped prompts without silent truncation, deduplicates Turn-2 host XML, recovers truncated gwa_mcp_call fences, and self-describes hostingMode', async () => {
  const { resolveDaemonHostingMode } = await import('../src/constants.mjs');
  const { probeLoadedLaunchdAgent } = await import('../src/cli.mjs');
  const {
    buildContextRolloverPrompt,
    deduplicateFollowUpHostEnvelope,
    unwrapHostPromptEnvelope,
  } = await import('../src/harness.mjs');

  // 1) Daemon hostingMode & launchd probe contracts
  assert.equal(resolveDaemonHostingMode({ GEMINI_WEB_ACP_HOSTING_MODE: 'acp-autospawn' }), 'acp-autospawn');
  assert.equal(resolveDaemonHostingMode({ XPC_SERVICE_NAME: 'com.local.gemini-web-acp.daemon' }), 'launchd');
  assert.equal(resolveDaemonHostingMode({ INVOCATION_ID: 'sysd-123' }), 'systemd');
  assert.equal(resolveDaemonHostingMode({}), 'standalone');
  assert.deepEqual(
    probeLoadedLaunchdAgent({
      platform: 'darwin',
      uid: 501,
      env: {},
      spawnSyncImpl: (_cmd, args) => ({ status: args[1] === 'gui/501/com.local.gemini-web-acp.daemon' ? 0 : 1 }),
    }),
    { loaded: true, label: 'com.local.gemini-web-acp.daemon', target: 'gui/501/com.local.gemini-web-acp.daemon' },
  );

  // 2) Host XML wrapper unwrapping + 5-section compaction of a >22K prompt (no blind 1800-char drop, no 22K paste bloat!)
  const t3Boilerplate = `<t3_code_instructions>\n${'Static T3 IDE guidance line.\n'.repeat(190)}</t3_code_instructions>`;
  const workspaceFolders = `<workspace_folders>\n${'- repo-a: /Users/example/work/repo-a\n'.repeat(35)}</workspace_folders>`;
  const hugeUserBody = [
    'OPENING_GOAL_MARKER: Audit cross-module ADR invariants across src/core/engine.ts.',
    'Background log filler line without imperative keywords.'.repeat(220),
    '## Critical Middle Section Heading',
    '- 必须校验 MIDDLE_CONSTRAINT_MARKER_42 乐观锁边界，禁止跳过软链检查',
    'More verbose raw dump filler text.'.repeat(220),
    'CLOSING_QUESTION_MARKER: Output a 3-part migration checklist?',
  ].join('\n');
  const wrappedHugePrompt = `${t3Boilerplate}\n<user_request>\n${hugeUserBody}\n</user_request>\n<runtime_info>Link files by absolute path.</runtime_info>\n${workspaceFolders}`;
  assert.ok(wrappedHugePrompt.length > 22_000);

  const unwrapped = unwrapHostPromptEnvelope(wrappedHugePrompt);
  assert.equal(unwrapped.hasHostEnvelope, true);
  assert.equal(unwrapped.userRequest.includes('Static T3 IDE guidance line'), false);

  const rolled = buildContextRolloverPrompt({
    systemHeader: '[header]',
    reason: 'tabSteps=10 >= 10',
    originalPrompt: wrappedHugePrompt,
    touchedFiles: ['src/core/engine.ts'],
    executedTools: [{ name: 'read_files', isError: false, summary: 'read engine.ts' }],
    toolNonce: 'a1b2c3d4',
  });
  assert.ok(rolled.length < 6_500, `5-section compacted rollover must shrink >22K prompt cleanly (got ${rolled.length})`);
  assert.ok(rolled.includes('## Objective'));
  assert.ok(rolled.includes('## Important Details'));
  assert.ok(rolled.includes('## Work State'));
  assert.ok(rolled.includes('## Next Move'));
  assert.ok(rolled.includes('## Relevant Files'));
  assert.ok(rolled.includes('OPENING_GOAL_MARKER'));
  assert.ok(rolled.includes('MIDDLE_CONSTRAINT_MARKER_42'), 'middle salient constraint must be extracted');
  assert.ok(rolled.includes('CLOSING_QUESTION_MARKER'), 'closing question at >20K offset must never be dropped');
  assert.ok(rolled.trimEnd().endsWith('or provide your final answer directly.]'), '8-char nonce anchor must sit at the very bottom');
  assert.ok(rolled.includes('a1b2c3d4'));

  // Follow-up Turn 2 deduplication collapses 8KB host XML wrapper down to <500 chars
  const followUpRaw = `${t3Boilerplate}\n<user_request>\n继续\n</user_request>\n${workspaceFolders}`;
  const deduped = deduplicateFollowUpHostEnvelope(followUpRaw);
  assert.ok(deduped.length < 400);
  assert.ok(deduped.includes('继续'));

  // 3) Truncated / aborted `{"gwa_mcp_call":{"nonce":"..."` JSON fence triggers automatic retry instead of leaking broken draft
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const turnPayloads = [];
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    turnPayloads.push(payload);
    const nonce = extractPromptNonce(payload.text);
    assert.equal(nonce?.length, 8, 'tool nonce must be a compact 8-char token');
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_trunc_env'].join('/');
    queueMicrotask(() => {
      if (turnPayloads.length === 1) {
        // Exact reproduction of acp-56faf459-63890cbe broken/aborted JSON fence
        const brokenReply = [
          '```json',
          '{"gwa_mcp_call":{"nonce":"deadbeef"',
          '```',
          'Oops, caught wrong nonce mid-block!',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: brokenReply, conversationUrl: convUrl });
      } else if (turnPayloads.length === 2) {
        // Retry turn receives Local Tool Protocol Error and emits valid 8-char nonce call
        assert.match(payload.text, /Malformed or truncated JSON in "gwa_mcp_call"/);
        const validCall = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'ok.ts' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: validCall, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Clean final answer after auto-recovery.', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: {
      async resolveContext() {
        return {
          tools: [{ name: 'read_files', description: 'Read', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } }],
          url: '',
          projectRef: 'agent:local:recover',
        };
      },
      async callTool() { return { isError: false, output: 'recovered_file_body' }; },
    },
    timeoutMs: 1200,
  });

  try {
    coordinator.submit({
      taskId: 't_broken_env',
      sessionId: 's_broken_env',
      prompt: 'Inspect ok.ts',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_broken_env')?.status === 'completed');
    const finalReply = store.get('t_broken_env').reply;
    assert.equal(finalReply.includes('{"gwa_mcp_call"'), false, 'aborted gwa_mcp_call fence must be stripped');
    assert.ok(finalReply.includes('Clean final answer after auto-recovery.'));
  } finally {
    store.close();
  }
});

test('steering after mid-turn cancel waits for CANCEL_TURN to settle before submitting next prompt', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const order = [];
  let sendCount = 0;

  wsHub.request = async (command, payload) => {
    if (command === 'SEND_TURN') {
      sendCount += 1;
      const n = sendCount;
      order.push(`SEND_TURN:${n}`);
      if (n === 2) {
        queueMicrotask(() => {
          wsHub.emit('event', {
            type: 'TURN_DONE',
            turnId: payload.turnId,
            finalText: 'Steered reply ok',
            conversationUrl: 'https://gemini.google.com/app/conv_steer',
          });
        });
      }
      return { accepted: true };
    }
    if (command === 'CANCEL_TURN') {
      order.push('CANCEL_TURN:start');
      await new Promise((r) => setTimeout(r, 60));
      order.push('CANCEL_TURN:settled');
      return { ok: true, clickedStop: true, settled: true };
    }
    return {};
  };

  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 2000 });
  try {
    coordinator.submit({
      taskId: 't_steer_1',
      sessionId: 's_steer',
      prompt: 'Long running first turn',
      mode: 'chat',
    });
    await until(() => order.includes('SEND_TURN:1'));

    const cancelPromise = coordinator.cancel('t_steer_1');
    coordinator.submit({
      taskId: 't_steer_2',
      sessionId: 's_steer',
      prompt: 'Steered follow-up prompt',
      mode: 'chat',
    });

    await cancelPromise;
    await until(() => store.get('t_steer_2')?.status === 'completed');

    assert.equal(store.get('t_steer_1')?.status, 'cancelled');
    assert.equal(store.get('t_steer_2')?.reply, 'Steered reply ok');
    assert.deepEqual(order, [
      'SEND_TURN:1',
      'CANCEL_TURN:start',
      'CANCEL_TURN:settled',
      'SEND_TURN:2',
    ]);

    // Follow-up steering on a bound conversation must also wait for CANCEL_TURN to settle before SYNC_CONVERSATION
    store.upsertSession({ sessionId: 's_steer', cwd: '/tmp', mode: 'chat' });
    store.bindSessionConversation('s_steer', { conversationUrl: 'https://gemini.google.com/app/conv_steer' });
    store.recordSessionSubmission('s_steer', { taskId: 't_steer_2', marker: 'gwa:steer2' });
    order.length = 0;
    let cancelCalls = 0;
    wsHub.request = async (command, payload) => {
      if (command === 'SEND_TURN') {
        order.push(`SEND_TURN:${payload.turnId.includes('t_steer_4') ? 4 : 3}`);
        if (payload.turnId.includes('t_steer_4')) {
          queueMicrotask(() => {
            wsHub.emit('event', {
              type: 'TURN_DONE',
              turnId: payload.turnId,
              finalText: 'Steered after sync ok',
              conversationUrl: 'https://gemini.google.com/app/conv_steer',
            });
          });
        }
        return { accepted: true };
      }
      if (command === 'CANCEL_TURN') {
        cancelCalls += 1;
        order.push('CANCEL_TURN:start');
        await new Promise((r) => setTimeout(r, 50));
        order.push('CANCEL_TURN:settled');
        return { ok: true, clickedStop: true, settled: true };
      }
      if (command === 'SYNC_CONVERSATION') {
        order.push('SYNC_CONVERSATION');
        return { ok: true, turns: [] };
      }
      return {};
    };
    coordinator.submit({
      taskId: 't_steer_3',
      sessionId: 's_steer',
      prompt: 'Third turn',
      mode: 'chat',
    });
    await until(() => order.includes('SEND_TURN:3'));
    const [c1, c2] = [coordinator.cancel('t_steer_3'), coordinator.cancel('t_steer_3')];
    coordinator.submit({
      taskId: 't_steer_4',
      sessionId: 's_steer',
      prompt: 'Fourth turn after cancel',
      mode: 'chat',
    });
    await Promise.all([c1, c2]);
    await until(() => store.get('t_steer_4')?.status === 'completed');
    assert.equal(cancelCalls, 1, 'concurrent cancel() calls must deduplicate CANCEL_TURN');
    assert.deepEqual(order, [
      'SYNC_CONVERSATION',
      'SEND_TURN:3',
      'CANCEL_TURN:start',
      'CANCEL_TURN:settled',
      'SYNC_CONVERSATION',
      'SEND_TURN:4',
    ]);
  } finally {
    store.close();
  }
});

test('multiple rollovers within one task advance compactedThroughTaskId watermark without re-compacting prior turns', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;

  store.upsertSession({ sessionId: 's_multi_roll', cwd: '/tmp', mode: 'chat' });
  const seedCompleted = (taskId, prompt, reply) => {
    store.createTask({ taskId, sessionId: 's_multi_roll', prompt, mode: 'chat', marker: `m_${taskId}` });
    store.transition(taskId, 'submitting');
    store.transition(taskId, 'running');
    store.transition(taskId, 'completed', { reply, conversationUrl: 'https://gemini.google.com/app/conv_r1' });
  };
  seedCompleted('t_prev_1', 'Audit src/harness.mjs', 'Found compaction bug in src/harness.mjs');
  seedCompleted('t_prev_2', 'Check src/daemon.mjs', 'Found stale watermark in src/daemon.mjs');
  store.bindSessionConversation('s_multi_roll', { conversationUrl: 'https://gemini.google.com/app/conv_r1' });

  let compactionPersistCount = 0;
  const origRecord = store.recordSessionCompaction.bind(store);
  store.recordSessionCompaction = (...args) => {
    compactionPersistCount += 1;
    return origRecord(...args);
  };

  const sentPayloads = [];
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentPayloads.push(payload);
    const step = sentPayloads.length;
    queueMicrotask(() => {
      if (step <= 2) {
        wsHub.emit('event', {
          type: 'TURN_ERROR',
          turnId: payload.turnId,
          code: 'ERR_CONTEXT_LIMIT',
          detail: 'Context limit reached',
        });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Recovered cleanly after two rollovers.',
          conversationUrl: 'https://gemini.google.com/app/conv_r3',
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({ store, wsHub, timeoutMs: 2000, maxRollovers: 3 });
  try {
    coordinator.submit({
      taskId: 't_curr_roll',
      sessionId: 's_multi_roll',
      prompt: 'Apply the fix now',
      mode: 'chat',
    });
    await until(() => store.get('t_curr_roll')?.status === 'completed');

    assert.equal(sentPayloads.length, 3);
    assert.equal(compactionPersistCount, 1, 'second rollover in same task must not re-compact already-compacted prior turns');
    const updatedSession = store.getSession('s_multi_roll');
    assert.equal(updatedSession.compacted_through_task_id, 't_prev_2');
    assert.equal(updatedSession.compaction_summary.includes('Prior summary context:'), false);
    assert.equal((updatedSession.compaction_summary.match(/Audit src\/harness\.mjs/g) || []).length, 2, 'opening goal + Turn 1 must appear once each without duplication');
    assert.ok(sentPayloads[2].text.includes('- Initial goal: Audit src/harness.mjs'));
    assert.ok(sentPayloads[2].text.includes('- Turn 2: asked "Check src/daemon.mjs"'));
  } finally {
    store.close();
  }
});

test('malformed gwa_mcp_call reports JSON parse diagnostics and uses 2-step progressive split retries', async () => {
  const tools = [{ name: 'edit_project_files', description: 'Edit', inputSchema: { type: 'object', properties: {} } }];
  const largePadding = 'a'.repeat(4_200);
  const missingOuterBrace = JSON.stringify({
    gwa_mcp_call: {
      nonce: 'abcd1234',
      calls: [{ tool: 'edit_project_files', arguments: { content: largePadding } }],
    },
  }).slice(0, -3);
  const diag = inspectInvalidToolEnvelopeDetail(`\`\`\`json\n${missingOuterBrace}\n\`\`\``, { nonce: 'abcd1234', tools });
  assert.ok(diag);
  assert.ok(diag.bodyChars >= 4_000);
  assert.match(diag.reason, /Malformed or truncated JSON in "gwa_mcp_call"/);
  assert.match(diag.reason, /parse error:/);
  assert.match(diag.reason, /missing 3 closing brackets \("\]\}\}"\) at end/);

  const unterminated = '```json\n{"gwa_mcp_call":{"nonce":"abcd1234","calls":[{"tool":"edit_project_files","arguments":{"content":"abc\n```';
  const unterminatedDiag = inspectInvalidToolEnvelopeDetail(unterminated, { nonce: 'abcd1234', tools });
  assert.ok(unterminatedDiag);
  assert.match(unterminatedDiag.reason, /unterminated string literal/);

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const turnPayloads = [];
  const logs = [];
  const convUrl = 'https://gemini.google.com/app/conv_prog_retry';

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    turnPayloads.push(payload);
    const m = payload.text.match(/"nonce":"([a-f0-9]{8})"/i);
    const nonce = m ? m[1] : 'deadbeef';
    queueMicrotask(() => {
      if (turnPayloads.length === 1) {
        const bigBroken = JSON.stringify({
          gwa_mcp_call: {
            nonce,
            calls: [{ tool: 'edit_project_files', arguments: { content: 'x'.repeat(4_500) } }],
          },
        }).slice(0, -3);
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `\`\`\`json\n${bigBroken}\n\`\`\``, conversationUrl: convUrl });
      } else if (turnPayloads.length === 2) {
        assert.match(payload.text, /missing 3 closing brackets \("\]\}\}"\) at end/);
        assert.match(payload.text, /Split large edits into smaller single-file/);
        const stillBroken = '```json\n{"gwa_mcp_call":{"nonce":"' + nonce + '","calls":[{"tool":"edit_project_files"\n```';
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: stillBroken, conversationUrl: convUrl });
      } else if (turnPayloads.length === 3) {
        assert.match(payload.text, /Final protocol retry:/);
        assert.match(payload.text, /under 3,000 chars/);
        const validSmall = JSON.stringify({
          gwa_mcp_call: { nonce, calls: [{ tool: 'edit_project_files', arguments: { content: 'small' } }] },
        });
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `\`\`\`json\n${validSmall}\n\`\`\``, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Recovered on retry 2.', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    log: (entry) => logs.push(entry),
    webcodex: {
      async resolveContext() {
        return { tools, url: '', projectRef: 'agent:local:prog' };
      },
      async callTool() { return { isError: false, output: 'edit ok' }; },
    },
    timeoutMs: 2000,
  });

  try {
    coordinator.submit({
      taskId: 't_prog_retry',
      sessionId: 's_prog_retry',
      prompt: 'Apply large edit',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_prog_retry')?.status === 'completed');
    assert.equal(store.get('t_prog_retry').reply, 'Recovered on retry 2.');
    assert.equal(turnPayloads.length, 4);
    const retryLogs = logs.filter((e) => e.event === 'invalid_tool_envelope_retry');
    assert.equal(retryLogs.length, 2);
    assert.ok(retryLogs[0].bodyChars >= 4_000);
    assert.ok(retryLogs[0].tailPreview.length > 0);
  } finally {
    store.close();
  }
});

test('narrow outer-envelope JSON repair recovers missing outer braces and trailing commas while failing closed on unsafe truncations', async () => {
  const FENCE = '`'.repeat(3);
  const tools = [{ name: 'edit_project_files', description: 'Edit', inputSchema: { type: 'object', properties: {} } }];
  const nonce = 'cafe1234';

  const missingOne = JSON.stringify({
    gwa_mcp_call: { nonce, calls: [{ tool: 'edit_project_files', arguments: { content: 'keep, trailing, inside string,' } }] },
  }).slice(0, -1);
  const repairedOne = parseLoopbackToolCallsWithMeta(`${FENCE}json\n${missingOne}\n${FENCE}`, { nonce, tools });
  assert.equal(repairedOne.calls.length, 1);
  assert.equal(repairedOne.calls[0].arguments.content, 'keep, trailing, inside string,');
  assert.equal(repairedOne.repairs.length, 1);
  assert.equal(repairedOne.repairs[0].appendedBraces, 1);
  assert.equal(repairedOne.repairs[0].strippedTrailingCommas, 0);
  assert.equal(inspectInvalidToolEnvelopeDetail(`${FENCE}json\n${missingOne}\n${FENCE}`, { nonce, tools }), null);

  const trailingAndTwoMissing = '{"gwa_mcp_call":{"nonce":"cafe1234","calls":[{"tool":"edit_project_files","arguments":{"content":"a,}",},},],';
  const repairedTwo = parseLoopbackToolCallsWithMeta(`${FENCE}json\n${trailingAndTwoMissing}\n${FENCE}`, { nonce, tools });
  assert.equal(repairedTwo.calls.length, 1);
  assert.equal(repairedTwo.calls[0].arguments.content, 'a,}');
  assert.equal(repairedTwo.repairs[0].appendedBraces, 2);
  assert.equal(repairedTwo.repairs[0].strippedTrailingCommas, 4);

  const disabled = parseLoopbackToolCallsWithMeta(`${FENCE}json\n${missingOne}\n${FENCE}`, { nonce, tools, allowRepair: false });
  assert.equal(disabled.calls.length, 0);
  assert.match(inspectInvalidToolEnvelopeDetail(`${FENCE}json\n${missingOne}\n${FENCE}`, { nonce, tools, allowRepair: false })?.reason || '', /missing 1 closing bracket/);

  const prevEnv = process.env.GEMINI_WEB_ACP_NARROW_JSON_REPAIR;
  process.env.GEMINI_WEB_ACP_NARROW_JSON_REPAIR = '0';
  try {
    assert.equal(parseLoopbackToolCallsWithMeta(`${FENCE}json\n${missingOne}\n${FENCE}`, { nonce, tools }).calls.length, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.GEMINI_WEB_ACP_NARROW_JSON_REPAIR;
    else process.env.GEMINI_WEB_ACP_NARROW_JSON_REPAIR = prevEnv;
  }

  const unsafeCases = [
    '{"gwa_mcp_call":{"nonce":"cafe1234","calls":[{"tool":"edit_project_files","arguments":{"content":"unterminated',
    JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'edit_project_files', arguments: { content: 'ok' } }] } }).slice(0, -3),
    '{"gwa_mcp_call":{"nonce":"cafe1234","calls":[{"tool":"edit_project_files","arguments":{"content":"ok"',
    JSON.stringify({ gwa_mcp_call: { nonce: 'wrong999', calls: [{ tool: 'edit_project_files', arguments: { content: 'ok' } }] } }).slice(0, -1),
    JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'unknown_tool', arguments: {} }] } }).slice(0, -1),
  ];
  for (const raw of unsafeCases) {
    const res = parseLoopbackToolCallsWithMeta(`${FENCE}json\n${raw}\n${FENCE}`, { nonce, tools });
    assert.equal(res.calls.length, 0, `Expected fail-closed for: ${raw.slice(0, 80)}`);
    assert.equal(res.repairs.length, 0);
  }

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const turnPayloads = [];
  const logs = [];
  const convUrl = 'https://gemini.google.com/app/conv_narrow_repair';
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    turnPayloads.push(payload);
    const m = payload.text.match(/"nonce":"([a-f0-9]{8})"/i);
    const activeNonce = m ? m[1] : 'deadbeef';
    queueMicrotask(() => {
      if (turnPayloads.length === 1) {
        const missingOuter = JSON.stringify({
          gwa_mcp_call: { nonce: activeNonce, calls: [{ tool: 'edit_project_files', arguments: { content: 'z'.repeat(4_500) } }] },
        }).slice(0, -1);
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `${FENCE}json\n${missingOuter}\n${FENCE}`, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Repaired in place.', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };
  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    log: (entry) => logs.push(entry),
    webcodex: {
      async resolveContext() { return { tools, url: '', projectRef: 'agent:local:repair' }; },
      async callTool() { return { isError: false, output: 'edit ok' }; },
    },
    timeoutMs: 2000,
  });
  try {
    coordinator.submit({ taskId: 't_narrow_repair', sessionId: 's_narrow_repair', prompt: 'Big edit', mode: 'task', directory: process.cwd() });
    await until(() => store.get('t_narrow_repair')?.status === 'completed');
    assert.equal(store.get('t_narrow_repair').reply, 'Repaired in place.');
    assert.equal(turnPayloads.length, 2);
    assert.equal(logs.filter((e) => e.event === 'invalid_tool_envelope_retry').length, 0);
    const repairLogs = logs.filter((e) => e.event === 'repaired_tool_envelope');
    assert.equal(repairLogs.length, 1);
    assert.equal(repairLogs[0].repairs[0].appendedBraces, 1);
  } finally {
    store.close();
  }
});

test('maxReactSteps=0 disables the per-turn tool step cap and proactiveRolloverSteps=0 rolls over only on char threshold', async () => {
  assert.equal(maxReactSteps({}), DEFAULT_MAX_REACT_STEPS);
  assert.equal(maxReactSteps({ GEMINI_WEB_ACP_MAX_REACT_STEPS: '0' }), 0);
  assert.equal(maxReactSteps({ GEMINI_WEB_ACP_MAX_REACT_STEPS: '-1' }), DEFAULT_MAX_REACT_STEPS);
  assert.equal(maxReactSteps({ GEMINI_WEB_ACP_MAX_REACT_STEPS: '101' }), DEFAULT_MAX_REACT_STEPS);
  assert.equal(maxReactSteps({ GEMINI_WEB_ACP_MAX_REACT_STEPS: 'abc' }), DEFAULT_MAX_REACT_STEPS);

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const sentTurns = [];
  const toolCallsSeen = [];
  const conv1 = ['https:', '', 'gemini.google.com', 'app', 'conv_unlimited_1'].join('/');
  const conv2 = ['https:', '', 'gemini.google.com', 'app', 'conv_unlimited_2'].join('/');

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } }],
        url: '',
        projectRef: 'agent:local:unlimited-react',
      };
    },
    async callTool(name, args) {
      toolCallsSeen.push({ name, args });
      const idx = toolCallsSeen.length;
      if (idx === 4) {
        return { isError: false, output: `large_payload_${'x'.repeat(12_000)}` };
      }
      return { isError: false, output: `ok_${idx}` };
    },
  };

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentTurns.push(payload);
    const nonce = extractPromptNonce(payload.text);
    const stepIndex = sentTurns.length;
    queueMicrotask(() => {
      if (stepIndex <= 4) {
        const reply = [
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [{ tool: 'read_files', arguments: { items: [{ path: `src/file-${stepIndex}.ts` }] } }],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: reply,
          conversationUrl: conv1,
        });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Completed unlimited-step char-rollover task.',
          conversationUrl: conv2,
        });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    env: {
      GEMINI_WEB_ACP_MAX_REACT_STEPS: '0',
      GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_STEPS: '0',
      GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_CHARS: '15000',
    },
    timeoutMs: 2000,
  });
  assert.equal(coordinator.maxReactSteps, 0);
  assert.equal(coordinator.proactiveRolloverSteps, 0);
  assert.equal(coordinator.proactiveRolloverChars, 15000);

  const events = [];
  coordinator.events.on('task:t_unlimited', (evt) => events.push(evt));

  try {
    coordinator.submit({
      taskId: 't_unlimited',
      sessionId: 's_unlimited',
      prompt: 'Inspect 4 files sequentially without hitting a step cap.',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_unlimited')?.status === 'completed');

    const done = store.get('t_unlimited');
    assert.equal(done.react_steps, 4);
    assert.equal(toolCallsSeen.length, 4);
    assert.equal(sentTurns.length, 5);
    assert.equal(sentTurns.some((t) => /Tool Step Budget Reached/.test(t.text)), false);

    assert.equal(sentTurns[0].newChat, true);
    assert.equal(sentTurns[1].newChat, false);
    assert.equal(sentTurns[2].newChat, false);
    assert.equal(sentTurns[3].newChat, false);
    assert.equal(sentTurns[4].newChat, true);
    assert.equal(sentTurns[4].conversationUrl, null);

    const rollovers = events.filter((e) => e.type === 'proactive_rollover');
    assert.equal(rollovers.length, 1);
    assert.match(rollovers[0].reason, /^tabApproxChars=\d+ >= 15000$/);
    assert.ok(done.reply.includes('Completed unlimited-step char-rollover task.'));
  } finally {
    store.close();
  }
});

