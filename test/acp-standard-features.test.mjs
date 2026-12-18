import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildReleaseBundle } from '../scripts/build-release.mjs';
import { createDaemonBackend, serveAcp } from '../src/acp.mjs';
import {
  buildAcpFormElicitationPayload,
  executeBuiltinWorkspaceTool,
  normalizeAcpPlanEntries,
  parseAcpElicitationResponse,
} from '../src/builtin-tools.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import {
  buildDeterministicCompactionSummary,
  buildFiveSectionRolloverState,
  buildSessionCompactionPrompt,
  splitTasksForCompaction,
} from '../src/harness.mjs';
import { TaskStore } from '../src/store.mjs';
import { LoopbackWebCodexClient } from '../src/webcodex.mjs';

function extractPromptNonce(text) {
  const m1 = String(text || '').match(/Call nonce for this prompt:\s*([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = String(text || '').match(/nonce=([a-zA-Z0-9_-]+)/);
  return m2 ? m2[1] : null;
}

function createBidirectionalAcpPeer(acpInput, acpOutput, { onClientRequest } = {}) {
  const rl = readline.createInterface({ input: acpOutput, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];
  const clientRequests = [];

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method && msg.id === undefined) {
      notifications.push(msg);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      clientRequests.push(msg);
      Promise.resolve(onClientRequest ? onClientRequest(msg) : null)
        .then((res) => {
          if (res && res.__rpcError) {
            acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: res.__rpcError })}\n`);
          } else {
            acpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: res ?? {} })}\n`);
          }
        });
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
    clientRequests,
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

test('Phase 1: SQLite v0.2.0 schema migrates compaction/fork columns cleanly and opencode 5-section split preserves newest 30% whole turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-compact-mig-'));
  const file = join(dir, 'legacy-v020.sqlite3');
  try {
    const rawDb = new DatabaseSync(file);
    rawDb.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        roots_json TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('task', 'plan', 'chat')),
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
      INSERT INTO sessions VALUES (
        's-legacy', '/tmp', '["/tmp"]', 'task', 'Carbon', 'loopback', '/tmp',
        NULL, NULL, NULL, NULL, NULL, NULL, 'Legacy Chat', 0, 2, 1000, 1000
      );
    `);
    rawDb.close();

    const store = new TaskStore({ dbPath: file });
    try {
      const migrated = store.getSession('s-legacy');
      assert.equal(migrated.model, 'Carbon');
      assert.equal(migrated.compaction_summary, null);
      assert.equal(migrated.forked_from_session_id, null);

      const turns = [
        { task_id: 't1', prompt: 'Audit src/acp.mjs'.padEnd(900, ' '), reply: 'Found 3 routes in src/acp.mjs'.padEnd(1100, ' ') },
        { task_id: 't2', prompt: 'Refactor src/store.mjs'.padEnd(900, ' '), reply: 'Updated SQLite schema in src/store.mjs'.padEnd(1100, ' ') },
        { task_id: 't3', prompt: 'Verify tests in test/ws-multitab.test.mjs'.padEnd(500, ' '), reply: 'All green'.padEnd(500, ' ') },
      ];
      const split = splitTasksForCompaction(turns);
      assert.deepEqual(split.head.map((t) => t.task_id), ['t1', 't2']);
      assert.deepEqual(split.recent.map((t) => t.task_id), ['t3']);

      const prompt = buildSessionCompactionPrompt({
        priorSummary: '## Objective\n- Prior goal',
        tasks: split.head,
        customInstructions: 'Focus on SQLite schema columns',
      });
      assert.ok(prompt.includes('<prior-summary>'));
      assert.ok(prompt.includes('Focus on SQLite schema columns'));
      assert.ok(prompt.includes('## Objective'));
      assert.ok(prompt.includes('## Relevant Files'));

      const det = buildDeterministicCompactionSummary({ tasks: split.head });
      for (const heading of ['## Objective', '## Important Details', '## Work State', '## Next Move', '## Relevant Files']) {
        assert.ok(det.includes(heading), `missing heading: ${heading}`);
      }
      assert.ok(det.includes('`src/acp.mjs`'));
      assert.ok(det.includes('`src/store.mjs`'));
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 1 & Phase 2 E2E: /compact emits official ACP compaction_update + compaction_summary_chunk, rotates tab, and session/fork isolates tabs & live mode', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'gwa-compact-fork-'));
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'c'.repeat(64);
  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:test',
      };
    },
    async callTool() {
      return { isError: false, output: 'ok' };
    },
  };

  const sentTurns = [];
  const closedSessions = [];
  let tabSeq = 1;
  wsHub.request = async (command, payload) => {
    if (command === 'CLOSE_TAB') {
      closedSessions.push(payload.sessionId);
      return { closed: true };
    }
    if (command === 'SEND_TURN') {
      sentTurns.push(payload);
      const isCompactHelper = String(payload.sessionId).startsWith('__compact_');
      const convId = isCompactHelper ? 'conv_ephemeral_compact' : `conv_tab_${tabSeq++}`;
      const convUrl = ['https:', '', 'gemini.google.com', 'app', convId].join('/');
      queueMicrotask(() => {
        if (!isCompactHelper && payload.newChat) {
          wsHub.emit('event', {
            type: 'TAB_URL_MIGRATED',
            sessionId: payload.sessionId,
            turnId: payload.turnId,
            tabId: 100 + tabSeq,
            conversationId: convId,
            conversationUrl: convUrl,
            title: 'Active Thread',
          });
        }
        const replyText = isCompactHelper
          ? [
              '## Objective',
              '- Ship standard ACP compaction and fork.',
              '',
              '## Important Details',
              '- Zero external npm dependencies on Node 24.',
              '',
              '## Work State',
              '### Completed',
              '- Finished turn 1 and turn 2 architecture audit.',
              '',
              '### Active',
              '- Preparing Phase 2 fork test.',
              '',
              '### Blocked',
              '- (none)',
              '',
              '## Next Move',
              '1. Continue in the rotated clean tab.',
              '',
              '## Relevant Files',
              '- `src/acp.mjs`: ACP protocol router',
            ].join('\n')
          : `Reply #${sentTurns.length} for ${payload.sessionId.slice(0, 6)}`;
        wsHub.emit('event', {
          type: 'TURN_DONE',
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          finalText: replyText,
          conversationUrl: payload.conversationUrl || convUrl,
          title: 'Active Thread',
        });
      });
      return { accepted: true };
    }
    return {};
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveAcp({
    input,
    output,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const peer = createBidirectionalAcpPeer(input, output);

  try {
    const initRes = await peer.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        session: { compaction: {} },
      },
    });
    assert.deepEqual(initRes.result.agentCapabilities.sessionCapabilities.fork, {});

    const created = await peer.call('session/new', { cwd: workDir });
    const sMain = created.result.sessionId;

    await peer.call('session/prompt', { sessionId: sMain, prompt: [{ type: 'text', text: 'Turn 1: inspect src/acp.mjs' }] });
    const firstTabUrl = store.getSession(sMain).conversation_url;
    assert.ok(firstTabUrl);

    await peer.call('session/prompt', { sessionId: sMain, prompt: [{ type: 'text', text: 'Turn 2: inspect src/store.mjs' }] });
    await peer.call('session/prompt', { sessionId: sMain, prompt: [{ type: 'text', text: 'Turn 3: inspect src/daemon.mjs' }] });
    assert.equal(store.getSession(sMain).conversation_url, firstTabUrl);

    const compactRes = await peer.call('session/prompt', {
      sessionId: sMain,
      prompt: [{ type: 'text', text: '/compact focus on ACP wire contracts' }],
    });
    assert.equal(compactRes.result.stopReason, 'end_turn');

    const compactionEvents = peer.notifications
      .filter((n) => n.params?.sessionId === sMain)
      .map((n) => n.params.update)
      .filter((u) => u.sessionUpdate === 'compaction_update' || u.sessionUpdate === 'compaction_summary_chunk');

    assert.equal(compactionEvents.length, 3);
    assert.equal(compactionEvents[0].sessionUpdate, 'compaction_update');
    assert.equal(compactionEvents[0].status, 'in_progress');
    assert.equal(compactionEvents[1].sessionUpdate, 'compaction_summary_chunk');
    assert.match(compactionEvents[1].content.text, /## Objective/);
    assert.equal(compactionEvents[2].sessionUpdate, 'compaction_update');
    assert.equal(compactionEvents[2].status, 'completed');
    assert.equal(compactionEvents[0].compactionId, compactionEvents[2].compactionId);

    assert.ok(closedSessions.includes(sMain));
    assert.equal(store.getSession(sMain).conversation_url, null);

    await peer.call('session/prompt', {
      sessionId: sMain,
      prompt: [{ type: 'text', text: 'Turn 4 after compact' }],
    });
    const postCompactSend = sentTurns.at(-1);
    assert.equal(postCompactSend.newChat, true);
    assert.equal(postCompactSend.conversationUrl, null);
    assert.match(postCompactSend.text, /\[Compacted Session Context Handoff\]/);
    assert.match(postCompactSend.text, /Ship standard ACP compaction and fork/);
    assert.match(postCompactSend.text, /\[Preserved Recent Verbatim Turns\]/);
    assert.match(postCompactSend.text, /Call nonce for this prompt:/);
    const secondTabUrl = store.getSession(sMain).conversation_url;
    assert.ok(secondTabUrl && secondTabUrl !== firstTabUrl);

    await peer.call('session/set_mode', { sessionId: sMain, modeId: 'plan' });
    await peer.call('session/set_config_option', { sessionId: sMain, configId: 'model', value: 'Neon' });

    const badFork = await peer.call('session/fork', {
      sessionId: sMain,
      cwd: workDir,
      cursorId: 'c1',
      _meta: { jetbrains: { air: { fork: { version: 1, messageId: 'm1' } } } },
    });
    assert.equal(badFork.error.code, -32602);

    const forkedRes = await peer.call('session/fork', {
      sessionId: sMain,
      cwd: workDir,
    });
    assert.ok(!forkedRes.error);
    const sFork = forkedRes.result.sessionId;
    assert.notEqual(sFork, sMain);
    assert.equal(forkedRes.result.modes.currentModeId, 'plan');
    const modelOpt = forkedRes.result.configOptions.find((o) => o.id === 'model');
    assert.equal(modelOpt.currentValue, 'Neon');

    const forkRow = store.getSession(sFork);
    assert.equal(forkRow.forked_from_session_id, sMain);
    assert.equal(forkRow.conversation_url, null);
    assert.equal(forkRow.turns, 4);

    await peer.call('session/prompt', {
      sessionId: sFork,
      prompt: [{ type: 'text', text: 'Explore alternative read-only plan on forked branch' }],
    });
    const forkTurnSend = sentTurns.at(-1);
    assert.equal(forkTurnSend.newChat, true);
    assert.match(forkTurnSend.text, /\[Forked Session Context Handoff\]/);
    assert.match(forkTurnSend.text, /Active mode is PLAN/);
    const forkTabUrl = store.getSession(sFork).conversation_url;
    assert.ok(forkTabUrl && forkTabUrl !== secondTabUrl);
    assert.equal(store.getSession(sMain).conversation_url, secondTabUrl);
  } finally {
    peer.close();
    await serving;
    await endpoint.close();
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 3 E2E: ask_user gates on clientCapabilities.elicitation.form, drives ACP elicitation/create (accept/decline/cancel), and update_plan emits sessionUpdate=plan', async () => {
  assert.deepEqual(normalizeAcpPlanEntries([
    { content: 'Step 1', status: 'completed' },
    { content: 'Step 2', status: 'inProgress', priority: 'HIGH' },
  ]), [
    { content: 'Step 1', priority: 'medium', status: 'completed' },
    { content: 'Step 2', priority: 'high', status: 'in_progress' },
  ]);

  const formReq = buildAcpFormElicitationPayload({
    sessionId: 'sess-1',
    toolCallId: 'wc_123',
    args: {
      message: 'Pick target runtime',
      questions: [
        { id: 'runtime', title: 'Runtime', question: 'Which Node version?', options: ['Node 24', 'Node 22'] },
        { id: 'confirm', title: 'Confirm', question: 'Proceed now?', type: 'boolean' },
        { id: 'notes', title: 'Notes', question: 'Any extra constraint?', required: false },
      ],
    },
  });
  assert.equal(formReq.mode, 'form');
  assert.equal(formReq.toolCallId, 'wc_123');
  assert.deepEqual(formReq.requestedSchema.properties.runtime.enum, ['Node 24', 'Node 22']);
  assert.equal(formReq.requestedSchema.properties.confirm.type, 'boolean');
  assert.deepEqual(formReq.requestedSchema.required, ['runtime', 'confirm']);

  assert.deepEqual(
    parseAcpElicitationResponse({ action: 'decline', content: { runtime: 'ignored' } }),
    { action: 'decline', content: null },
  );

  const workDir = mkdtempSync(join(tmpdir(), 'gwa-elicit-plan-'));
  const store = new TaskStore({ dbPath: ':memory:' });
  const token = 'e'.repeat(64);
  const wsHub = new EventEmitter();
  wsHub.attach = () => {};
  wsHub.close = () => {};
  wsHub.isOnline = () => true;
  wsHub.status = () => ({ online: true });

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:test',
      };
    },
    async callTool() {
      return { isError: false, output: 'ok' };
    },
  };

  let step = 0;
  const seenPrompts = [];
  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    step += 1;
    seenPrompts.push(payload.text);
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_elicit'].join('/');
    queueMicrotask(() => {
      if (step === 1) {
        const callBlock = [
          'Let me publish the plan and clarify your deployment preference.',
          '```json',
          JSON.stringify({
            gwa_mcp_call: {
              nonce,
              calls: [
                {
                  tool: 'update_plan',
                  arguments: {
                    entries: [
                      { content: 'Clarify release format', status: 'in_progress' },
                      { content: 'Generate release archive', status: 'pending', priority: 'high' },
                    ],
                  },
                },
                {
                  tool: 'ask_user',
                  arguments: {
                    message: 'Select packaging target and custom tag',
                    questions: [
                      { id: 'format', title: 'Format', question: 'Which archive format?', options: ['tar.gz + zip', 'tar.gz only'] },
                      { id: 'tag', title: 'Release Tag', question: 'Enter release tag' },
                    ],
                  },
                },
              ],
            },
          }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: callBlock, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', {
          type: 'TURN_DONE',
          turnId: payload.turnId,
          finalText: 'Confirmed tar.gz + zip with tag v0.3.0.',
          conversationUrl: convUrl,
        });
      }
    });
    return { accepted: true };
  };

  const daemon = createDaemonServer({ token, store, wsHub, webcodex: mockWebcodex });
  const endpoint = await listenWithSandboxFallback(daemon);

  const input1 = new PassThrough();
  const output1 = new PassThrough();
  const serving1 = serveAcp({
    input: input1,
    output: output1,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const peer1 = createBidirectionalAcpPeer(input1, output1, {
    onClientRequest: async (req) => {
      if (req.method === 'elicitation/create') {
        return {
          action: 'accept',
          content: { format: 'tar.gz + zip', tag: 'v0.3.0' },
        };
      }
      return {};
    },
  });

  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const serving2 = serveAcp({
    input: input2,
    output: output2,
    backend: createDaemonBackend({ url: endpoint.url, token, fetchImpl: endpoint.fetchImpl }),
  });
  const peer2 = createBidirectionalAcpPeer(input2, output2);

  try {
    await peer1.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
    });
    const s1 = (await peer1.call('session/new', { cwd: workDir })).result.sessionId;
    await peer1.call('session/set_mode', { sessionId: s1, modeId: 'plan' });
    const res1 = await peer1.call('session/prompt', {
      sessionId: s1,
      prompt: [{ type: 'text', text: 'Plan the release packaging' }],
    });
    assert.equal(res1.result.stopReason, 'end_turn');
    assert.ok(seenPrompts[0].includes('ask_user'));
    assert.ok(seenPrompts[0].includes('update_plan'));
    assert.ok(seenPrompts[1].includes('"format":"tar.gz + zip"'));
    assert.ok(seenPrompts[1].includes('"tag":"v0.3.0"'));

    assert.equal(peer1.clientRequests.length, 1);
    assert.equal(peer1.clientRequests[0].method, 'elicitation/create');
    assert.equal(peer1.clientRequests[0].params.mode, 'form');
    assert.ok(peer1.clientRequests[0].params.toolCallId);

    const planNotifs = peer1.notifications
      .map((n) => n.params?.update)
      .filter((u) => u?.sessionUpdate === 'plan');
    assert.equal(planNotifs.length, 1);
    assert.deepEqual(planNotifs[0].entries, [
      { content: 'Clarify release format', priority: 'medium', status: 'in_progress' },
      { content: 'Generate release archive', priority: 'high', status: 'pending' },
    ]);

    await peer2.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const s2 = (await peer2.call('session/new', { cwd: workDir })).result.sessionId;
    step = 99;
    await peer2.call('session/prompt', {
      sessionId: s2,
      prompt: [{ type: 'text', text: 'Simple turn without elicitation capability' }],
    });
    assert.equal(seenPrompts.at(-1).includes('ask_user'), false);

    const orcaCompact = await peer2.call('session/prompt', {
      sessionId: s2,
      prompt: [{ type: 'text', text: '/compact' }],
    });
    assert.equal(orcaCompact.result.stopReason, 'end_turn');
    const orcaChunks = peer2.notifications
      .filter((n) => n.params?.sessionId === s2 && n.params.update?.sessionUpdate === 'agent_message_chunk')
      .map((n) => n.params.update.content.text)
      .join('');
    assert.match(orcaChunks, /Context Compacted/);
  } finally {
    peer1.close();
    peer2.close();
    await Promise.all([serving1, serving2]);
    await endpoint.close();
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 4: Built-in zero-dep workspace tools enforce root confinement + sha256 optimistic lock, and buildReleaseBundle creates clean standalone artifacts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gwa-builtin-ws-'));
  const sibling = mkdtempSync(join(tmpdir(), 'gwa-sibling-dir-'));
  try {
    const externalFile = join(sibling, 'external-fixture.txt');
    writeFileSync(externalFile, 'EXTERNAL_FIXTURE\n', 'utf8');
    symlinkSync(externalFile, join(root, 'linked-outside.txt'));

    const created = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{ op: 'create', path: 'src/hello.js', content: 'export const v = 1;\n' }],
    }, { cwd: root, roots: [root] });
    assert.equal(created.isError, false);

    const readRes = await executeBuiltinWorkspaceTool('read_files', {
      items: [{ path: 'src/hello.js', start_line: 1, limit: 10 }],
    }, { cwd: root, roots: [root] });
    assert.equal(readRes.isError, false);
    const revMatch = readRes.output.match(/read_revision=(sha256:[a-f0-9]{64})/);
    assert.ok(revMatch);
    const rev = revMatch[1];

    const staleEdit = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{
        op: 'replace',
        path: 'src/hello.js',
        old_text: 'v = 1',
        new_text: 'v = 2',
        expected_read_revision: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      }],
    }, { cwd: root, roots: [root] });
    assert.equal(staleEdit.isError, true);
    assert.match(staleEdit.output, /Revision mismatch/);

    const validEdit = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{
        op: 'replace',
        path: 'src/hello.js',
        old_text: 'v = 1',
        new_text: 'v = 2',
        expected_read_revision: rev,
      }],
    }, { cwd: root, roots: [root] });
    assert.equal(validEdit.isError, false);

    // Ambiguous multi-match old_text must fail loudly without mutating the first occurrence,
    // literal $-patterns in new_text must not expand, and full-content replace without old_text
    // must require expected_read_revision.
    await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{ op: 'create', path: 'src/dup.js', content: 'const x = 1;\nconst y = 1;\n' }],
    }, { cwd: root, roots: [root] });
    const ambigEdit = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{ op: 'replace', path: 'src/dup.js', old_text: '= 1;', new_text: '= 2;' }],
    }, { cwd: root, roots: [root] });
    assert.equal(ambigEdit.isError, true);
    assert.match(ambigEdit.output, /Ambiguous old_text.*matched 2 locations/);
    assert.equal(readFileSync(join(root, 'src/dup.js'), 'utf8'), 'const x = 1;\nconst y = 1;\n');

    const blindFullOverwrite = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{ op: 'replace', path: 'src/dup.js', content: 'clobbered\n' }],
    }, { cwd: root, roots: [root] });
    assert.equal(blindFullOverwrite.isError, true);
    assert.match(blindFullOverwrite.output, /requires `expected_read_revision`/);

    const dupRead = await executeBuiltinWorkspaceTool('read_files', {
      items: [{ path: 'src/dup.js' }],
    }, { cwd: root, roots: [root] });
    const dupRev = dupRead.output.match(/read_revision=(sha256:[a-f0-9]{64})/)[1];

    const ds = String.fromCharCode(36);
    const dollarPayload = 'const y = "' + ds + '& ' + ds + ds + '19.99";';
    const literalDollarEdit = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{
        op: 'replace',
        path: 'src/dup.js',
        old_text: 'const y = 1;',
        new_text: dollarPayload,
        expected_read_revision: dupRev,
      }],
    }, { cwd: root, roots: [root] });
    assert.equal(literalDollarEdit.isError, false);
    assert.equal(readFileSync(join(root, 'src/dup.js'), 'utf8'), 'const x = 1;\n' + dollarPayload + '\n');

    const searchRes = await executeBuiltinWorkspaceTool('search_project_texts', {
      query: 'v = 2',
    }, { cwd: root, roots: [root] });
    assert.equal(searchRes.isError, false);
    assert.match(searchRes.output, /src\/hello\.js:1:/);

    const symlinkEscapeRead = await executeBuiltinWorkspaceTool('read_files', {
      items: [{ path: 'linked-outside.txt' }],
    }, { cwd: root, roots: [root] });
    assert.equal(symlinkEscapeRead.isError, true);
    assert.match(symlinkEscapeRead.output, /escapes allowed workspace roots/);

    const outOfRootEdit = await executeBuiltinWorkspaceTool('edit_project_files', {
      operations: [{ op: 'create', path: join(sibling, 'blocked.txt'), content: 'blocked' }],
    }, { cwd: root, roots: [root] });
    assert.equal(outOfRootEdit.isError, true);
    assert.match(outOfRootEdit.output, /escapes allowed workspace roots/);

    const store = new TaskStore({ dbPath: ':memory:' });
    const token = 'b'.repeat(64);
    const wsHub = new EventEmitter();
    wsHub.attach = () => {};
    wsHub.close = () => {};
    wsHub.isOnline = () => true;
    wsHub.status = () => ({ online: true });
    let fallbackStep = 0;
    wsHub.request = async (command, payload) => {
      if (command !== 'SEND_TURN') return {};
      fallbackStep += 1;
      const nonce = extractPromptNonce(payload.text);
      const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_builtin'].join('/');
      queueMicrotask(() => {
        if (fallbackStep === 1) {
          const envelope = [
            '```json',
            JSON.stringify({
              gwa_mcp_call: {
                nonce,
                calls: [{ tool: 'read_files', arguments: { items: [{ path: 'src/hello.js' }] } }],
              },
            }),
            '```',
          ].join('\n');
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: envelope, conversationUrl: convUrl });
        } else {
          assert.match(payload.text, /export const v = 2;/);
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Read via builtin fallback!', conversationUrl: convUrl });
        }
      });
      return { accepted: true };
    };
    const unreachableLoopbackUrl = ['http:', '', '127.0.0.1:9', 'mcp'].join('/');
    const realStyleWebcodex = new LoopbackWebCodexClient({
      autoStart: false,
      env: { GEMINI_WEB_ACP_WEBCODEX_URL: unreachableLoopbackUrl },
    });
    const daemon = createDaemonServer({ token, store, wsHub, webcodex: realStyleWebcodex });
    const endpoint = await listenWithSandboxFallback(daemon);
    try {
      daemon.coordinator.submit({
        taskId: 't-builtin-fb',
        sessionId: 's-builtin-fb',
        prompt: 'Read src/hello.js without webcodex installed',
        mode: 'task',
        directory: root,
      });
      await daemon.coordinator.waitForIdle();
      assert.equal(store.get('t-builtin-fb').status, 'completed');
      assert.equal(store.get('t-builtin-fb').reply, 'Read via builtin fallback!');
    } finally {
      await endpoint.close();
      store.close();
    }

    const distOut = mkdtempSync(join(tmpdir(), 'gwa-dist-test-'));
    try {
      const built = buildReleaseBundle({ outDir: distOut, checkAuthor: false });
      assert.equal(built.ok, true);
      assert.ok(existsSync(built.tarball.path));
      assert.ok(built.tarball.bytes > 10_000);

      const tarList = spawnSync('tar', ['-tzf', built.tarball.path], { encoding: 'utf8' });
      assert.equal(tarList.status, 0);
      const entries = tarList.stdout.split(/\r?\n/).filter(Boolean);
      assert.ok(entries.some((e) => e.endsWith('/src/cli.mjs')));
      assert.ok(entries.some((e) => e.endsWith('/src/builtin-tools.mjs')));
      assert.ok(entries.some((e) => e.endsWith('/extension/manifest.json')));
      assert.equal(entries.some((e) => e.includes('bridge-config.json')), false);
      assert.equal(entries.some((e) => e.includes('runtime-data')), false);

      const actualTarSha = hash('sha256', readFileSync(built.tarball.path), 'hex');
      const sumsText = readFileSync(built.checksumsPath, 'utf8');
      assert.ok(sumsText.includes(actualTarSha));
    } finally {
      rmSync(distOut, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
  }
});

test('run_shell injects non-interactive env defaults (PAGER/GIT_PAGER/GIT_TERMINAL_PROMPT) without clobbering explicit overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gwa-run-shell-env-'));
  const savedDefaults = {
    PAGER: process.env.PAGER,
    GIT_PAGER: process.env.GIT_PAGER,
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
    TERM: process.env.TERM,
  };
  try {
    // Defaults kick in when the daemon environment does not set the variable.
    delete process.env.PAGER;
    delete process.env.GIT_PAGER;
    delete process.env.GIT_TERMINAL_PROMPT;
    delete process.env.TERM;
    const pagerRes = await executeBuiltinWorkspaceTool('run_shell', {
      command: 'sh -c \'echo "PAGER=$PAGER GIT_PAGER=$GIT_PAGER PROMPT=$GIT_TERMINAL_PROMPT TERM=$TERM"\'',
    }, { cwd: root, roots: [root] });
    assert.equal(pagerRes.isError, false);
    assert.match(pagerRes.output, /PAGER=cat/);
    assert.match(pagerRes.output, /GIT_PAGER=cat/);
    assert.match(pagerRes.output, /PROMPT=0/);
    assert.match(pagerRes.output, /TERM=dumb/);

    // Explicit daemon-environment overrides win over the defaults.
    const previousPager = process.env.PAGER;
    const previousGitPager = process.env.GIT_PAGER;
    process.env.PAGER = 'less';
    process.env.GIT_PAGER = 'delta';
    try {
      const overrideRes = await executeBuiltinWorkspaceTool('run_shell', {
        command: 'sh -c \'echo "PAGER=$PAGER GIT_PAGER=$GIT_PAGER"\'',
      }, { cwd: root, roots: [root] });
      assert.equal(overrideRes.isError, false);
      assert.match(overrideRes.output, /PAGER=less/);
      assert.match(overrideRes.output, /GIT_PAGER=delta/);
    } finally {
      if (previousPager === undefined) delete process.env.PAGER;
      else process.env.PAGER = previousPager;
      if (previousGitPager === undefined) delete process.env.GIT_PAGER;
      else process.env.GIT_PAGER = previousGitPager;
    }
  } finally {
    for (const [key, val] of Object.entries(savedDefaults)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildDeterministicCompactionSummary merges 5-section state across repeated rollovers without recursive nesting and self-heals legacy summaries', () => {
  let summary = '';
  const batches = [
    [{ prompt: 'Fix steering cancel dialog in extension/content.js', reply: 'Confirmed cancel dialog handler in extension/content.js.' }],
    [{ prompt: '继续', reply: 'Serialized CANCEL_TURN before next prompt in src/daemon.mjs.' }],
    [{ prompt: '继续', reply: 'Added regression tests in test/harness-hardening.test.mjs.' }],
    [{ prompt: '总结一下我们前面做了什么', reply: 'Summarized steering fix and Linux browser discovery in src/browser.mjs.' }],
    [{ prompt: '可以，修', reply: 'Located recursive compaction nesting in src/harness.mjs.' }],
    [{ prompt: '继续', reply: 'Merged 5-section deterministic compaction cleanly.' }],
  ];

  for (const tasks of batches) {
    summary = buildDeterministicCompactionSummary({ priorSummary: summary, tasks });
  }

  assert.equal(summary.includes('Prior summary context:'), false, 'must never recursively nest Prior summary context');
  assert.ok(summary.includes('- Initial goal: Fix steering cancel dialog in extension/content.js'), 'must preserve original opening goal across continuation rollovers');
  assert.ok(summary.includes('- Latest request: 继续'));
  assert.ok(summary.includes('- Turn 1: asked "Fix steering cancel dialog in extension/content.js"'));
  assert.ok(summary.includes('- Turn 6: asked "继续" -> Merged 5-section deterministic compaction cleanly.'));
  assert.ok(summary.includes('`extension/content.js`'));
  assert.ok(summary.includes('`src/daemon.mjs`'));
  assert.ok(summary.includes('`src/harness.mjs`'));

  const legacyNested = [
    '## Objective',
    '- Initial goal: Legacy opening objective',
    '',
    '## Important Details',
    '- Keep rollback flag enabled',
    '- Prior summary context: ## Objective - Initial goal: old ## Important Details - Prior summary context: ## Objective',
    '',
    '## Work State',
    '### Completed',
    '- Turn 1: asked "Init" -> Done',
    '',
    '### Active',
    '- Ready',
    '',
    '### Blocked',
    '- Waiting on CI',
    '',
    '## Next Move',
    '1. Continue',
    '',
    '## Relevant Files',
    '- `src/store.mjs`',
  ].join('\n');
  const healed = buildDeterministicCompactionSummary({
    priorSummary: legacyNested,
    tasks: [{ prompt: 'Next step', reply: 'Updated src/acp.mjs' }],
  });
  assert.equal(healed.includes('Prior summary context:'), false);
  assert.ok(healed.includes('- Keep rollback flag enabled'));
  assert.ok(healed.includes('- Waiting on CI'));
  assert.ok(healed.includes('- Turn 2: asked "Next step" -> Updated src/acp.mjs'));
  assert.ok(healed.includes('`src/store.mjs`'));
  assert.ok(healed.includes('`src/acp.mjs`'));

  const oversizedSummary = [
    '## Objective',
    '- Long session',
    '## Work State',
    '### Completed',
    ...Array.from({ length: 90 }, (_, i) => `- Turn ${i + 1}: completed milestone ${'x'.repeat(50)}`),
    '## Relevant Files',
    '- `Users/example/project/README.md`',
  ].join('\n');
  const rolloverState = buildFiveSectionRolloverState({
    originalPrompt: '继续',
    compactionSummary: oversizedSummary,
  });
  assert.equal(rolloverState.includes('README.m\n'), false);
  assert.equal(rolloverState.endsWith('README.m'), false);

  const annotatedFilesPrior = [
    '## Objective',
    '- Refactor store and ACP layer',
    '',
    '## Relevant Files',
    '- `src/store.mjs`: SQLite persistence layer',
    '- src/acp.mjs: ACP stdio server',
  ].join('\n');
  const mergedFiles = buildDeterministicCompactionSummary({
    priorSummary: annotatedFilesPrior,
    tasks: [{ prompt: 'Review src/store.mjs', reply: 'Checked src/acp.mjs and src/daemon.mjs.' }],
  });
  const fileSection = mergedFiles.split('## Relevant Files')[1] || '';
  assert.equal((fileSection.match(/src\/store\.mjs/g) || []).length, 1);
  assert.equal((fileSection.match(/src\/acp\.mjs/g) || []).length, 1);
  assert.equal((fileSection.match(/src\/daemon\.mjs/g) || []).length, 1);
});
