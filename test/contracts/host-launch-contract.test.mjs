import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ensureCliExecutable, isCliEntryPoint } from '../../src/cli.mjs';
import {
  ManagedBrowserController,
  detectChromiumTarget,
  isExtensionInstalledInProfile,
  readProfileSingletonLockPid,
} from '../../src/browser.mjs';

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

test('SingletonLock and extensionless branded Chrome upgrade flag are detected cleanly', () => {
  const state = mkdtempSync(join(tmpdir(), 'gwa-bstate-'));
  try {
    const profileDir = join(state, 'browser-slots', 'default');
    mkdirSync(join(profileDir, 'Default'), { recursive: true });
    symlinkSync(`mac.local-${process.pid}`, join(profileDir, 'SingletonLock'));

    assert.equal(readProfileSingletonLockPid(profileDir), process.pid);
    assert.equal(isExtensionInstalledInProfile(profileDir), false);

    writeFileSync(
      join(state, 'browser-slots', 'default.proc.json'),
      JSON.stringify({
        pid: process.pid,
        profileDir,
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      }),
    );

    const fakeCft = join(state, 'fake-cft');
    writeFileSync(fakeCft, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const ctrl = new ManagedBrowserController({
      env: {
        GEMINI_WEB_ACP_DIR: state,
        GEMINI_WEB_ACP_BROWSER_BIN: fakeCft,
      },
    });
    const st = ctrl.status();
    assert.equal(st.running, true);
    assert.equal(st.shouldReplaceWithUnpacked, true);

    writeFileSync(join(profileDir, 'Default', 'Preferences'), '{"name":"Gemini Web ACP Bridge"}');
    assert.equal(isExtensionInstalledInProfile(profileDir), true);
    assert.equal(ctrl.status().shouldReplaceWithUnpacked, false);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
