# Third-Party Notices

`gemini-web-acp` has zero external npm runtime dependencies (built strictly on Node.js 24 built-in modules), and adapts or interoperates with the following permissive open-source projects:

## 1. `Krittof/gemini-web-bridge-cli` (MIT License)

- **Repository**: https://github.com/Krittof/gemini-web-bridge-cli
- **Scope**: Portions of `src/browser.mjs`, `extension/background.js`, and `extension/content.js` adapt isolated Chromium `--user-data-dir` process-group management, Gemini 4 model menu discovery, HTML-to-Markdown / thought extraction, and `DataTransfer` clipboard image attachment patterns from `gemini-web-bridge-cli` (`v1.3.2`).
- **License**: MIT License (permissive).

## 2. `yyjeqhc/webcodex` (Apache License 2.0)

- **Repository**: https://github.com/yyjeqhc/webcodex
- **Scope**: `src/webcodex.mjs` interoperates over `127.0.0.1` HTTP JSON-RPC (`X-WebCodex-MCP-Surface: cli`) with an externally installed `webcodex` (`v0.5.1+`) binary and reads its local XDG state layout (`project.toml`). No `webcodex` source files or binaries are bundled in this repository.
- **License**: Apache License, Version 2.0.

## 3. ACP v1 Host Orchestrators (`pingdotgg/t3code` & `stablyai/orca`)

- **Repositories**:
  - https://github.com/pingdotgg/t3code
  - https://github.com/stablyai/orca
- **Scope**: Clean-room wire-protocol compatibility with the Agent Client Protocol (ACP v1) `initialize`, `session/*`, `mcpServers` stdio descriptors, and `session/request_permission` JSON-RPC schemas.
