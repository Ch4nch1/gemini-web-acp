#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'node:crypto';
import { PACKAGE_NAME, PACKAGE_VERSION } from '../src/constants.mjs';
import { auditRepositoryHygiene } from './check-open-source-hygiene.mjs';

const EXTENSION_RELEASE_FILES = [
  'manifest.json',
  'background.js',
  'content.js',
  'keep-awake.js',
  'popup.html',
  'popup.js',
];

const ROOT_RELEASE_FILES = [
  'package.json',
  'upstreams.lock.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'CONTRIBUTING.md',
  'AGENTS.md',
];

export function buildReleaseBundle({
  rootDir = resolve(fileURLToPath(new URL('..', import.meta.url))),
  outDir = null,
  checkAuthor = false,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const targetOutDir = resolve(outDir || join(resolvedRoot, 'dist'));

  const hygiene = auditRepositoryHygiene({
    rootDir: resolvedRoot,
    checkAuthor,
  });
  if (!hygiene.ok) {
    const err = new Error(`Release build blocked by open-source hygiene check:\n${hygiene.issues.join('\n')}`);
    err.issues = hygiene.issues;
    throw err;
  }

  const pkg = JSON.parse(readFileSync(join(resolvedRoot, 'package.json'), 'utf8'));
  const version = pkg.version || PACKAGE_VERSION;
  const bundleBaseName = `${PACKAGE_NAME}-v${version}`;
  const extArchiveName = `${PACKAGE_NAME}-extension-v${version}.zip`;
  const tarArchiveName = `${bundleBaseName}.tar.gz`;

  mkdirSync(targetOutDir, { recursive: true });
  const stageRoot = mkdtempSync(join(tmpdir(), 'gwa-release-stage-'));
  const bundleDir = join(stageRoot, bundleBaseName);
  mkdirSync(bundleDir, { recursive: true });

  try {
    cpSync(join(resolvedRoot, 'src'), join(bundleDir, 'src'), { recursive: true });
    chmodSync(join(bundleDir, 'src', 'cli.mjs'), 0o755);

    mkdirSync(join(bundleDir, 'scripts'), { recursive: true });
    for (const scriptFile of ['check-open-source-hygiene.mjs', 'build-release.mjs']) {
      const srcScript = join(resolvedRoot, 'scripts', scriptFile);
      if (existsSync(srcScript)) {
        cpSync(srcScript, join(bundleDir, 'scripts', scriptFile));
        chmodSync(join(bundleDir, 'scripts', scriptFile), 0o755);
      }
    }

    mkdirSync(join(bundleDir, 'extension'), { recursive: true });
    for (const extFile of EXTENSION_RELEASE_FILES) {
      const srcExt = join(resolvedRoot, 'extension', extFile);
      if (!existsSync(srcExt)) {
        throw new Error(`Missing required extension release file: extension/${extFile}`);
      }
      cpSync(srcExt, join(bundleDir, 'extension', extFile));
    }

    // Hard guarantee: never leak a developer's local bridge-config.json token into a release artifact
    if (existsSync(join(bundleDir, 'extension', 'bridge-config.json'))) {
      rmSync(join(bundleDir, 'extension', 'bridge-config.json'), { force: true });
    }

    for (const rootFile of ROOT_RELEASE_FILES) {
      const srcFile = join(resolvedRoot, rootFile);
      if (existsSync(srcFile)) {
        cpSync(srcFile, join(bundleDir, rootFile));
      }
    }

    const tarPath = join(targetOutDir, tarArchiveName);
    rmSync(tarPath, { force: true });
    const tarRes = spawnSync('tar', ['-czf', tarPath, '-C', stageRoot, bundleBaseName], {
      encoding: 'utf8',
    });
    if (tarRes.status !== 0 || !existsSync(tarPath)) {
      throw new Error(`tar packaging failed: ${tarRes.stderr || tarRes.status}`);
    }

    const artifacts = [tarPath];
    const extZipPath = join(targetOutDir, extArchiveName);
    rmSync(extZipPath, { force: true });
    const zipProbe = spawnSync('which', ['zip'], { encoding: 'utf8' });
    if (zipProbe.status === 0) {
      const zipRes = spawnSync('zip', ['-qr', extZipPath, ...EXTENSION_RELEASE_FILES], {
        cwd: join(bundleDir, 'extension'),
        encoding: 'utf8',
      });
      if (zipRes.status === 0 && existsSync(extZipPath)) {
        artifacts.push(extZipPath);
      }
    }

    const checksumLines = artifacts.map((filePath) => {
      const digest = hash('sha256', readFileSync(filePath), 'hex');
      return `${digest}  ${basename(filePath)}`;
    });
    const checksumsPath = join(targetOutDir, 'SHA256SUMS.txt');
    writeFileSync(checksumsPath, `${checksumLines.join('\n')}\n`, 'utf8');

    return {
      ok: true,
      version,
      outDir: targetOutDir,
      tarball: {
        path: tarPath,
        bytes: statSync(tarPath).size,
      },
      extensionZip: existsSync(extZipPath)
        ? { path: extZipPath, bytes: statSync(extZipPath).size }
        : null,
      checksumsPath,
      checksums: checksumLines,
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = buildReleaseBundle({ checkAuthor: true });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
