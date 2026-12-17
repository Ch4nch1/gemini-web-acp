import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AutoBootstrapTracker,
  buildWorkspaceAutoBootstrapDigest,
  isAutoBootstrapEnabled,
  prependAutoBootstrapIfClaimed,
} from '../src/auto-bootstrap.mjs';
import { WebTaskCoordinator } from '../src/daemon.mjs';
import { slimInitialHostEnvelope } from '../src/harness.mjs';
import { TaskStore } from '../src/store.mjs';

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

test('slimInitialHostEnvelope strips static T3 XML boilerplate on Turn 1 while keeping user_request, workspace_folders, and runtime_info', () => {
  const t3Static = `<t3_code_instructions>\n${'Static T3 instructions line.\n'.repeat(180)}</t3_code_instructions>`;
  const prStatic = `<pull_request_linking>\n${'PR linking rule.\n'.repeat(30)}</pull_request_linking>`;
  const folders = '<workspace_folders>\n- demo: /Users/example/work/demo\n</workspace_folders>';
  const raw = `${t3Static}\n${prStatic}\n<user_request>\nExplain src/index.ts\n</user_request>\n<runtime_info>Prefer concise answers.</runtime_info>\n${folders}`;

  assert.ok(raw.length > 5_500);
  const slimmed = slimInitialHostEnvelope(raw);
  assert.ok(slimmed.length < 500, `Expected slim Turn-1 prompt < 500 chars, got ${slimmed.length}`);
  assert.equal(slimmed.includes('Static T3 instructions line'), false);
  assert.equal(slimmed.includes('PR linking rule'), false);
  assert.match(slimmed, /<user_request>\s*Explain src\/index\.ts\s*<\/user_request>/);
  assert.match(slimmed, /<workspace_folders>\s*- demo: \/Users\/example\/work\/demo\s*<\/workspace_folders>/);
  assert.match(slimmed, /<runtime_info>Prefer concise answers\.<\/runtime_info>/);

  // Non-envelope prompts pass through unchanged
  assert.equal(slimInitialHostEnvelope('Plain direct prompt'), 'Plain direct prompt');
});

test('buildWorkspaceAutoBootstrapDigest builds a compact <=1200-char workspace summary and AutoBootstrapTracker claims at most once per generation', () => {
  const ws = mkdtempSync(join(tmpdir(), 'gwa-autoboot-'));
  try {
    mkdirSync(join(ws, '.git', 'refs', 'heads'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', 'ignored-pkg'), { recursive: true });
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'test'), { recursive: true });
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/feat/auto-bootstrap\n');
    writeFileSync(join(ws, 'AGENTS.md'), '# Agents\nAI 必须遵循：严禁跨目录写文件\n');
    writeFileSync(join(ws, 'DESIGN.md'), '# Architecture\n');
    writeFileSync(
      join(ws, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: { test: 'node --test', lint: 'node scripts/lint.mjs', build: 'node scripts/build.mjs' },
      }),
    );

    const digest = buildWorkspaceAutoBootstrapDigest({ cwd: ws, maxChars: 1_200 });
    assert.ok(digest.length > 0 && digest.length <= 1_200);
    assert.match(digest, /git: `feat\/auto-bootstrap`/);
    assert.match(digest, /src\//);
    assert.match(digest, /test\//);
    assert.equal(digest.includes('node_modules'), false, 'ignored directories must not bloat digest');
    assert.match(digest, /AGENTS\.md/);
    assert.match(digest, /DESIGN\.md/);
    assert.match(digest, /package\.json \(demo-app\) scripts: test, lint, build/);

    const tracker = new AutoBootstrapTracker();
    const first = prependAutoBootstrapIfClaimed({
      tracker,
      sessionId: 'sess-1',
      cwd: ws,
      generation: '0:r0',
      formattedBatch: '[Tool #1: read_files | status=ok]\nhello',
    });
    assert.equal(first.injected, true);
    assert.match(first.output, /\[Workspace Auto-Bootstrap — first local tool call context\]/);
    assert.match(first.output, /\[Tool #1: read_files \| status=ok\]/);

    const secondSameGen = prependAutoBootstrapIfClaimed({
      tracker,
      sessionId: 'sess-1',
      cwd: ws,
      generation: '0:r0',
      formattedBatch: '[Tool #1: read_files | status=ok]\nworld',
    });
    assert.equal(secondSameGen.injected, false);
    assert.equal(secondSameGen.output, '[Tool #1: read_files | status=ok]\nworld');

    // New tab generation (e.g. after rollover or /compact) re-claims cleanly once
    const nextGen = prependAutoBootstrapIfClaimed({
      tracker,
      sessionId: 'sess-1',
      cwd: ws,
      generation: '0:r1',
      formattedBatch: '[Tool #1: read_files | status=ok]\nrolled',
    });
    assert.equal(nextGen.injected, true);

    tracker.releaseSession('sess-1');
    assert.equal(tracker.hasClaimed({ sessionId: 'sess-1', cwd: ws, generation: '0:r0' }), false);
    assert.equal(isAutoBootstrapEnabled({}), true);
    assert.equal(isAutoBootstrapEnabled({ GEMINI_WEB_ACP_AUTO_BOOTSTRAP: '0' }), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('WebTaskCoordinator slims Turn-1 host envelope, injects Auto-Bootstrap only on the first local tool call, and re-injects after rollover', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'gwa-coord-boot-'));
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'AGENTS.md'), '# Repo Rules\n');
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'coord-boot-ws', scripts: { test: 'node --test' } }));

  const store = new TaskStore({ dbPath: ':memory:' });
  const wsHub = new EventEmitter();
  wsHub.isOnline = () => true;
  const sentTurns = [];

  const mockWebcodex = {
    async resolveContext() {
      return {
        tools: [{ name: 'read_files', description: 'Read files', inputSchema: { type: 'object', properties: {} } }],
        url: '',
        projectRef: 'agent:local:boot',
      };
    },
    async callTool(_name, args) {
      return { isError: false, output: `body:${JSON.stringify(args)}` };
    },
  };

  wsHub.request = async (command, payload) => {
    if (command !== 'SEND_TURN') return {};
    sentTurns.push(payload);
    const nonce = extractPromptNonce(payload.text);
    const step = sentTurns.length;
    const conv1 = ['https:', '', 'gemini.google.com', 'app', 'conv_boot_tab1'].join('/');
    const conv2 = ['https:', '', 'gemini.google.com', 'app', 'conv_boot_tab2'].join('/');
    queueMicrotask(() => {
      if (step === 1) {
        const call1 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'a.js' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: call1, conversationUrl: conv1 });
      } else if (step === 2) {
        const call2 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'b.js' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: call2, conversationUrl: conv1 });
      } else if (step === 3) {
        // Trigger proactive rollover after 3rd tool call (`proactiveRolloverSteps: 3`)
        const call3 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'c.js' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: call3, conversationUrl: conv1 });
      } else if (step === 4) {
        // Fresh rolled-over tab makes its first tool call -> should re-claim Auto-Bootstrap for generation r1!
        const call4 = [
          '```json',
          JSON.stringify({ gwa_mcp_call: { nonce, calls: [{ tool: 'read_files', arguments: { items: [{ path: 'd.js' }] } }] } }),
          '```',
        ].join('\n');
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: call4, conversationUrl: conv2 });
      } else {
        wsHub.emit('event', { type: 'TURN_DONE', turnId: payload.turnId, finalText: 'All files inspected.', conversationUrl: conv2 });
      }
    });
    return { accepted: true };
  };

  const coordinator = new WebTaskCoordinator({
    store,
    wsHub,
    webcodex: mockWebcodex,
    proactiveRolloverSteps: 3,
    timeoutMs: 2_000,
  });

  try {
    store.upsertSession({ sessionId: 'sess_boot', cwd: ws, mode: 'task' });
    const wrappedTurn1 = [
      `<t3_code_instructions>\n${'Verbose T3 static instructions.\n'.repeat(160)}</t3_code_instructions>`,
      '<user_request>\nInspect a.js through d.js\n</user_request>',
    ].join('\n');

    coordinator.submit({
      taskId: 'task_boot_1',
      sessionId: 'sess_boot',
      prompt: wrappedTurn1,
      mode: 'task',
      directory: ws,
    });
    await until(() => store.get('task_boot_1')?.status === 'completed');

    assert.equal(sentTurns.length, 5);
    // Step 1 (Turn 1 initial prompt): static T3 XML stripped AND no premature workspace digest stuffed yet
    assert.equal(sentTurns[0].text.includes('Verbose T3 static instructions.'), false);
    assert.equal(sentTurns[0].text.includes('[Workspace Auto-Bootstrap'), false);

    // Step 2 (first tool call return in tab 1): Auto-Bootstrap injected!
    assert.equal(sentTurns[1].text.includes('[Workspace Auto-Bootstrap — first local tool call context]'), true);
    assert.equal(sentTurns[1].text.includes('coord-boot-ws'), true);

    // Step 3 (second tool call return in tab 1): NOT injected again!
    assert.equal(sentTurns[2].text.includes('[Workspace Auto-Bootstrap'), false);

    // Step 4 (proactive rollover prompt carrying 3rd tool call result from tab 1): still generation r0 during execution, not duplicated
    assert.equal(sentTurns[3].newChat, true);
    assert.equal(sentTurns[3].text.includes('[Workspace Auto-Bootstrap'), false);

    // Step 5 (first tool call return inside fresh rolled-over tab 2, generation r1): re-injected once for the new tab!
    assert.equal(sentTurns[4].text.includes('[Workspace Auto-Bootstrap — first local tool call context]'), true);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
