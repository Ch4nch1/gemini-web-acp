import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { isReadOnlyWebCodexTool } from '../src/harness.mjs';
import {
  diagnoseJsonSyntax,
  resolveJsonRecoveryPolicy,
} from '../src/json-recovery.mjs';
import { TaskStore } from '../src/store.mjs';
import {
  inspectInvalidToolEnvelopeDetail,
  parseLoopbackToolCallsWithMeta,
} from '../src/webcodex.mjs';

const FENCE = '`'.repeat(3);
const TOOLS = [
  { name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
  { name: 'edit_project_files', description: 'Edit files', inputSchema: { type: 'object', properties: {} } },
];

async function until(pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('resolveJsonRecoveryPolicy supports presets, allowlist overrides, max hints, and legacy rollback env', () => {
  const def = resolveJsonRecoveryPolicy({});
  assert.equal(def.preset, 'safe-tail');
  assert.equal(def.categories.trailingComma, 'repair');
  assert.equal(def.categories.missingOuterBrace, 'repair');
  assert.equal(def.categories.bomAndControlWs, 'repair');
  assert.equal(def.categories.commentsOutsideStrings, 'hint');
  assert.equal(def.categories.pythonLiterals, 'hint');
  assert.equal(def.maxDiagnosticPromptBacks, 2);

  const legacyOff = resolveJsonRecoveryPolicy({ GEMINI_WEB_ACP_NARROW_JSON_REPAIR: '0' });
  assert.equal(legacyOff.preset, 'strict');
  assert.equal(legacyOff.categories.trailingComma, 'hint');
  assert.equal(legacyOff.categories.missingOuterBrace, 'hint');

  const strict = resolveJsonRecoveryPolicy({ GEMINI_WEB_ACP_JSON_POLICY: 'strict', GEMINI_WEB_ACP_JSON_MAX_HINTS: '1' });
  assert.equal(strict.preset, 'strict');
  assert.equal(strict.maxDiagnosticPromptBacks, 1);

  const onlyTrailing = resolveJsonRecoveryPolicy({
    GEMINI_WEB_ACP_JSON_POLICY: 'safe-tail',
    GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES: 'trailingComma,truncatedStringOrArgs',
  });
  assert.equal(onlyTrailing.categories.trailingComma, 'repair');
  assert.equal(onlyTrailing.categories.missingOuterBrace, 'hint');
  assert.equal(onlyTrailing.categories.truncatedStringOrArgs, undefined);

  const noneAllowed = resolveJsonRecoveryPolicy({
    GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES: 'none',
  });
  assert.equal(noneAllowed.categories.trailingComma, 'hint');
  assert.equal(noneAllowed.categories.missingOuterBrace, 'hint');
});

test('Stage 2 normalizer enforces per-category policy and auto-downgrades Tier B repairs on mutating tools', () => {
  const nonce = 'beef1234';

  const trailingOnlyPolicy = resolveJsonRecoveryPolicy({
    GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES: 'trailingComma',
  });
  const withTrailingComma = `${FENCE}json\n{"gwa_mcp_call":{"nonce":"${nonce}","calls":[{"tool":"read_files","arguments":{"items":["a.js",]},}],}}\n${FENCE}`;
  const resTrailing = parseLoopbackToolCallsWithMeta(withTrailingComma, { nonce, tools: TOOLS, jsonPolicy: trailingOnlyPolicy });
  assert.equal(resTrailing.calls.length, 1);
  assert.deepEqual(resTrailing.repairs[0].categories, ['trailingComma']);

  const withMissingBrace = `${FENCE}json\n{"gwa_mcp_call":{"nonce":"${nonce}","calls":[{"tool":"read_files","arguments":{"items":["a.js"]}}]}\n${FENCE}`;
  const resMissing = parseLoopbackToolCallsWithMeta(withMissingBrace, { nonce, tools: TOOLS, jsonPolicy: trailingOnlyPolicy });
  assert.equal(resMissing.calls.length, 0);

  const withBomAndNbsp = `${FENCE}json\n\uFEFF{"gwa_mcp_call":\u00A0{"nonce":"${nonce}","calls":[{"tool":"read_files","arguments":{"items":["a.js"]}}]}}\n${FENCE}`;
  const resBom = parseLoopbackToolCallsWithMeta(withBomAndNbsp, { nonce, tools: TOOLS });
  assert.equal(resBom.calls.length, 1);
  assert.ok(resBom.repairs[0].categories.includes('bomAndControlWs'));

  const relaxedPolicy = resolveJsonRecoveryPolicy({ GEMINI_WEB_ACP_JSON_POLICY: 'readonly-relaxed' });
  const readOnlyPyAndComment = `${FENCE}json\n{\n  // read-only inspection\n  "gwa_mcp_call": {"nonce":"${nonce}","calls":[{"tool":"read_files","arguments":{"recursive": True, "filter": None}}]}\n}\n${FENCE}`;
  assert.equal(parseLoopbackToolCallsWithMeta(readOnlyPyAndComment, { nonce, tools: TOOLS, isReadOnlyTool: isReadOnlyWebCodexTool }).calls.length, 0);

  const repairedReadOnly = parseLoopbackToolCallsWithMeta(readOnlyPyAndComment, {
    nonce,
    tools: TOOLS,
    jsonPolicy: relaxedPolicy,
    isReadOnlyTool: isReadOnlyWebCodexTool,
  });
  assert.equal(repairedReadOnly.calls.length, 1);
  assert.equal(repairedReadOnly.calls[0].arguments.recursive, true);
  assert.equal(repairedReadOnly.calls[0].arguments.filter, null);
  assert.ok(repairedReadOnly.repairs[0].categories.includes('commentsOutsideStrings'));
  assert.ok(repairedReadOnly.repairs[0].categories.includes('pythonLiterals'));

  const mutatingPy = `${FENCE}json\n{"gwa_mcp_call":{"nonce":"${nonce}","calls":[{"tool":"edit_project_files","arguments":{"dryRun": False, "path": "a.js"}}]}}\n${FENCE}`;
  const downgradedMutating = parseLoopbackToolCallsWithMeta(mutatingPy, {
    nonce,
    tools: TOOLS,
    jsonPolicy: relaxedPolicy,
    isReadOnlyTool: isReadOnlyWebCodexTool,
  });
  assert.equal(downgradedMutating.calls.length, 0, 'Tier B repair must auto-downgrade to hint for mutating tools');
  const mutDiag = inspectInvalidToolEnvelopeDetail(mutatingPy, {
    nonce,
    tools: TOOLS,
    jsonPolicy: relaxedPolicy,
    isReadOnlyTool: isReadOnlyWebCodexTool,
  });
  assert.equal(mutDiag?.code, 'PYTHON_LITERAL');
  assert.equal(mutDiag?.path, '$.gwa_mcp_call.calls[0].arguments.dryRun');
});

test('Stage 3 diagnostic parser reports exact line:col, JSONPath, failure class, and windowed caret codeFrame', () => {
  const rawNewline = '{"gwa_mcp_call":{"nonce":"12345678","calls":[{"tool":"edit_project_files","arguments":{"content":"line1\nline2"}}]}}';
  const nlDiag = diagnoseJsonSyntax(rawNewline);
  assert.equal(nlDiag.code, 'UNESCAPED_CONTROL_CHAR');
  assert.equal(nlDiag.line, 1);
  assert.equal(nlDiag.path, '$.gwa_mcp_call.calls[0].arguments.content');
  assert.match(nlDiag.codeFrame, /\^/);
  assert.match(nlDiag.fixHint, /\\n/);

  const innerQuote = '{"gwa_mcp_call":{"nonce":"12345678","calls":[{"tool":"edit_project_files","arguments":{"content":"say "hello" now"}}]}}';
  const qDiag = diagnoseJsonSyntax(innerQuote);
  assert.equal(qDiag.code, 'MISSING_COMMA_OR_UNESCAPED_QUOTE');
  assert.equal(qDiag.path, '$.gwa_mcp_call.calls[0].arguments');
  assert.match(qDiag.fixHint, /unescaped inner double quote/i);
  assert.match(qDiag.codeFrame, /\^/);

  const longBad = `{"gwa_mcp_call":{"nonce":"12345678","calls":[{"tool":"edit_project_files","arguments":{"prefix":"${'a'.repeat(120)}","bad":True}}]}}`;
  const longDiag = diagnoseJsonSyntax(longBad, { windowChars: 24 });
  assert.equal(longDiag.code, 'PYTHON_LITERAL');
  assert.equal(longDiag.path, '$.gwa_mcp_call.calls[0].arguments.bad');
  assert.ok(longDiag.codeFrame.includes('...'));
  assert.ok(longDiag.codeFrame.includes('^'));
});

test('WebTaskCoordinator honors GEMINI_WEB_ACP_JSON_POLICY=strict by prompting back with caret codeFrame instead of silent repair', async () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const turnPayloads = [];
  const logs = [];
  const convUrl = ['https:', '', 'gemini.google.com', 'app', 'conv_strict_policy'].join('/');

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    turnPayloads.push(payload);
    const m = payload.text.match(/"nonce":"([a-f0-9]{8})"/i);
    const activeNonce = m ? m[1] : 'deadbeef';
    queueMicrotask(() => {
      if (turnPayloads.length === 1) {
        const missingOne = JSON.stringify({
          gwa_mcp_call: { nonce: activeNonce, calls: [{ tool: 'read_files', arguments: { items: ['README.md'] } }] },
        }).slice(0, -1);
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `${FENCE}json\n${missingOne}\n${FENCE}`, conversationUrl: convUrl });
      } else if (turnPayloads.length === 2) {
        assert.match(payload.text, /\[JSON Syntax Location\]/);
        assert.match(payload.text, /\^/);
        assert.match(payload.text, /missing 1 closing bracket/);
        const fixed = JSON.stringify({
          gwa_mcp_call: { nonce: activeNonce, calls: [{ tool: 'read_files', arguments: { items: ['README.md'] } }] },
        });
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: `${FENCE}json\n${fixed}\n${FENCE}`, conversationUrl: convUrl });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'Strict hint recovery succeeded.', conversationUrl: convUrl });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    env: { ...process.env, GEMINI_WEB_ACP_JSON_POLICY: 'strict', GEMINI_WEB_ACP_JSON_MAX_HINTS: '2' },
    log: (entry) => logs.push(entry),
    webcodex: {
      async resolveContext() { return { tools: TOOLS, url: '', projectRef: 'agent:local:strict' }; },
      async callTool() { return { isError: false, output: 'README content' }; },
    },
    timeoutMs: 2000,
  });

  try {
    coordinator.submit({
      taskId: 't_strict_hint',
      sessionId: 's_strict_hint',
      prompt: 'Read README',
      mode: 'task',
      directory: process.cwd(),
    });
    await until(() => store.get('t_strict_hint')?.status === 'completed');
    assert.equal(store.get('t_strict_hint').reply, 'Strict hint recovery succeeded.');
    assert.equal(turnPayloads.length, 3);
    assert.equal(logs.filter((e) => e.event === 'repaired_tool_envelope').length, 0);
    const retries = logs.filter((e) => e.event === 'invalid_tool_envelope_retry');
    assert.equal(retries.length, 1);
    assert.equal(retries[0].code, 'UNCLOSED_CONTAINER');
    assert.equal(retries[0].line, 1);
  } finally {
    store.close();
  }
});
