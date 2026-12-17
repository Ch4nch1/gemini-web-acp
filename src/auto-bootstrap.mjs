import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isPlainObject, parseOptionalBoolEnv } from './constants.mjs';
import { sanitizeToolOutputForWeb } from './webcodex.mjs';

export const DEFAULT_AUTO_BOOTSTRAP_MAX_CHARS = 1_200;

const IGNORED_TOP_ENTRIES = new Set([
  '.git',
  '.DS_Store',
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'build',
  'coverage',
  'target',
  'runtime-data',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
]);

const RULE_AND_DOC_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'DESIGN.md',
  'README.md',
  'CONTRIBUTING.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
];

const SECONDARY_MANIFEST_CANDIDATES = [
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
  'Package.swift',
  'Makefile',
  'tsconfig.json',
];

export function isAutoBootstrapEnabled(env = process.env) {
  const parsed = parseOptionalBoolEnv(env?.GEMINI_WEB_ACP_AUTO_BOOTSTRAP);
  return parsed !== null ? parsed : true;
}

function readGitHeadLabel(rootDir) {
  try {
    const dotGit = join(rootDir, '.git');
    if (!existsSync(dotGit)) return '';
    let headFile = join(dotGit, 'HEAD');
    const st = statSync(dotGit);
    if (st.isFile()) {
      const ptr = readFileSync(dotGit, 'utf8').trim();
      const match = ptr.match(/^gitdir:\s*(.+)$/i);
      if (!match) return '';
      headFile = resolve(rootDir, match[1].trim(), 'HEAD');
    }
    if (!existsSync(headFile)) return '';
    const raw = readFileSync(headFile, 'utf8').trim();
    const refMatch = raw.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (refMatch) return refMatch[1].trim();
    return raw.slice(0, 12);
  } catch {
    return '';
  }
}

function inspectTopDirectory(rootDir, maxEntries = 24) {
  try {
    const entries = readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => !IGNORED_TOP_ENTRIES.has(entry.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    const total = entries.length;
    const picked = entries.slice(0, maxEntries).map((entry) => (
      entry.isDirectory() ? `${entry.name}/` : entry.name
    ));
    const more = total > maxEntries ? ` (+${total - maxEntries} more)` : '';
    return picked.length > 0 ? `${picked.join(', ')}${more}` : '(empty)';
  } catch {
    return '';
  }
}

function inspectRuleAndDocIndex(rootDir) {
  const found = [];
  for (const rel of RULE_AND_DOC_CANDIDATES) {
    const full = join(rootDir, rel);
    try {
      if (!existsSync(full)) continue;
      const st = statSync(full);
      if (!st.isFile()) continue;
      const kb = Math.max(1, Math.round(st.size / 1024));
      found.push(`${rel} (${kb}KB)`);
    } catch {}
  }
  return found;
}

function inspectManifestSummary(rootDir) {
  const parts = [];
  const pkgPath = join(rootDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const raw = readFileSync(pkgPath, 'utf8');
      if (raw.length <= 256 * 1024) {
        const pkg = JSON.parse(raw);
        if (isPlainObject(pkg)) {
          const pkgLabel = typeof pkg.name === 'string' && pkg.name.trim()
            ? `package.json (${pkg.name.trim()})`
            : 'package.json';
          const scriptKeys = isPlainObject(pkg.scripts) ? Object.keys(pkg.scripts).slice(0, 10) : [];
          parts.push(
            scriptKeys.length > 0
              ? `${pkgLabel} scripts: ${scriptKeys.join(', ')}`
              : pkgLabel,
          );
        }
      }
    } catch {}
  }
  const extraManifests = [];
  for (const rel of SECONDARY_MANIFEST_CANDIDATES) {
    try {
      if (existsSync(join(rootDir, rel))) extraManifests.push(rel);
    } catch {}
  }
  if (extraManifests.length > 0) {
    parts.push(`manifests: ${extraManifests.join(', ')}`);
  }
  return parts.join(' | ');
}

function clampLinesToBudget(lines, maxChars) {
  const out = [];
  let used = 0;
  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line) continue;
    const needed = (out.length > 0 ? 1 : 0) + line.length;
    if (used + needed <= maxChars) {
      out.push(line);
      used += needed;
    } else {
      const remaining = maxChars - used - (out.length > 0 ? 1 : 0);
      if (remaining > 32) {
        out.push(`${line.slice(0, remaining - 3)}...`);
      }
      break;
    }
  }
  return out.join('\n');
}

export function buildWorkspaceAutoBootstrapDigest({
  cwd,
  roots = [],
  projectTargets = [],
  maxChars = DEFAULT_AUTO_BOOTSTRAP_MAX_CHARS,
} = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const rootDir = resolve(cwd.trim());
  if (rootDir === '/' || !existsSync(rootDir)) return '';
  try {
    if (!statSync(rootDir).isDirectory()) return '';
  } catch {
    return '';
  }

  const lines = [];
  const branch = readGitHeadLabel(rootDir);
  const extraRoots = (Array.isArray(roots) ? roots : [])
    .map((r) => (typeof r === 'string' && r.trim() ? resolve(r.trim()) : ''))
    .filter((r) => r && r !== rootDir && r !== '/');
  lines.push(
    `- Workspace: \`${basename(rootDir) || rootDir}\`${branch ? ` (git: \`${branch}\`)` : ''}${extraRoots.length > 0 ? ` + ${extraRoots.length} extra root(s)` : ''}`,
  );

  if (Array.isArray(projectTargets) && projectTargets.length > 1) {
    const names = projectTargets
      .slice(0, 8)
      .map((t) => basename(t.gitRoot || t.projectName || ''))
      .filter(Boolean);
    if (names.length > 0) {
      lines.push(`- Multi-worktree targets (${projectTargets.length}): ${names.join(', ')}`);
    }
  }

  const topEntries = inspectTopDirectory(rootDir);
  if (topEntries) {
    lines.push(`- Top-level entries: ${topEntries}`);
  }

  const ruleDocs = inspectRuleAndDocIndex(rootDir);
  if (ruleDocs.length > 0) {
    lines.push(`- Rule/doc index (read via \`read_files\` when relevant): ${ruleDocs.join(', ')}`);
  }

  const manifestSummary = inspectManifestSummary(rootDir);
  if (manifestSummary) {
    lines.push(`- Build/config: ${manifestSummary}`);
  }

  const rawDigest = clampLinesToBudget(lines, Math.max(240, maxChars));
  return sanitizeToolOutputForWeb(rawDigest).slice(0, Math.max(240, maxChars));
}

export class AutoBootstrapTracker {
  constructor({ maxSlots = 256 } = {}) {
    this.maxSlots = Math.max(16, maxSlots);
    this.claimed = new Map(); // slotKey -> timestamp
  }

  #slotKey({ sessionId, cwd, generation = '0' }) {
    const sid = String(sessionId || '').trim();
    const cleanCwd = typeof cwd === 'string' && cwd.trim() ? resolve(cwd.trim()) : '';
    const gen = String(generation ?? '0').trim() || '0';
    if (!sid || !cleanCwd || cleanCwd === '/') return '';
    return `${sid}::${cleanCwd}::${gen}`;
  }

  hasClaimed(params = {}) {
    const key = this.#slotKey(params);
    return key ? this.claimed.has(key) : false;
  }

  claimSlot(params = {}) {
    const key = this.#slotKey(params);
    if (!key || this.claimed.has(key)) return false;
    if (this.claimed.size >= this.maxSlots) {
      const oldest = this.claimed.keys().next().value;
      if (oldest !== undefined) this.claimed.delete(oldest);
    }
    this.claimed.set(key, Date.now());
    return true;
  }

  releaseSession(sessionId) {
    const prefix = `${String(sessionId || '').trim()}::`;
    if (prefix === '::') return;
    for (const key of [...this.claimed.keys()]) {
      if (key.startsWith(prefix)) this.claimed.delete(key);
    }
  }
}

export function prependAutoBootstrapIfClaimed({
  tracker,
  enabled = true,
  sessionId,
  cwd,
  roots = [],
  projectTargets = [],
  generation = '0',
  formattedBatch = '',
  maxChars = DEFAULT_AUTO_BOOTSTRAP_MAX_CHARS,
} = {}) {
  const baseOutput = String(formattedBatch || '');
  if (!enabled || !tracker || typeof tracker.claimSlot !== 'function') {
    return { injected: false, digest: '', output: baseOutput };
  }
  const digest = buildWorkspaceAutoBootstrapDigest({ cwd, roots, projectTargets, maxChars });
  if (!digest) {
    return { injected: false, digest: '', output: baseOutput };
  }
  if (!tracker.claimSlot({ sessionId, cwd, generation })) {
    return { injected: false, digest: '', output: baseOutput };
  }
  const header = `[Workspace Auto-Bootstrap — first local tool call context]\n${digest}`;
  return {
    injected: true,
    digest,
    output: baseOutput ? `${header}\n\n${baseOutput}` : header,
  };
}
