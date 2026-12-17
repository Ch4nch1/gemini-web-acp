# Changelog / 版本发布说明

## Unreleased

- **Non-Interactive `run_shell` Environment Defaults (`src/builtin-tools.mjs`)**: bounded shell commands now inherit `PAGER=cat`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `SYSTEMD_COLOR=0`, and `TERM=dumb` defaults (unless already set in the daemon environment) so unattended ReAct steps never hang on interactive pagers or Git credential prompts.
- **Turn Phase Watchdog — "Reply Finished, Turn Still Working" Visibility (`src/daemon.mjs`, `src/acp.mjs`, `src/constants.mjs`)**: when reply streaming goes silent mid-turn (tool batch, tab switch, rollover bookkeeping) for `GEMINI_WEB_ACP_TURN_PHASE_IDLE_MS` (default `15000`, `0` disables), the daemon emits a `turn_phase: awaiting_tools` task event with `idleMs`/`silentSinceTs`, restored to `turn_phase: streaming` on the next reply delta; the ACP layer surfaces it as an `agent_thought_chunk` status note so hosts no longer mistake a busy turn for a hang.
- **Local Zero-Quota Usage Ledger (`src/store.mjs`, `src/daemon.mjs`, `src/host-mcp.mjs`, `src/cli.mjs`)**: derives per-window usage (`last_5h` / `today` / `last_7d` / `last_30d` / `all`) purely from persisted completed/failed tasks — turn counts, prompt/reply characters, ReAct steps, and per-model split — with no schema changes and no token estimation; exposed via `GET /internal/usage`, the new read-only `gemini_get_usage_ledger` host-MCP tool (read-only surface now 5 tools, full surface 9), and `gemini-web-acp usage` CLI.

## v0.3.0 (2026-12-16)

### 中文发布说明（Release Notes — zh-CN）

`gemini-web-acp v0.3.0` 是一次面向 **长期稳定运行、零页面原型污染合规加固、重度多步工具任务防截断与三态清晰托管** 的里程碑版本。保持 **100% 零外部 npm 依赖（纯 Node.js >= 24 + MV3 扩展）** 与 **MIT / Apache-2.0 净室实现**。

#### 1. 零 `MAIN` World 页面篡改与 macOS 后台全遮挡防冻结
- **彻底移除 `extension/keep-awake.js` 及一切 `world: "MAIN"` 注入**：不再改写页面 `Document.prototype.hidden` / `visibilityState` / `hasFocus`（保持 100% 原生 `[native code]`），开源卫生门禁与 Release CI 归档扫描永久拦截 `keep-awake.js` 与 `MAIN` world 脚本。
- **浏览器引擎层与系统层干净替代**：
  - 启动参数启用 `--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling`（补齐 macOS 专属 `MacWebContentsOcclusion`，解决全屏终端/IDE 完全遮挡受管 Chrome 窗口时的渲染帧挂起；`browser.launch()` 自动检测旧进程缺失参数并平滑重启）。
  - macOS 后台拉起改用 `open -g -n -a`（移除触发 `[NSApp hide:]` 导致 `Visibility::HIDDEN` 的 `-j` 参数）与 `unhideManagedBrowserWithoutFocusOnMac`，全程不抢前台焦点。
  - MV3 扩展通过 `ISOLATED` world `GWA_TICK_TURN` IPC 心跳（每 `2200ms`）推进后台/最小化页签状态检查，并修复未聚焦窗口下 Quill `<p>` `Block` blot（`node.__blot`）原地更新与双微任务 `MutationObserver` 同步。

#### 2. 五项安全合规护栏与可回退开关
- **`host-mcp` 默认只读观测面**：`gemini-web-acp host-mcp` 默认仅暴露 4 个只读状态工具（`gemini_health`、`gemini_list_models`、`gemini_get_weekly_quota`、`gemini_get_result`），切断无审批通道的跨 Agent 自动派单；未挂载 ACP 审批通道的任务对写工具一律 Fail-Closed（回退开关：`GEMINI_WEB_ACP_HOST_MCP_MODE=full` 或 `--full`）。
- **MCP `2025-06-18` `openWorldHint: true` 强制人工审批**：即使在 `--yolo` 下，跨线程/外部编排工具（如 `delegate_task`、`schedule_task`、`create_threads`）仍强制触发宿主 `session/request_permission`（回退开关：`GEMINI_WEB_ACP_OPEN_WORLD_HITL=0`）。
- **细粒度 `allow-always` 与软链安全 `auto-edit` 根目录隔离**：`Allow for session` 仅按无元字符安全子命令（如 `cmd:git:status`、`cmd:npm:run:lint`、`cmd:node:--test`）及 `realpathSync.native` 根目录内纯 `edit` 缓存，拒绝管道/解释器/破坏性命令与 `delete`/`move`（回退开关：`GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0`）。
- **Google 原生确认卡（`remy-confirmation-card-v2`）默认人工聚焦确认**：收到原生安全卡片时不再发送合成点击，而是自动唤出对应受管页签交由用户真实点击并在卡片消失后自动续跑（回退开关：`GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1`）。
- **事件驱动 `ERR_QUOTA_LIMIT` 零开销熔断器**：正常请求 0ms 额外开销；捕获真实网页限额横幅时开启 `60s`（或 `resetAt`）快速 `429` 止损，到期或 `TURN_DONE` 自动恢复（回退开关：`GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS=0`）。

#### 3. 长任务五段式无损换页、流式重排防丢尾与底部锚定短 `nonce`
- **流式 DOM 重排尾部锚点恢复**：升级 `computeMonotonicStreamDelta`（奇偶感知的去格式滑窗锚点）并在 `TURN_DONE` 时以权威终态全文回写本步回复，彻底修复 Gemini Web 流式渲染中途异步包装 Google Search 链接（含 `.md:行号` 与工程文档还原）或重排 `**加粗**` 导致的末尾段落丢失。
- **五段式压缩换页与同页续轮宿主包装去重（零静默截断）**：自动剥离宿主注入的静态大体量 XML 包装（如 T3 Code 约 8.1KB 的 `<t3_code_instructions>` 与 `<workspace_folders>`），同页第 2 轮起自动折叠重复宿主包装（降低约 90% 粘贴体积）；换页接力统一采用 OpenCode 风格五段式锚定状态（`Objective` 头尾完整保留 + 全文扫描提取 `Important Details` 约束/标题/问题 + `Work State` + `Next Move` + `Relevant Files`），既不静默截断也不把数万字原文硬塞进新页签。
- **8 位底部锚定 `nonce`、CommonMark 行首围栏与中途纠错自救恢复**：将 `gwa_mcp_call` `nonce` 精简为 8 位并在提示词最底部重复锚定；升级为 CommonMark §4.5 行首锚定围栏扫描、非围栏平衡 JSON 提取与从左到右因果折叠（后序匹配当前 `nonce` 的合法块自动覆盖前序废弃草稿并剥离残片，后序坏块仍严格 Fail-Closed，独立坏块触发自动重试）；触达 `GEMINI_WEB_ACP_MAX_REACT_STEPS`（默认 `16` 步，默认单页 `10` 步 / `90K` 字符换页）时自动撤除工具协议执行最终汇总步，并修复 `/models` 探测覆盖显式配置模型的问题。

#### 4. Release 守护进程三态清晰托管、`launchd` 协同与双轨快速上手
- `/internal/health`、`gemini-web-acp status` 与 ACP `/health` 新增 `hostingMode` 自描述字段（`acp-autospawn` | `cli-foreground` | `cli-detached` | `launchd` | `systemd`）。
- **开箱即用零配置**：未配置 `launchd` 的 Release 用户在 T3 Code 首次连接时由 `acp` 自动按需拉起单实例后台守护进程（`acp-autospawn`）；推荐搭配 `webcodex` 使用 8 工具异步引擎，未安装时自动回退内置 Node 24 工作区工具集。
- **`launchd` 零抢端口协同**：在已加载 macOS LaunchAgent 时执行 `gemini-web-acp restart-daemon`，会自动先优雅排空旧端口进程再委托 `launchctl kickstart -k` 重启，杜绝手工重启与 `launchd` 双轨抢占端口。
- **普通用户双轨安装、T3 Code 首选配置与平台支持矩阵**：`README.md` 顶部新增「Release 快速上手（普通用户双轨安装）」（AI 一键代装 + 一键脚本安装 + T3 Code 配置片段 + 推荐搭配 WebCodex）与平台支持矩阵，并在 `src/browser.mjs` 补齐 Linux `PATH` 浏览器自动探测。

#### 5. 可配置分级 JSON 恢复引擎与零摩擦开箱引导
- **三段式工具调用 JSON 修复与诊断提示（`src/json-recovery.mjs`）**：默认 `GEMINI_WEB_ACP_JSON_POLICY=safe-tail` 仅自动修复不改写语义的 Tier A 安全尾部（尾随逗号、外层缺 `}`、BOM/控制空白）；支持 `strict`（零自动修复全部报错提示）与 `readonly-relaxed`（纯只读调用开放 Tier B 注释/Python 字面量修复，含写工具自动降级回报错提示），以及 `GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES` 细粒度白名单和 `GEMINI_WEB_ACP_JSON_MAX_HINTS`（默认 `2`）；失败时以零依赖递归下降诊断器向 AI 回传精确 `line:col`、JSONPath 与 `^` 代码框自修（兼容旧开关 `GEMINI_WEB_ACP_NARROW_JSON_REPAIR=0`）。
- **一键安装与开箱引导（`scripts/install.sh`、`init` / `doctor` / `install-browser`）**：提供通用 POSIX 安装脚本（SHA-256 校验、自动落到 `~/.local/share/gemini-web-acp` 避开 macOS TCC 目录）、Node 24 版本预检与防 GUI `nvm PATH` 丢失的锁定启动器、基于 Google 官方 JSON API 的 `install-browser`（自动下载独立 Chrome for Testing 并清 macOS quarantine，免手动加载扩展）、`doctor` 全链路自检与 `init` 交互式引导，并美化离线 `status` / `models` / `quota` 提示。
- **稳定性边界修复**：修复懒加载历史响应误触发提交验收与旧回复绑定、串行化取消后的 `syncSession()` 防止与 `CANCEL_TURN` 竞态，以及五段式摘要 `Relevant Files` 路径去重。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.3.0.tar.gz`：开箱即用单仓全量运行包（含 Node 24 核心、内置回退工作区工具、MV3 扩展源码、许可证与校验脚本）
- `gemini-web-acp-extension-v0.3.0.zip`：独立 Chrome MV3 扩展包（`ISOLATED` world）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.3.0`)

`gemini-web-acp v0.3.0` hardens **zero-MAIN-world browser isolation, long-horizon multi-step ReAct reliability, anti-truncation streaming reconciliation, and self-describing daemon supervision**, while remaining **100% zero-npm-dependency (pure Node.js >= 24 + MV3 extension)** under clean-room MIT / Apache-2.0 foundations.

#### 1. Zero `MAIN`-World Prototype Tampering & macOS Occlusion Resilience
- **Removed `extension/keep-awake.js` and all `world: "MAIN"` script injections**: `Document.prototype.hidden`, `visibilityState`, and `hasFocus` remain 100% native `[native code]`. Enforced permanently by `check-open-source-hygiene.mjs` and Release CI archive checks.
- **Clean Engine-Level & Unfocused Composer Replacements**:
  - Added macOS-specific `MacWebContentsOcclusion` and `WebContentsOcclusion` alongside `CalculateNativeWinOcclusion,IntensiveWakeUpThrottling` in `--disable-features`, preventing frame freezes when the managed Chrome window is 100% covered by maximized IDE/terminal windows (with automatic stale-flag detection & background restart via `open -g -n` without `-j` `[NSApp hide:]` or focus stealing).
  - Added `ISOLATED`-world `GWA_TICK_TURN` IPC heartbeats (`2200ms`) and in-place Quill `<p>` `Block` blot (`node.__blot`) updates with double-microtask `MutationObserver` flushing for unfocused background windows.

#### 2. Five Configurable Security & Compliance Guardrails (with Rollback Switches)
- **Read-Only `host-mcp` Default & Fail-Closed Unattended Write Gate**: `host-mcp` now exposes only 4 read-only observability tools by default (`gemini_health`, `gemini_list_models`, `gemini_get_weekly_quota`, `gemini_get_result`), blocking unattended task submission (`GEMINI_WEB_ACP_HOST_MCP_MODE=full` or `--full` to roll back).
- **MCP `2025-06-18` `openWorldHint: true` HITL Gate**: Non-read-only external orchestration tools (e.g., `delegate_task`, `schedule_task`, `create_threads`) require interactive `session/request_permission` even under `--yolo` (`GEMINI_WEB_ACP_OPEN_WORLD_HITL=0` to roll back).
- **Subcommand-Scoped `allow-always` & Symlink-Safe `auto-edit` Root Containment**: Session grants scope `run_shell` to safe metacharacter-free subcommands (`cmd:git:status`, `cmd:npm:run:lint`, `cmd:node:--test`) and `realpathSync.native`-verified in-root edits (`GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0` to roll back).
- **Manual Focus Handoff for Google Native Confirmation Cards**: `remy-confirmation-card-v2` cards now focus the managed tab for genuine user clicks instead of synthetic auto-clicks (`GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1` to roll back).
- **Zero-Overhead Event-Driven Quota Circuit Breaker**: Trips a fast `429` cooldown (`60s` default or parsed `resetAt`) on real `ERR_QUOTA_LIMIT` page banners and auto-heals on expiry or `TURN_DONE` (`GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS=0` to disable).

#### 3. 5-Section Rollover Compaction, Mid-Stream Reflow Recovery & Bottom-Anchored Short Nonces
- **Tail-Anchor Streaming Delta Recovery & Authoritative `TURN_DONE` Reconciliation**: Upgraded `computeMonotonicStreamDelta` with parity-aware formatting-stripped tail anchors and authoritative `cleanStepText` reconciliation so mid-stream Angular DOM reflows (`**bold**`, inline `` `code` ``, or Google Search link wrappers on `.md:line` references) never drop trailing paragraphs.
- **Unified 5-Section Prompt/Rollover Compaction & Follow-Up Host Wrapper Deduplication**: Automatically unwraps ~8KB static host XML wrappers (`<t3_code_instructions>`, `<pull_request_linking>`, `<workspace_folders>`), deduplicates them on Turn 2+ within the same tab, and distills oversized prompts into the anchored 5-section state (`Objective` head+tail + full-scan `Important Details` constraints/questions + `Work State` + `Next Move` + `Relevant Files`) without silent `.slice()` truncation or multi-ten-thousand-char Quill paste lag.
- **8-Char Bottom-Anchored Nonces, CommonMark Line-Anchored Fences & Causal Self-Correction Recovery**: Shortened tool-call nonces to 8 hex chars anchored right at the bottom of prompts, upgraded envelope parsing and `hasUnclosedFence` to CommonMark §4.5 line-anchored fences plus balanced unfenced JSON scanning and causal left-to-right folding (recovering valid trailing active-nonce self-corrections while failing closed on trailing broken drafts and auto-retrying truncated `{"gwa_mcp_call":...` blocks), added a zero-tool final synthesis step at `GEMINI_WEB_ACP_MAX_REACT_STEPS` (default `16`, rollover at `10` steps / `90K` chars), and prevented `/models` from clobbering explicitly configured session models.

#### 4. Explicit 3-Mode Release Daemon Hosting, `launchd` Cooperation & Dual-Track Quickstart
- Added `hostingMode` (`acp-autospawn` | `cli-foreground` | `cli-detached` | `launchd` | `systemd`) to `/internal/health`, `gemini-web-acp status`, and ACP `/health`.
- Out-of-the-box release installations work with **zero supervisor setup** via `acp-autospawn` on first T3 Code connection (WebCodex is recommended for its 8-tool async job engine, with automatic fallback to built-in zero-dependency Node 24 workspace tools), while `restart-daemon` automatically detects loaded macOS `launchd` LaunchAgents and delegates to `launchctl kickstart -k` instead of hijacking port `18769` with an unmanaged process.
- Added a dual-track **Release Quickstart** (AI-assisted prompt + POSIX one-line installer + T3 Code configuration snippet + recommended WebCodex pairing), a platform support matrix in `README.md`, and Linux `PATH` browser auto-detection in `src/browser.mjs`.

#### 5. Configurable Tiered JSON Recovery & Zero-Friction Onboarding
- **3-Stage Tiered JSON Recovery & Diagnostic Hint-Back (`src/json-recovery.mjs`)**: Defaults to `GEMINI_WEB_ACP_JSON_POLICY=safe-tail` (auto-repairs semantics-preserving Tier A tail/wrapper issues only), with `strict`, `readonly-relaxed` (auto-downgrades mutating calls to hint-back), per-category allowlist (`GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES`), and bounded hint retries (`GEMINI_WEB_ACP_JSON_MAX_HINTS`, default `2`) backed by a zero-dependency recursive-descent diagnostic parser emitting exact `line:col`, JSONPath, and caret `codeFrame` prompts (retaining `GEMINI_WEB_ACP_NARROW_JSON_REPAIR=0` rollback compatibility).
- **Standard POSIX Installer & Interactive Onboarding (`scripts/install.sh`, `init`, `doctor`, `install-browser`)**: Added SHA-256-verified installer targeting `~/.local/share/gemini-web-acp` (outside macOS TCC folders), Node >= 24 preflight, Node-24-pinned launcher wrapper preventing GUI `nvm PATH` failures, official Chrome for Testing API auto-installer (`install-browser`, clearing macOS quarantine for zero-manual-load extensions), `doctor` diagnostics, interactive `init`, and human-readable offline daemon messages.
- **Runtime Edge-Case Fixes**: Hardened lazy response container hydration guards in `extension/content.js`, serialized `syncSession()` behind in-flight `CANCEL_TURN` in `src/daemon.mjs`, and deduplicated annotated `Relevant Files` entries in `src/harness.mjs`.
