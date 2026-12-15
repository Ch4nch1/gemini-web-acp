# Contributing to gemini-web-acp

Thank you for contributing to `gemini-web-acp`! To keep this repository secure, zero-dependency, and safe for parallel human + AI agent development, please follow the setup and guardrails below.

For the complete engineering rulebook (automatically loaded by AI coding assistants as well), read [`AGENTS.md`](AGENTS.md).

## 1. Local Setup & Pre-Commit Gate

Requires **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` and `node:test` with zero npm dependencies).

Before making your first commit, enable the repository's automated pre-commit hygiene hook and verify your Git author identity:

```bash
git config --local core.hooksPath .githooks
git config user.name
git config user.email
```

Ensure `user.email` is a real or GitHub `noreply` address (never a machine-hostname address ending in `.local`).

## 2. Files & Content That Must NEVER Be Committed

Our pre-commit hook (`scripts/check-open-source-hygiene.mjs`) and contract suite (`test/contracts/open-source-hygiene.test.mjs`) automatically block commits containing any of the following:

- **Runtime secrets & local state**: `extension/bridge-config.json`, `loopback-id.txt`, `runtime-data/`, `*.sqlite3*`, `.env*`, `*.log`, `*.pem`, `*.key`.
- **Unsafe extension manifest or `MAIN`-world exposure**: Never expose `bridge-config.json` in `extension/manifest.json` `web_accessible_resources`, never auto-inject `auto-allow.js` in `content_scripts`, and never introduce `keep-awake.js` or any `world: "MAIN"` page-prototype override.
- **Developer PII & local paths**: Never hardcode real OS home directories (use `<repo-root>`, `/Users/example/...`, or `/Users/test/...`), real hexadecimal `https://gemini.google.com/app/<conversation-id>` session URLs, or private workspace/project names.
- **Literal secret-shaped test strings**: When writing secret-redaction tests, construct synthetic tokens dynamically (e.g. `['ghp_', 'syntheticTokenValue'].join('')`) rather than embedding literal secret prefixes.

## 3. Parallel Worktrees & Lossless Merging

- Always check `git status -sb` before editing. If another developer or coding agent has active work in the checkout, create a separate `git worktree` instead of stashing, resetting, or overwriting their files.
- Merge parallel branches losslessly with `git merge`, preserving both sides' logic and unit tests. Do not `--amend` or rebase published/shared history.

## 4. Verification Before Submitting a PR

Every change must pass syntax checks, open-source hygiene checks, and the zero-dependency test suite without introducing `t.skip` fake-green assertions for business logic:

```bash
node scripts/check-open-source-hygiene.mjs --check-author
npm test
npm run test:journeys
npm run build:release
```
