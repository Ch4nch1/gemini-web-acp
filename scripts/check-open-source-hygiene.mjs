#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_REL_PATH = 'scripts/check-open-source-hygiene.mjs';
const HYGIENE_TEST_REL_PATH = 'test/contracts/open-source-hygiene.test.mjs';

const FORBIDDEN_TRACKED_PATH_RE =
  /(?:^|\/)(?:bridge-config\.json|loopback-id\.txt|\.env(?:\.[^/]+)?|runtime-data\/.+|[^/]+\.(?:sqlite3|sqlite3-wal|sqlite3-shm|pem|key))$/i;

const SECRET_PATTERNS = [
  { id: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github_pat', re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { id: 'gitlab_pat', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { id: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{25,}\b/ },
  { id: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'figma_token', re: /\bfigd_[A-Za-z0-9_-]{16,}\b/ },
  { id: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { id: 'private_key_pem', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
];

const ALLOWED_SYNTHETIC_USERS = new Set(['test', 'example', 'user', 'runner', '...']);
const HOME_USER_PATH_RE = /\/(?:Users|home)\/([A-Za-z0-9._-]+)(?=\/|$)/g;
const REAL_GEMINI_CONV_URL_RE = /https:\/\/gemini\.google\.com\/app\/([a-f0-9]{12,})\b/i;
const MACHINE_LOCAL_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.local\b/i;
const PRIVATE_REPO_REF_RE = new RegExp(`\\b(?:${['gemini', 'mac', 'gui', 'acp'].join('-')}|${['ben', 'da'].join('')})\\b`, 'i');

export function validateGitAuthorIdentity({ name = '', email = '' } = {}) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim();
  const issues = [];
  if (!cleanName) {
    issues.push('Git user.name is empty. Configure "git config --local user.name <name>".');
  }
  if (!cleanEmail || !cleanEmail.includes('@')) {
    issues.push('Git user.email is empty or invalid. Configure "git config --local user.email <email>".');
  } else if (/\.local$/i.test(cleanEmail)) {
    issues.push(`Git user.email "${cleanEmail}" leaks a local machine hostname (.local). Configure a real or noreply email.`);
  }
  return issues;
}

export function scanFileContentForLeaks(relPath, content) {
  const issues = [];
  const lines = String(content || '').split(/\r?\n/);
  const skipSelfMetaRules = relPath === SCRIPT_REL_PATH || relPath === HYGIENE_TEST_REL_PATH;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const loc = `${relPath}:${idx + 1}`;

    for (const { id, re } of SECRET_PATTERNS) {
      if (re.test(line)) {
        issues.push(`${loc}: matched live credential pattern (${id}).`);
      }
    }

    HOME_USER_PATH_RE.lastIndex = 0;
    let m;
    while ((m = HOME_USER_PATH_RE.exec(line)) !== null) {
      const userSeg = m[1];
      if (!ALLOWED_SYNTHETIC_USERS.has(userSeg)) {
        issues.push(`${loc}: hardcoded local developer home path ("/${m[0].split('/')[1]}/${userSeg}"). Use <repo-root> or /Users/test.`);
      }
    }

    if (REAL_GEMINI_CONV_URL_RE.test(line)) {
      issues.push(`${loc}: contains a real hexadecimal Gemini Web conversation URL. Use <conversation-id>.`);
    }

    if (!skipSelfMetaRules) {
      if (MACHINE_LOCAL_EMAIL_RE.test(line)) {
        issues.push(`${loc}: contains a machine-local email address (*.local).`);
      }
      if (PRIVATE_REPO_REF_RE.test(line)) {
        issues.push(`${loc}: references a private workspace or unreleased sibling repository name.`);
      }
    }
  }
  return issues;
}

export function listGitFiles(rootDir, { stagedOnly = false } = {}) {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files'];
  const res = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.status}`);
  }
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function resolveCurrentGitAuthor(rootDir, env = process.env) {
  const readCfg = (key) => {
    const r = spawnSync('git', ['config', '--get', key], { cwd: rootDir, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const readHeadCommit = (fmt) => {
    const r = spawnSync('git', ['log', '-1', `--format=${fmt}`], { cwd: rootDir, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  };
  return {
    name: env.GIT_AUTHOR_NAME || readCfg('user.name') || readHeadCommit('%an'),
    email: env.GIT_AUTHOR_EMAIL || readCfg('user.email') || readHeadCommit('%ae'),
  };
}

export function auditRepositoryHygiene({
  rootDir,
  files = null,
  stagedOnly = false,
  checkAuthor = false,
  author = null,
  requireRootDocs = !stagedOnly,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const issues = [];

  if (checkAuthor) {
    const identity = author || resolveCurrentGitAuthor(resolvedRoot);
    issues.push(...validateGitAuthorIdentity(identity));
  }

  if (requireRootDocs) {
    for (const requiredFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md', '.gitignore', 'AGENTS.md', 'CONTRIBUTING.md', 'DESIGN.md']) {
      if (!existsSync(join(resolvedRoot, requiredFile))) {
        issues.push(`Missing required open-source root file: ${requiredFile}`);
      }
    }
  }

  const manifestPath = join(resolvedRoot, 'extension', 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const webExposed = (manifest.web_accessible_resources || []).flatMap((item) => item.resources || []);
      if (webExposed.includes('bridge-config.json')) {
        issues.push('extension/manifest.json must NEVER expose bridge-config.json in web_accessible_resources.');
      }
      const autoAllowInjected = (manifest.content_scripts || []).some((cs) => (cs.js || []).includes('auto-allow.js'));
      if (autoAllowInjected) {
        issues.push('extension/manifest.json must not auto-inject auto-allow.js.');
      }
      const keepAwakeOrMainWorld = (manifest.content_scripts || []).some(
        (cs) => (cs.js || []).includes('keep-awake.js') || String(cs.world || '').toUpperCase() === 'MAIN',
      );
      if (keepAwakeOrMainWorld) {
        issues.push('extension/manifest.json must never inject keep-awake.js or world:"MAIN" content scripts.');
      }
    } catch (err) {
      issues.push(`extension/manifest.json is invalid JSON: ${err.message}`);
    }
  }

  const targetFiles = Array.isArray(files) ? files : listGitFiles(resolvedRoot, { stagedOnly });
  for (const relPath of targetFiles) {
    if (FORBIDDEN_TRACKED_PATH_RE.test(relPath)) {
      issues.push(`${relPath}: sensitive runtime or credential file must never be tracked by Git.`);
      continue;
    }
    let content = '';
    if (stagedOnly && !Array.isArray(files)) {
      const blob = spawnSync('git', ['show', `:${relPath}`], { cwd: resolvedRoot, encoding: 'utf8' });
      if (blob.status !== 0) continue;
      content = blob.stdout;
    } else {
      const full = join(resolvedRoot, relPath);
      if (!existsSync(full)) continue;
      content = readFileSync(full, 'utf8');
    }
    issues.push(...scanFileContentForLeaks(relPath, content));
  }

  return { ok: issues.length === 0, checkedCount: targetFiles.length, issues };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const result = auditRepositoryHygiene({
    rootDir,
    stagedOnly: args.has('--staged'),
    checkAuthor: args.has('--check-author'),
  });
  if (!result.ok) {
    process.stderr.write('[open-source-hygiene] Blocked due to policy violations:\n');
    for (const issue of result.issues) {
      process.stderr.write(`  - ${issue}\n`);
    }
    process.exit(1);
  }
}
