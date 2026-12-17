#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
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
import { PACKAGE_NAME, PACKAGE_VERSION } from '../src/constants.mjs';
import { auditRepositoryHygiene } from './check-open-source-hygiene.mjs';

const EXTENSION_RELEASE_FILES = [
  'manifest.json',
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
];

const ROOT_RELEASE_FILES = [
  'package.json',
  'upstreams.lock.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'DESIGN.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'AGENTS.md',
];

export function verifyVersionParity({
  rootDir,
  expectedTag = null,
  constantsVersion = null,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const pkgPath = join(resolvedRoot, 'package.json');
  const manifestPath = join(resolvedRoot, 'extension', 'manifest.json');
  const bgPath = join(resolvedRoot, 'extension', 'background.js');
  const constantsPath = join(resolvedRoot, 'src', 'constants.mjs');

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const pkgVersion = String(pkg.version || '').trim();
  if (!pkgVersion) {
    throw new Error('package.json is missing a valid "version" field.');
  }

  let effectiveConstantsVersion = constantsVersion;
  if (!effectiveConstantsVersion && existsSync(constantsPath)) {
    const constantsSrc = readFileSync(constantsPath, 'utf8');
    const m = constantsSrc.match(/PACKAGE_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (m) effectiveConstantsVersion = m[1].trim();
  }
  if (effectiveConstantsVersion && effectiveConstantsVersion !== pkgVersion) {
    throw new Error(
      `Version mismatch: package.json="${pkgVersion}" vs src/constants.mjs="${effectiveConstantsVersion}".`,
    );
  }

  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const manifestVersion = String(manifest.version || '').trim();
    if (manifestVersion !== pkgVersion) {
      throw new Error(
        `Version mismatch: package.json="${pkgVersion}" vs extension/manifest.json="${manifestVersion}".`,
      );
    }
  }

  if (existsSync(bgPath)) {
    const bgSrc = readFileSync(bgPath, 'utf8');
    const m = bgSrc.match(/EXTENSION_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (m && m[1].trim() !== pkgVersion) {
      throw new Error(
        `Version mismatch: package.json="${pkgVersion}" vs extension/background.js="${m[1].trim()}".`,
      );
    }
  }

  if (expectedTag !== null && expectedTag !== undefined && String(expectedTag).trim() !== '') {
    const rawTag = String(expectedTag).trim().replace(/^refs\/tags\//, '');
    const normalizedTagVersion = rawTag.startsWith('v') ? rawTag.slice(1) : rawTag;
    if (normalizedTagVersion !== pkgVersion) {
      throw new Error(
        `Release tag "${rawTag}" does not match package.json version "${pkgVersion}" (expected tag "v${pkgVersion}").`,
      );
    }
  }

  return pkgVersion;
}

function createExtensionZipArchive({ extDir, extZipPath, files }) {
  rmSync(extZipPath, { force: true });
  const zipProbe = spawnSync('which', ['zip'], { encoding: 'utf8' });
  if (zipProbe.status === 0) {
    const zipRes = spawnSync('zip', ['-qr', extZipPath, ...files], {
      cwd: extDir,
      encoding: 'utf8',
    });
    if (zipRes.status === 0 && existsSync(extZipPath)) {
      return true;
    }
  }

  const pyProbe = spawnSync('which', ['python3'], { encoding: 'utf8' });
  if (pyProbe.status === 0) {
    const pyScript = [
      'import os, sys, zipfile',
      'out_path = sys.argv[1]',
      'files = sys.argv[2:]',
      'with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
      '    for rel in files:',
      '        zf.write(rel, arcname=rel)',
    ].join('\n');
    const pyRes = spawnSync('python3', ['-c', pyScript, extZipPath, ...files], {
      cwd: extDir,
      encoding: 'utf8',
    });
    if (pyRes.status === 0 && existsSync(extZipPath)) {
      return true;
    }
  }
  return false;
}

export function buildReleaseBundle({
  rootDir = resolve(fileURLToPath(new URL('..', import.meta.url))),
  outDir = null,
  checkAuthor = false,
  expectedTag = null,
  requireZip = true,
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

  const version = verifyVersionParity({
    rootDir: resolvedRoot,
    expectedTag,
  }) || PACKAGE_VERSION;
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

    if (existsSync(join(resolvedRoot, 'swift'))) {
      mkdirSync(join(bundleDir, 'swift'), { recursive: true });
      for (const swiftFile of ['GeminiMacAppAX.swift', 'Info.plist', 'build.sh']) {
        const srcSwift = join(resolvedRoot, 'swift', swiftFile);
        if (existsSync(srcSwift)) {
          cpSync(srcSwift, join(bundleDir, 'swift', swiftFile));
          if (swiftFile.endsWith('.sh')) {
            chmodSync(join(bundleDir, 'swift', swiftFile), 0o755);
          }
        }
      }
    }

    mkdirSync(join(bundleDir, 'scripts'), { recursive: true });
    for (const scriptFile of ['check-open-source-hygiene.mjs', 'build-release.mjs', 'install.sh']) {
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
    const zipped = createExtensionZipArchive({
      extDir: join(bundleDir, 'extension'),
      extZipPath,
      files: EXTENSION_RELEASE_FILES,
    });
    if (zipped) {
      artifacts.push(extZipPath);
    } else if (requireZip) {
      throw new Error('Failed to create MV3 extension .zip archive (neither zip nor python3 succeeded).');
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

export function parseBuildReleaseCliArgs(argv = []) {
  let expectedTag = null;
  let outDir = null;
  let checkAuthor = true;
  let requireZip = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag' && i + 1 < argv.length) {
      expectedTag = argv[++i];
    } else if (arg.startsWith('--tag=')) {
      expectedTag = arg.slice('--tag='.length);
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = argv[++i];
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--no-check-author') {
      checkAuthor = false;
    } else if (arg === '--check-author') {
      checkAuthor = true;
    } else if (arg === '--no-require-zip') {
      requireZip = false;
    } else if (arg === '--require-zip') {
      requireZip = true;
    } else {
      throw new Error(`Unknown build-release argument: ${arg}`);
    }
  }
  return { expectedTag, outDir, checkAuthor, requireZip };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseBuildReleaseCliArgs(process.argv.slice(2));
  const result = buildReleaseBundle(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
