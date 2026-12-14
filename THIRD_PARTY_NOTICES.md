# Third-Party Notices

`gemini-web-acp` has zero external npm runtime dependencies (built strictly on Node.js 24 built-in modules so a single repository builds an out-of-the-box release), and adapts or interoperates with the following permissive open-source projects:

## 1. Agent Client Protocol Official Specifications & Reference Adapters (`Apache License 2.0`)

- **Repositories**:
  - https://github.com/agentclientprotocol/agent-client-protocol
  - https://github.com/agentclientprotocol/typescript-sdk
  - https://github.com/agentclientprotocol/codex-acp
  - https://github.com/agentclientprotocol/claude-agent-acp
- **Scope**: `src/acp.mjs` and `src/builtin-tools.mjs` implement clean-room zero-dependency wire compatibility with ACP v1 `initialize`, `session/*`, `session/fork` (including live in-memory mode inheritance and conflicting fork-cursor parameter validation), `elicitation/create` (`mode: "form"` capability negotiation and `accept`/`decline`/`cancel` response handling), `sessionUpdate: "plan"` (`priority: "medium"` default), and the ACP Session Compaction RFD (`compaction_update` and `compaction_summary_chunk` with graceful fallback on clients that omit `session.compaction`).
- **License**: Apache License, Version 2.0.

## 2. `anomalyco/opencode` (`MIT License`)

- **Repository**: https://github.com/anomalyco/opencode
- **Scope**: `src/harness.mjs` and `src/store.mjs` adapt the anchored 5-section Markdown session compaction summary structure (`Objective`, `Important Details`, `Work State`, `Next Move`, `Relevant Files`), `<prior-summary>` conflict-resolution merge rules, `2,000`-character turn serialization cap, and atomic SQLite `forkSession` compacted handoff discipline from `opencode` (`packages/core/src/session/compaction.ts`).
- **License**: MIT License.

## 3. `google-gemini/gemini-cli` (`Apache License 2.0`)

- **Repository**: https://github.com/google-gemini/gemini-cli
- **Scope**: `src/harness.mjs` and `src/cli.mjs` adapt whole-turn 30% recent-tail preservation (`COMPRESSION_PRESERVE_THRESHOLD = 0.3`), summarizer failure fallback invariants, and `--acp` / `--experimental-acp` / `--approval-mode` CLI flag compatibility from `gemini-cli`.
- **License**: Apache License, Version 2.0.

## 4. `Krittof/gemini-web-bridge-cli` (`MIT License`)

- **Repository**: https://github.com/Krittof/gemini-web-bridge-cli
- **Scope**: Portions of `src/browser.mjs`, `extension/background.js`, and `extension/content.js` adapt isolated Chromium `--user-data-dir` process-group management, Gemini 4 model menu discovery, HTML-to-Markdown / thought extraction, and `DataTransfer` clipboard image attachment patterns from `gemini-web-bridge-cli` (`v1.3.2`).
- **License**: MIT License.

## 5. `yyjeqhc/webcodex` (`Apache License 2.0`)

- **Repository**: https://github.com/yyjeqhc/webcodex
- **Scope**: `src/webcodex.mjs` interoperates over `127.0.0.1` HTTP JSON-RPC (`X-WebCodex-MCP-Surface: cli`) with an externally installed `webcodex` (`v0.5.1+`) binary when present, and `src/builtin-tools.mjs` provides a clean-room zero-dependency Node 24 local workspace fallback (`read_files`, `search_project_texts`, `edit_project_files`, `run_shell`) when `webcodex` is not installed. No `webcodex` source files or binaries are bundled in this repository.
- **License**: Apache License, Version 2.0.

## 6. ACP v1 Host Orchestrators (`pingdotgg/t3code` & `stablyai/orca`)

- **Repositories**:
  - https://github.com/pingdotgg/t3code (MIT License)
  - https://github.com/stablyai/orca
- **Scope**: Clean-room wire-protocol interoperability with ACP v1 host session lifecycles, `mcpServers` stdio descriptors, permission cards, form elicitations, session compaction timeline items, and thread forking.
