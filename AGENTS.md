# AGENTS.md — Repository Guardrails & Engineering Rules

This file defines mandatory rules for both human contributors and AI coding agents (Claude Code, Codex, Gemini, Cursor, T3 Code, Orca) working on `gemini-web-acp`.

Every commit in this repository is checked by `.githooks/pre-commit` (`scripts/check-open-source-hygiene.mjs` and `test/contracts/open-source-hygiene.test.mjs`). Enable the hook in every clone or worktree:

```bash
git config --local core.hooksPath .githooks
```

## 1. What Must NEVER Enter the Repository (严禁入仓红线清单)

1. **Runtime Credentials, Tokens, Cookies & Local State**:
   - Never stage or track `runtime-data/`, `extension/bridge-config.json`, `loopback-id.txt`, `*.sqlite3`, `*.sqlite3-wal`, `*.sqlite3-shm`, `.env*`, `*.log`, `*.pem`, `*.key`, or Chromium profile directories.
   - `extension/bridge-config.json` and `loopback-id.txt` contain live loopback bearer tokens and are generated locally at runtime with `0600` permissions (`0700` on state directories).
2. **Dangerous Browser Extension Manifest & `MAIN`-World Settings**:
   - Never add `bridge-config.json` to `web_accessible_resources` in `extension/manifest.json` (doing so allows arbitrary web pages to fetch the loopback bearer token).
   - Never reintroduce `extension/keep-awake.js` or any `world: "MAIN"` content script / `chrome.scripting.executeScript({ world: 'MAIN' })` injection that tampers with `Document.prototype.hidden`, `visibilityState`, or `hasFocus`; background occlusion resilience must stay in Chromium launch flags (`MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling`) and `ISOLATED`-world `GWA_TICK_TURN` IPC.
   - Never register `auto-allow.js` in `manifest.json` `content_scripts`; Gemini Web native confirmation cards (`remy-confirmation-card-v2`) must default to manual browser focus handoff (`FOCUS_TAB` + `focusManagedWindow`) for genuine user clicks, and may only route through `session/request_permission` with card `fingerprint` verification when `GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1` is explicitly enabled.
   - Never weaken `isAllowedLoopbackOrigin` in `src/constants.mjs`, `src/daemon.mjs`, or `src/ws-hub.mjs` (browser requests carrying a non-`chrome-extension://` `Origin` header must be rejected with `403`).
3. **Personal Identifiable Information (PII) & Machine-Specific Leaks**:
   - **No real developer home paths**: Never commit paths containing a real OS username (only synthetic placeholders `/Users/example/...`, `/Users/test/...`, `/home/runner/...`, or `<repo-root>` are permitted).
   - **No real Gemini Web conversation URLs**: Never commit real hexadecimal session URLs; always use `https://gemini.google.com/app/<conversation-id>` or short non-hex synthetic IDs like `conv_demo_01` in tests and docs.
   - **No private workspace or unreleased project names**: Use neutral fixture names (`demo-app`, `sample-lib`, `example-repo`) in tests, comments, and handoff docs.
   - **No machine-hostname Git author emails**: Never commit with an auto-generated hostname email ending in `.local`. Verify `git config user.name` and `git config user.email` before committing.
4. **Literal Secret-Shaped Strings in Unit Tests**:
   - When testing secret redaction (`sanitizeToolOutputForWeb`, `mcp-stdio.test.mjs`, `open-source-hygiene.test.mjs`), never write literal token strings matching `sk-*`, `ghp_*`, `github_pat_*`, `glpat-*`, `AIza*`, `AKIA*`, `figd_*`, or `xox*-*`. Construct synthetic test tokens dynamically (for example `['sk-', 'synthetic-test-value'].join('')`) so secret scanners never flag the repository.
5. **Scratch Notes & Private Task Evidence**:
   - Keep temporary task checklists, session handoff scratchpads, and local regression receipts outside the repository (e.g. under `~/.local/state/` or ignored scratch directories). Only durable architecture/protocol contracts belong in `docs/`.

## 2. Lossless Parallel Worktree Collaboration (并行开发与无损合入红线)

Multiple human developers or AI agent threads frequently work on this repository in parallel. Follow these rules strictly:

1. **Inspect Before Touching**: Run `git status -sb` and `git log -n 3 --oneline` before editing. If uncommitted changes from another session exist in the main working tree, **never** overwrite, revert, or stash them (`git checkout --`, `git restore`, `git reset --hard`, and `git stash drop` on someone else's work are strictly forbidden).
2. **Isolate in a Dedicated Worktree**: Create a sibling worktree (`git worktree add ../gemini-web-acp-wt-<topic> -b feat/<topic>`) for your task when parallel edits are active.
3. **100% Lossless Git Merge**:
   - Synchronize parallel branches using standard `git merge` (never force-overwrite one side with `--ours`/`--theirs` across overlapping logic).
   - Read `git show <parallel-sha>` in full before resolving conflicts so every distinct safeguard, edge-case check, and unit test from both sides is preserved.
4. **Immutable Published & Historical Commits**:
   - Never rewrite historical commits or alter historical commit timestamps (`git rebase`, `git commit --amend`, and `git filter-branch` on existing commits are forbidden unless explicitly ordered for an emergency credential purge). Create clean, single-purpose forward commits after tests pass.

## 3. Architecture, Zero-Dependency & Anti-Fake-Green Gates (极薄管道与反假绿门禁)

1. **Zero External Dependencies**: Target Node.js `>=24.0.0` built-ins exclusively (`node:sqlite`, `node:test`, `node:http`, `node:crypto`, global `WebSocket`). Never add `dependencies` or `devDependencies` to `package.json`.
2. **Thin Protocol Transporter (No Wheel-Reinvention)**:
   - `gemini-web-acp` is strictly a thin protocol bridge between Gemini Web (`extension/`), loopback `127.0.0.1` WebCodex MCP (`src/webcodex.mjs`), and ACP v1 host orchestrators (`T3 Code`, `Orca`, `Zed`).
   - Do not reinvent host subagent schedulers, file checkpoint engines, or custom image blob stores when ACP v1 (`mcpServers`, `promptCapabilities.image`, nested `session/request_permission`) already delegates those capabilities to the host.
3. **Anti-Fake-Green & Counterexample Regression Discipline**:
   - Never mask domain logic in unit tests with `t.skip(...)`. Extract pure predicates (such as `matchesManagedBrowserProcessInfo`, `parseAcpPermissionDecision`, `unwrapGoogleWrappedUrl`) so edge cases and counterexamples run deterministically in every sandbox.
   - For every bug or live counterexample: write the reproduction test **first**, verify that it fails on the unfixed code, implement the minimal fix, and verify the full suite passes:
     ```bash
     node scripts/check-open-source-hygiene.mjs --check-author
     npm test
     ```
