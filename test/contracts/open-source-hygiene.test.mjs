import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { repoRoot } from '../../src/constants.mjs';
import {
  auditRepositoryHygiene,
  scanFileContentForLeaks,
  validateGitAuthorIdentity,
} from '../../scripts/check-open-source-hygiene.mjs';

test('tracked repository passes all open-source PII, credential, license, and manifest hygiene gates', () => {
  const result = auditRepositoryHygiene({
    rootDir: repoRoot(),
    checkAuthor: true,
  });
  assert.deepEqual(result.issues, [], `Open-source hygiene violations:\n${result.issues.join('\n')}`);
  assert.ok(result.checkedCount >= 25);
});

test('open-source hygiene gate catches leaked home paths, real session URLs, tokens, .local emails, and exposed bridge-config', () => {
  // 1) Author identity counterexamples
  assert.equal(validateGitAuthorIdentity({ name: 'Dev', email: 'dev@example.com' }).length, 0);
  assert.ok(validateGitAuthorIdentity({ name: 'Dev', email: 'dev@MacBook-Pro.local' }).length > 0);
  assert.ok(validateGitAuthorIdentity({ name: '', email: 'dev@example.com' }).length > 0);

  // 2) Content leak counterexamples (constructed dynamically so this file stays clean)
  const fakeHome = ['/Users', 'realdeveloper', 'Desktop', 'secret-repo'].join('/');
  const allowedSyntheticHome = ['/Users', 'test', 'Desktop', 'fixture'].join('/');
  assert.equal(scanFileContentForLeaks('docs/note.md', allowedSyntheticHome).length, 0);
  assert.ok(scanFileContentForLeaks('docs/note.md', fakeHome).some((m) => m.includes('local developer home path')));

  const realSessionUrl = ['https://gemini.google.com/app', 'a06d717af036181f'].join('/');
  assert.ok(scanFileContentForLeaks('docs/note.md', realSessionUrl).some((m) => m.includes('conversation URL')));

  const fakePat = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234'].join('');
  assert.ok(scanFileContentForLeaks('src/demo.mjs', fakePat).some((m) => m.includes('github_pat')));

  // 3) Manifest web_accessible_resources & forbidden tracked file counterexamples
  const dir = mkdtempSync(join(tmpdir(), 'gwa-oss-gate-'));
  try {
    mkdirSync(join(dir, 'extension'), { recursive: true });
    writeFileSync(
      join(dir, 'extension', 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        web_accessible_resources: [{ resources: ['bridge-config.json'], matches: ['<all_urls>'] }],
      }),
    );
    writeFileSync(join(dir, 'extension', 'bridge-config.json'), '{"token":"secret"}');

    const badAudit = auditRepositoryHygiene({
      rootDir: dir,
      files: ['extension/manifest.json', 'extension/bridge-config.json'],
      requireRootDocs: true,
    });
    assert.equal(badAudit.ok, false);
    assert.ok(badAudit.issues.some((m) => m.includes('Missing required open-source root file: LICENSE')));
    assert.ok(badAudit.issues.some((m) => m.includes('web_accessible_resources')));
    assert.ok(badAudit.issues.some((m) => m.includes('bridge-config.json: sensitive runtime')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
