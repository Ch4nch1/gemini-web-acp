import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ensureCliExecutable, isCliEntryPoint } from '../../src/cli.mjs';
import { detectChromiumTarget } from '../../src/browser.mjs';

const CLI_SOURCE = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const CFT_SUFFIX = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

test('symlinked launch resolves to the CLI entry point', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-entry-'));
  const link = join(dir, 'gemini-web-acp');
  try {
    symlinkSync(CLI_SOURCE, link);
    assert.equal(isCliEntryPoint(link), true);
    assert.equal(isCliEntryPoint('/bin/sh'), false);
    assert.equal(isCliEntryPoint(''), false);
    assert.equal(isCliEntryPoint(undefined), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureCliExecutable adds the execute bit that T3 requires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwa-exec-'));
  const copy = join(dir, 'cli.mjs');
  try {
    copyFileSync(CLI_SOURCE, copy);
    chmodSync(copy, 0o644);
    const result = ensureCliExecutable(copy);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.notEqual(statSync(copy).mode & 0o111, 0);

    const again = ensureCliExecutable(copy);
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser discovery prefers an unpacked-capable build over branded Chrome', () => {
  const target = detectChromiumTarget();
  if (target === null) return;
  // Branded Chrome ignores --load-extension, so it is only the last resort.
  assert.notEqual(target.appName, 'Google Chrome');

  const forced = detectChromiumTarget({ ...process.env, GEMINI_WEB_ACP_BROWSER: 'chrome' });
  assert.equal(forced?.appName, 'Google Chrome');
  assert.equal(forced.executable.endsWith('Google Chrome'), true);
});

test('browser discovery reports Chrome for Testing distinctly from branded Chrome', () => {
  const target = detectChromiumTarget();
  if (target?.appName === 'Google Chrome for Testing') {
    assert.equal(target.executable.endsWith(CFT_SUFFIX), true);
  }
});
