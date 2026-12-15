import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';
import { createDaemonBackend, serveAcp } from '../src/acp.mjs';
import { computeMonotonicStreamDelta, normalizeWebcodexMcpUrl, sha256 } from '../src/constants.mjs';
import { createDaemonServer, listenWithSandboxFallback } from '../src/daemon.mjs';
import { TaskStore } from '../src/store.mjs';
import {
  LoopbackWebCodexClient,
  buildLoopbackStepNonceReminder,
  buildLoopbackToolSystemHeader,
  buildLoopbackToolReminder,
  discoverGitToplevel,
  discoverWebCodexProjectRoots,
  inspectInvalidToolEnvelope,
  parseLoopbackToolCalls,
  resolveWebCodexProjectTarget,
  selectWebCodexTarget,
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

test('non-Git parent has no project and all tools appear in prompts', () => {
  const parent = mkdtempSync(join(tmpdir(), 'gwa-parent-'));
  try {
    assert.equal(discoverGitToplevel(parent), null);
    assert.equal(resolveWebCodexProjectTarget(parent), null);
    const tools = Array.from({ length: 72 }, (_, i) => ({ name: `tool_${i}`, inputSchema: { type: 'object', properties: {} } }));
    const hostTools = Array.from({ length: 64 }, (_, i) => `host_${i}`);
    for (const prompt of [buildLoopbackToolSystemHeader({ cwd: parent, sid: 's', tools, hostTools }), buildLoopbackToolReminder({ tools, hostTools })]) {
      for (const tool of tools) assert.ok(prompt.includes(tool.name), tool.name);
      for (const tool of hostTools) assert.ok(prompt.includes(tool), tool);
    }
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

function extractPromptNonce(text) {
  const m1 = String(text || '').match(/Call nonce for this prompt:\s*([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = String(text || '').match(/nonce=([a-zA-Z0-9_-]+)/);
  return m2 ? m2[1] : null;
}

test('WebCodex v0.5.1 deterministic 127.0.0.1 project discovery, strict gwa_mcp_call nonce envelope, and zero-dep schema compatibility', () => {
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

    // Real WebCodex v0.5.1 cli-surface schemas (reduced presentation copy + edit_project_files allOf if/then)
    const sampleTools = [
      {
        name: 'read_files',
        description: 'Read bounded UTF-8 ranges within the Project.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            project: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { path: { type: 'string' }, start_line: { type: 'integer' }, limit: { type: 'integer' } },
              },
            },
          },
        },
      },
      {
        name: 'edit_project_files',
        description: 'Apply atomic multi-file mutations.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            operations: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  op: { type: 'string', enum: ['replace', 'create', 'delete', 'move'] },
                  path: { type: 'string' },
                  expected_read_revision: { type: 'string' },
                  to_path: { type: 'string' },
                },
                allOf: [
                  { if: { properties: { op: { enum: ['replace', 'delete', 'move'] } } }, then: { required: ['expected_read_revision'] } },
                  { if: { properties: { op: { const: 'move' } } }, then: { required: ['to_path'] } },
                ],
              },
            },
          },
        },
      },
    ];

    const nonce = 'nonce_4f9a1c88b2e0';
    const header = buildLoopbackToolSystemHeader({
      cwd: gitRoot,
      sid: 's123456',
      projectRef: resolved.projectRef,
      tools: sampleTools,
      nonce,
    });
    assert.ok(header.includes('items:[{path, start_line, limit}]'));
    assert.ok(!header.includes('read_files({ project'));
    assert.ok(header.includes(`Call nonce for this prompt: ${nonce}`));

    // Accepts edit_project_files + projected advanced read_files fields (owned by Rust WebCodex ToolCall)
    const validFence = [
      '正在执行本地读取与修改：',
      '```json',
      JSON.stringify({
        gwa_mcp_call: {
          nonce,
          calls: [
            { tool: 'read_files', arguments: { items: [{ path: 'package.json', include_line_numbers: true }] } },
            { tool: 'edit_project_files', arguments: { operations: [{ op: 'replace', path: 'package.json', expected_read_revision: 'sha256:abc' }] } },
          ],
        },
      }),
      '```',
    ].join('\n');

    const parsedValid = parseLoopbackToolCalls(validFence, { nonce, tools: sampleTools });
    assert.equal(parsedValid.length, 2);
    assert.equal(parsedValid[0].name, 'read_files');
    assert.equal(parsedValid[1].name, 'edit_project_files');
    assert.equal(stripLoopbackToolBlocks(validFence, { nonce, tools: sampleTools }), '正在执行本地读取与修改：');

    // Unfenced standalone envelope is stripped cleanly too
    const unfenced = JSON.stringify({
      gwa_mcp_call: {
        nonce,
        calls: [{ tool: 'read_files', arguments: { items: [{ path: 'README.md' }] } }],
      },
    });
    assert.equal(parseLoopbackToolCalls(unfenced, { nonce, tools: sampleTools }).length, 1);
    assert.equal(stripLoopbackToolBlocks(unfenced, { nonce, tools: sampleTools }), '');

    // Rejects wrong nonce and unknown tools while leaving normal JSON examples and prose untouched
    const wrongNonce = `\`\`\`json\n${JSON.stringify({
      gwa_mcp_call: { nonce: 'stale', calls: [{ tool: 'read_files', arguments: { items: [] } }] },
    })}\n\`\`\``;
    assert.equal(parseLoopbackToolCalls(wrongNonce, { nonce, tools: sampleTools }).length, 0);
    assert.match(inspectInvalidToolEnvelope(wrongNonce, { nonce, tools: sampleTools }) || '', /nonce/);

    const fence = (body) => `\`\`\`json\n${JSON.stringify(body)}\n\`\`\``;
    const call = { tool: 'read_files', arguments: { items: [{ path: 42 }] } };
    const malformed = fence({ gwa_mcp_call: { nonce, calls: [call], extra: true } });
    const unknown = fence({ gwa_mcp_call: { nonce, calls: [{ tool: 'unknown', arguments: {} }] } });
    const forwarded = fence({ gwa_mcp_call: { nonce, calls: [call] } });
    assert.equal(parseLoopbackToolCalls(malformed, { nonce, tools: sampleTools }).length, 0);
    assert.equal(parseLoopbackToolCalls(unknown, { nonce, tools: sampleTools }).length, 0);
    assert.deepEqual(parseLoopbackToolCalls(forwarded, { nonce, tools: sampleTools })[0].arguments, call.arguments);
    assert.equal(parseLoopbackToolCalls(`${forwarded}\n${malformed}`, { nonce, tools: sampleTools }).length, 0);

    const normalJsonExample = '示例配置：\n```json\n{"name":"demo","version":"1.0.0"}\n```';
    assert.equal(parseLoopbackToolCalls(normalJsonExample, { nonce, tools: sampleTools }).length, 0);
    assert.equal(inspectInvalidToolEnvelope(normalJsonExample, { nonce, tools: sampleTools }), null);
    assert.equal(stripLoopbackToolBlocks(normalJsonExample, { nonce, tools: sampleTools }), normalJsonExample);

    const proseMentioningKey = '在协议中我们使用 `gwa_mcp_call` 作为顶层键名，不会误触发报错。';
    assert.equal(inspectInvalidToolEnvelope(proseMentioningKey, { nonce, tools: sampleTools }), null);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Mid-stream nonce self-correction monologue with prose fences recovers valid trailing gwa_mcp_call and strips aborted drafts', () => {
  const activeNonce = '405bd5f4e6bb4c1d';
  const tools = [
    { name: 't3-code__t3_thread_list', description: 'List threads' },
    { name: 'run_shell', description: 'Execute shell command' },
  ];

  const finalValidEnvelopeJson = JSON.stringify({
    gwa_mcp_call: {
      nonce: activeNonce,
      calls: [
        {
          tool: 't3-code__t3_thread_list',
          project: '/Users/test/workspace/project-core',
          arguments: { allProjects: true },
        },
        {
          tool: 'run_shell',
          project: '/Users/test/workspace/project-core-wt',
          arguments: { command: 'git status -sb' },
        },
        {
          tool: 'run_shell',
          project: '/Users/test/workspace/project-core',
          arguments: { command: 'git show b955da16b:bff/generate-modules.ts' },
        },
      ],
    },
  });

  // Verbatim structure of the live Carbon <thought>-slip failure:
  // 1) Aborted wrong-nonce `42cb` draft at top + quoted again mid-monologue
  // 2) Multiple mid-sentence ```json and ````json` mentions + inline `{"gwa_mcp_call":...}` prose discussion
  // 3) Trailing ```json block with exact active nonce `405bd5f4e6bb4c1d` (both unclosed at EOF & closed)
  const buildTranscript = ({ fencedTopDraft, closeFinalFence }) => [
    ...(fencedTopDraft
      ? ['```json', '{"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"', '```']
      : ['{"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"', '']),
    'Oops—HOLD ON! Check the exact nonce!',
    `Look at the prompt: [Local tool protocol | mode=task | nonce=${activeNonce}]`,
    "Whew! Good thing I caught 4c1d vs 42cb before finishing the JSON! Let's restart the ```json block cleanly—wait: I already started typing ````json` in the output stream?!",
    'In my response so far, outside thought I emitted:',
    '',
    '{"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"',
    '',
    `gemini-web-acp extracts fenced \`\`\`\`json ... \`\`\`\` blocks and parses JSON looking for{"gwa_mcp_call": {"nonce": "${activeNonce}", ...}}!`,
    'actually {"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"}} IS valid JSON without calls, whereas closing makes the block content `{"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"` throw SyntaxError!',
    'In gemini-web-acp: it scans fenced ```json blocks, JSON.parses each candidate; when Object.keys(obj).length === 1 && obj.gwa_mcp_call, it validates nonce and calls!',
    "Let's emit this cleanly now!",
    '',
    '```json',
    finalValidEnvelopeJson,
    ...(closeFinalFence ? ['```'] : []),
  ].join('\n');

  for (const variant of [
    { fencedTopDraft: false, closeFinalFence: false },
    { fencedTopDraft: true, closeFinalFence: false },
    { fencedTopDraft: true, closeFinalFence: true },
  ]) {
    const transcript = buildTranscript(variant);
    const calls = parseLoopbackToolCalls(transcript, { nonce: activeNonce, tools });
    assert.equal(calls.length, 3, `variant ${JSON.stringify(variant)} must recover all 3 calls`);
    assert.equal(calls[0].name, 't3-code__t3_thread_list');
    assert.equal(calls[0].project, '/Users/test/workspace/project-core');
    assert.deepEqual(calls[0].arguments, { allProjects: true });
    assert.equal(calls[1].name, 'run_shell');
    assert.equal(calls[1].project, '/Users/test/workspace/project-core-wt');
    assert.equal(calls[2].name, 'run_shell');
    assert.equal(inspectInvalidToolEnvelope(transcript, { nonce: activeNonce, tools }), null);

    const standaloneAbortedLineRe = /^[ \t]*\{"gwa_mcp_call":\{"nonce":"405bd5f4e6bb42cb"[ \t]*$/m;
    const cleanedFinal = stripLoopbackToolBlocks(transcript, { streaming: false, nonce: activeNonce, tools });
    assert.ok(!standaloneAbortedLineRe.test(cleanedFinal), 'standalone/fenced aborted draft lines must be stripped');
    assert.ok(!cleanedFinal.includes(finalValidEnvelopeJson), 'final tool envelope must be stripped even without closing fence');
    assert.ok(cleanedFinal.includes('Oops—HOLD ON! Check the exact nonce!'));
    assert.ok(cleanedFinal.includes('IS valid JSON without calls'), 'mid-sentence inline prose mention stays intact');

    // Streaming monotonicity check: visible prefixes across prose with inline ```json must never oscillate
    // or leak standalone draft lines or the trailing `gwa_mcp_call` JSON payload while it streams.
    const streamCleaned = stripLoopbackToolBlocks(transcript, { streaming: true, nonce: activeNonce, tools });
    assert.ok(!standaloneAbortedLineRe.test(streamCleaned));
    assert.ok(!streamCleaned.includes(finalValidEnvelopeJson));
  }

  // Multi-line pretty-printed unfenced envelope with boolean `false` / `true` / `null` literals
  const prettyUnfencedFalse = [
    'Calling tool directly:',
    JSON.stringify({
      gwa_mcp_call: {
        nonce: activeNonce,
        calls: [
          {
            tool: 't3-code__t3_thread_list',
            project: '/Users/test/workspace/project-core',
            arguments: { flags: [false, true, null], allProjects: false },
          },
        ],
      },
    }, null, 2),
  ].join('\n');
  const prettyCalls = parseLoopbackToolCalls(prettyUnfencedFalse, { nonce: activeNonce, tools });
  assert.equal(prettyCalls.length, 1);
  assert.deepEqual(prettyCalls[0].arguments, { flags: [false, true, null], allProjects: false });
  assert.equal(inspectInvalidToolEnvelope(prettyUnfencedFalse, { nonce: activeNonce, tools }), null);
  assert.equal(
    stripLoopbackToolBlocks(prettyUnfencedFalse, { streaming: false, nonce: activeNonce, tools }),
    'Calling tool directly:',
  );

  // Counterexample: a valid envelope followed by a LATER aborted/wrong-nonce draft must still fail closed!
  const validThenBroken = [
    '```json',
    finalValidEnvelopeJson,
    '```',
    'Wait, also adding:',
    '```json',
    '{"gwa_mcp_call":{"nonce":"405bd5f4e6bb42cb"',
    '```',
  ].join('\n');
  assert.equal(parseLoopbackToolCalls(validThenBroken, { nonce: activeNonce, tools }).length, 0);
  assert.match(inspectInvalidToolEnvelope(validThenBroken, { nonce: activeNonce, tools }) || '', /Malformed or truncated JSON/);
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
          const promptNonce = extractPromptNonce(text);
          const step1Out = [
            'Let me check `package.json` first.',
            '```json',
            JSON.stringify({
              gwa_mcp_call: {
                nonce: promptNonce,
                calls: [{ tool: 'read_files', arguments: { items: [{ path: 'package.json' }] } }],
              },
            }),
            '```',
          ].join('\n');
          // Stream partial fence first to test streaming holdback & monotonicity
          const partial = step1Out.slice(0, step1Out.indexOf('"calls"') + 12);
          extWs.send(JSON.stringify({
            type: 'STREAM_DELTA',
            sessionId,
            turnId,
            delta: partial,
            fullText: partial,
          }));
          extWs.send(JSON.stringify({
            type: 'STREAM_DELTA',
            sessionId,
            turnId,
            delta: step1Out.slice(partial.length),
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
    assert.ok(!sAText.includes('gwa_mcp_call'));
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

test('streaming holdback keeps a trailing single backtick so the final tail never repeats', () => {
  const nonce = 'n0nce1234567890';
  const tools = [{ name: 'read_files', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } }];
  const finalText = 'Listing: `demo-app`, `sample-lib`';
  const steps = ['Listing:', 'Listing: `demo-app`', 'Listing: `demo-app`, `', finalText];
  let previous = '';
  for (const step of steps) {
    const visible = stripLoopbackToolBlocks(step, { streaming: true, nonce, tools });
    assert.ok(visible.startsWith(previous), `visible text shrank: ${JSON.stringify({ previous, visible })}`);
    previous = visible;
  }
  // Monotonicity alone passes on the old code; the defect is streamed text trailing the final text.
  const finalVisible = stripLoopbackToolBlocks(finalText, { streaming: false, nonce, tools });
  assert.equal(previous, finalVisible);
  assert.equal(computeMonotonicStreamDelta(previous, finalVisible), '');
});

test('a directory that is not a git work tree binds no WebCodex project', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-nogit-'));
  try {
    mkdirSync(join(dir, 'child-repo'), { recursive: true });
    assert.equal(discoverGitToplevel(dir), null);
    assert.equal(resolveWebCodexProjectTarget(dir, { profile: 'personal', env: process.env }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverWebCodexProjectRoots finds sibling repos and worktrees under an aggregator', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwa-agg-'));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  try {
    for (const name of ['alpha', 'beta']) {
      const repo = join(root, name);
      mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'probe@local');
      git(repo, 'config', 'user.name', 'probe');
      writeFileSync(join(repo, 'src.txt'), `${name}\n`);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'init');
    }
    git(join(root, 'alpha'), 'worktree', 'add', '-q', '-b', 'feature', join(root, 'alpha-feature'));
    // A worktree outside the aggregator, as .local/state checkouts are, must still be found.
    const outside = mkdtempSync(join(tmpdir(), 'gwa-outside-wt-'));
    git(join(root, 'beta'), 'worktree', 'add', '-q', '-b', 'outside', join(outside, 'beta-outside'));

    try {
      const roots = discoverWebCodexProjectRoots(root);
      assert.deepEqual(roots, [
        `${root}/alpha`,
        `${root}/alpha-feature`,
        `${root}/beta`,
        join(outside, 'beta-outside'),
      ].map((p) => realpathSync(p)).sort());
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    // A path inside a work tree resolves to that exact work tree, never its siblings.
    assert.deepEqual(discoverWebCodexProjectRoots(join(root, 'alpha')), [realpathSync(join(root, 'alpha'))]);
    assert.deepEqual(discoverWebCodexProjectRoots(join(root, 'alpha-feature')), [realpathSync(join(root, 'alpha-feature'))]);
    assert.deepEqual(discoverWebCodexProjectRoots(join(root, 'missing')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('multi-worktree selection refuses ambiguity and accepts exact roots or unique names', () => {
  const t = (root, name, ref) => ({ gitRoot: root, projectName: name, projectStateDir: `/state/${name}`, projectRef: ref });
  const alpha = t('/agg/alpha', 'alpha', 'agent:runner:alpha');
  const alphaFeature = t('/agg/alpha-feature', 'alpha-feature', 'agent:runner:alpha-feature');
  const beta = t('/agg/beta', 'beta', 'agent:runner:beta');

  assert.deepEqual(selectWebCodexTarget([], ''), { target: null, reason: 'no_project' });
  assert.equal(selectWebCodexTarget([beta], '').target, beta);
  assert.deepEqual(selectWebCodexTarget([alpha, beta], ''), { target: null, reason: 'ambiguous_project' });
  assert.equal(selectWebCodexTarget([alpha, beta], '/agg/beta').target, beta);
  assert.equal(selectWebCodexTarget([alpha, alphaFeature], '/agg/alpha-feature').target, alphaFeature);
  assert.equal(selectWebCodexTarget([alpha, alphaFeature], 'alpha-feature').target, alphaFeature);
  assert.equal(selectWebCodexTarget([alpha, beta], 'missing').reason, 'unknown_project');
  // The checkout inside the worktree must win over the branch name of the main checkout.
  assert.equal(selectWebCodexTarget([alpha, alphaFeature], '/agg/alpha').target, alpha);
});

test('an aggregator with several worktrees refuses to fall back to a default WebCodex project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gwa-agg-fallback-'));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  try {
    for (const name of ['alpha', 'beta']) {
      const repo = join(root, name);
      mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'probe@local');
      git(repo, 'config', 'user.name', 'probe');
      writeFileSync(join(repo, 'src.txt'), `${name}\n`);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'init');
    }
    // Default fetch: a custom fetchImpl short-circuits to the explicit single-project mode.
    const client = new LoopbackWebCodexClient({
      env: { XDG_STATE_HOME: join(root, 'state'), GEMINI_WEB_ACP_WEBCODEX_AUTOSTART: '0' },
    });
    assert.equal(client.customFetch, false);
    await assert.rejects(
      client.callTool('read_files', { items: [{ path: 'src.txt' }] }, { cwd: root }),
      { code: 'ERR_WORKSPACE_AMBIGUOUS' },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a symlinked path prefix still selects its exact worktree and never another one', () => {
  const real = mkdtempSync(join(tmpdir(), 'gwa-canon-'));
  try {
    const alpha = join(real, 'alpha');
    const alphaFeature = join(real, 'alpha-feature');
    mkdirSync(alpha);
    mkdirSync(alphaFeature);
    const link = join(real, 'alias');
    symlinkSync(real, link);
    const targets = [
      { gitRoot: realpathSync(alpha), projectName: 'alpha', projectStateDir: '/s/alpha' },
      { gitRoot: realpathSync(alphaFeature), projectName: 'alpha-feature', projectStateDir: '/s/alpha-feature' },
    ];
    // The aliased prefix names the same worktree, not a sibling.
    assert.equal(selectWebCodexTarget(targets, join(link, 'alpha-feature')).target.projectName, 'alpha-feature');
    assert.equal(selectWebCodexTarget(targets, join(link, 'alpha')).target.projectName, 'alpha');
    // A path inside a worktree is not the worktree itself; refuse instead of guessing.
    assert.equal(selectWebCodexTarget(targets, join(link, 'alpha', 'src')).reason, 'unknown_project');
  } finally {
    rmSync(real, { recursive: true, force: true });
  }
});

test('same-turn same-tab ReAct step emits 3-line nonce delta and falls back to full reminder after invalid envelope', async () => {
  const singleLine = buildLoopbackStepNonceReminder({
    nonce: 'abcdef0123456789',
    mode: 'task',
    projectTargets: [{ gitRoot: '/w/one', projectName: 'one' }],
  });
  assert.equal(singleLine.split('\n').length, 3);
  assert.match(singleLine, /^\[Local tool protocol \| mode=task \| nonce=abcdef0123456789\]/m);
  assert.equal(singleLine.includes('"project"'), false);
  assert.equal(singleLine.includes('Tools:'), false);

  const multiLines = buildLoopbackStepNonceReminder({
    nonce: 'abcdef0123456789',
    mode: 'plan',
    projectTargets: [
      { gitRoot: '/w/alpha', projectName: 'alpha' },
      { gitRoot: '/w/beta', projectName: 'beta' },
    ],
  });
  assert.equal(multiLines.split('\n').length, 3);
  assert.match(multiLines, /"project":"<exact worktree path>"/);
  assert.match(multiLines, /Mode: PLAN \(Read-Only\)/);

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new ExtensionWsHub({ token: 't', heartbeatIntervalMs: 0 });
  wsHub.isOnline = () => true;
  const sentPrompts = [];
  let stepNo = 0;
  wsHub.request = async (cmd, payload) => {
    if (cmd !== 'SEND_TURN') return {};
    stepNo += 1;
    sentPrompts.push(payload.text);
    const nonce = extractPromptNonce(payload.text);
    const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_step_delta'].join('/');
    queueMicrotask(() => {
      if (stepNo === 1) {
        const bad = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce: 'wrong_nonce_0000', calls: [{ tool: 'read_files', arguments: { items: [{ path: 'a.txt' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: bad, conversationUrl: convUrl });
      } else if (stepNo === 2) {
        const good = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'a.txt' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: good, conversationUrl: convUrl });
      } else if (stepNo === 3) {
        const good2 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'b.txt' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: good2, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'All done.', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };

  const tools = Array.from({ length: 40 }, (_, i) => ({
    name: i === 0 ? 'read_files' : `extra_tool_${i}`,
    description: 'Sample tool description',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  }));
  const webcodex = {
    resolveTargets: async () => [],
    resolveContext: async () => ({ tools, projectRef: 'agent:c:p' }),
    callTool: async () => ({ isError: false, output: 'ok' }),
  };

  const daemon = createDaemonServer({ token: 't', store, wsHub, webcodex, retryDelayMs: 5 });
  const endpoint = await listenWithSandboxFallback(daemon);
  try {
    // Task 1 triggers an invalid-envelope retry on step 1 -> step 2 must keep full Tools: reminder,
    // and step 3 (after invalidEnvelopeRetries > 0) also stays on full reminder;
    // Task 2 (clean multi-step turn) must use the 3-line nonce delta on its ReAct continuation step!
    store.upsertSession({ sessionId: 's-delta', cwd: '/tmp', mode: 'task' });
    daemon.coordinator.submit({ taskId: 't-err', sessionId: 's-delta', prompt: 'First turn', mode: 'task', directory: '/tmp' });
    await daemon.coordinator.waitForIdle();
    assert.equal(store.get('t-err').status, 'completed');
    assert.match(sentPrompts[0], /Available tools:/);
    assert.match(sentPrompts[1], /\[Local Tool Protocol Error\]/);
    assert.match(sentPrompts[1], /Tools:/);
    assert.match(sentPrompts[2], /Tools:/);

    sentPrompts.length = 0;
    stepNo = 0;
    wsHub.request = async (cmd, payload) => {
      if (cmd !== 'SEND_TURN') return {};
      stepNo += 1;
      sentPrompts.push(payload.text);
      const nonce = extractPromptNonce(payload.text);
      const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_step_delta'].join('/');
      queueMicrotask(() => {
        if (stepNo === 1) {
          const good = [
            '```json',
            JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'a.txt' }] } }] } }),
            '```',
          ].join('\n');
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: good, conversationUrl: convUrl });
        } else {
          wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Clean finish.', conversationUrl: convUrl });
        }
      });
      return { accepted: true };
    };

    daemon.coordinator.submit({ taskId: 't-clean', sessionId: 's-delta', prompt: 'Second turn', mode: 'task', directory: '/tmp' });
    await daemon.coordinator.waitForIdle();
    assert.equal(store.get('t-clean').status, 'completed');
    assert.equal(sentPrompts.length, 2);
    // Turn boundary (sentPrompts[0]) includes full Tools: reminder; continuation step (sentPrompts[1]) uses 3-line delta!
    assert.match(sentPrompts[0], /Tools:/);
    assert.equal(sentPrompts[1].includes('Tools:'), false);
    assert.equal(sentPrompts[1].includes('extra_tool_39'), false);
    assert.match(sentPrompts[1], /\[Local WebCodex Tool Results\]/);
    assert.match(sentPrompts[1], /\[Local tool protocol \| mode=task \| nonce=/);
  } finally {
    await endpoint.close();
    store.close();
  }
});
