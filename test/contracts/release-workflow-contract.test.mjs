import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PACKAGE_VERSION, repoRoot } from '../../src/constants.mjs';
import {
  buildReleaseBundle,
  parseBuildReleaseCliArgs,
  verifyVersionParity,
} from '../../scripts/build-release.mjs';

test('verifyVersionParity locks 4-way version parity across package, constants, manifest, background, and git tag', () => {
  const root = repoRoot();
  const ver = verifyVersionParity({
    rootDir: root,
    expectedTag: `v${PACKAGE_VERSION}`,
  });
  assert.equal(ver, PACKAGE_VERSION);
  assert.equal(
    verifyVersionParity({ rootDir: root, expectedTag: `refs/tags/v${PACKAGE_VERSION}` }),
    PACKAGE_VERSION,
  );

  assert.throws(
    () => verifyVersionParity({ rootDir: root, expectedTag: 'v9.9.9' }),
    /does not match package\.json version/,
  );

  const stage = mkdtempSync(join(tmpdir(), 'gwa-ver-parity-'));
  try {
    mkdirSync(join(stage, 'src'), { recursive: true });
    mkdirSync(join(stage, 'extension'), { recursive: true });
    cpSync(join(root, 'package.json'), join(stage, 'package.json'));
    cpSync(join(root, 'src', 'constants.mjs'), join(stage, 'src', 'constants.mjs'));
    cpSync(join(root, 'extension', 'manifest.json'), join(stage, 'extension', 'manifest.json'));
    cpSync(join(root, 'extension', 'background.js'), join(stage, 'extension', 'background.js'));

    const driftedManifest = JSON.parse(readFileSync(join(stage, 'extension', 'manifest.json'), 'utf8'));
    driftedManifest.version = '0.0.1';
    writeFileSync(join(stage, 'extension', 'manifest.json'), JSON.stringify(driftedManifest, null, 2));
    assert.throws(
      () => verifyVersionParity({ rootDir: stage }),
      /extension\/manifest\.json="0\.0\.1"/,
    );

    driftedManifest.version = PACKAGE_VERSION;
    writeFileSync(join(stage, 'extension', 'manifest.json'), JSON.stringify(driftedManifest, null, 2));
    const driftedBg = readFileSync(join(stage, 'extension', 'background.js'), 'utf8')
      .replace(`EXTENSION_VERSION = '${PACKAGE_VERSION}'`, "EXTENSION_VERSION = '0.0.2'");
    writeFileSync(join(stage, 'extension', 'background.js'), driftedBg);
    assert.throws(
      () => verifyVersionParity({ rootDir: stage }),
      /extension\/background\.js="0\.0\.2"/,
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test('parseBuildReleaseCliArgs parses --tag, --out-dir, and boolean flags deterministically', () => {
  const parsed = parseBuildReleaseCliArgs(['--tag', 'v0.3.0', '--out-dir=/tmp/out', '--no-check-author']);
  assert.deepEqual(parsed, {
    expectedTag: 'v0.3.0',
    outDir: '/tmp/out',
    checkAuthor: false,
    requireZip: true,
  });
  assert.throws(() => parseBuildReleaseCliArgs(['--unknown-flag']), /Unknown build-release argument/);
});

test('GitHub Actions CI and Release workflows enforce hygiene gate, Node 24, zero third-party actions, and v* tag checks', () => {
  const root = repoRoot();
  const ciPath = join(root, '.github', 'workflows', 'ci.yml');
  const releasePath = join(root, '.github', 'workflows', 'release.yml');
  assert.equal(existsSync(ciPath), true, 'Missing .github/workflows/ci.yml');
  assert.equal(existsSync(releasePath), true, 'Missing .github/workflows/release.yml');

  const ciYml = readFileSync(ciPath, 'utf8');
  const releaseYml = readFileSync(releasePath, 'utf8');

  for (const [label, yml] of [['ci.yml', ciYml], ['release.yml', releaseYml]]) {
    assert.match(yml, /node-version:\s*'24'/, `${label} must pin Node.js 24`);
    assert.match(yml, /check-open-source-hygiene\.mjs --check-author/, `${label} must run hygiene + author gate`);
    assert.match(yml, /npm test/, `${label} must run full test suite`);
    assert.match(yml, /build-release\.mjs --require-zip/, `${label} must verify release bundle with --require-zip`);
    assert.match(yml, /shasum -a 256 -c SHA256SUMS\.txt/, `${label} must verify SHA256SUMS.txt`);

    const usesMatches = [...yml.matchAll(/^\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
    assert.ok(usesMatches.length >= 2, `${label} should use official GitHub actions`);
    for (const actionRef of usesMatches) {
      assert.match(
        actionRef,
        /^actions\/(?:checkout|setup-node|upload-artifact)@v4$/,
        `${label} uses non-first-party or unpinned action "${actionRef}"`,
      );
    }
  }

  assert.match(ciYml, /ubuntu-latest/);
  assert.match(ciYml, /macos-latest/);
  assert.match(releaseYml, /tags:\s*\n\s*-\s*'v\*'/);
  assert.match(releaseYml, /--tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(releaseYml, /gh release create/);
  assert.match(releaseYml, /--verify-tag/);

  const outDir = mkdtempSync(join(tmpdir(), 'gwa-ci-contract-dist-'));
  try {
    const res = buildReleaseBundle({
      rootDir: root,
      outDir,
      checkAuthor: false,
      expectedTag: `v${PACKAGE_VERSION}`,
      requireZip: true,
    });
    assert.equal(res.ok, true);
    assert.ok(res.extensionZip?.bytes > 0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
