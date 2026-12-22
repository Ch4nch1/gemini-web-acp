# Changelog / 版本发布说明

## v0.5.5 (2026-12-22)

### 中文发布说明（Release Notes — zh-CN）

本版本专项改进本地 MCP 工具面在「无活跃 ACP 回合」与「多 worktree 父目录」两类场景下的可用性，同时保持原有 fail-closed 安全边界。

- **无活跃 ACP 回合时不再误报 plan mode**：无活跃回合的改写类调用此前会被误报为 `[Plan Mode Read-Only Gate]`，现在改为明确的 `[No Active ACP Turn]` 提示，plan gate 文案只在真实 plan 模式回合下出现。
- **待命授权与显式逃生舱**：回合内选择 “Allow for session” 时把精确命令指纹落盘（0600、7 天 TTL、绑定会话 workspace 根），无回合调用精确命中即放行并标注 `[Standby Grant]`；另提供 `GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS=yolo`（仅 Funnel 关闭时生效）用于纯本机场景。Funnel 开启时精确指纹仍可放行，yolo 一律受拦。
- **受信任本地 loopback `mcp-bridge` 豁免**：直连回环、携带本地 gatewaySecret 与 `X-Gwa-Local-Bridge: 1`、无转发头的 stdio 桥请求（如 Gemini.app 本地 MCP 配置）经本地宿主的确认 UI 负责审批，不再被 ACP 回合门禁拦截；带转发头或非回环 Host 的伪造请求仍被拒绝。
- **多 worktree 显式 `project` 与确定性路径推断**：内置 4 个工具 schema 新增可选 `project` 字段；未显式传 `project` 时从 `cwd`/`path`/`items[].path`/`operations[].path` 按固定顺序提取路径，仅当全部唯一落入同一 worktree 时自动选中；命中多个或匹配不到继续返回 `ambiguous_project` 并列出可用 worktree；并发回合歧义报错附带当前活跃工作区列表。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.5.tar.gz`：单仓运行包
- `gemini-web-acp-extension-v0.5.5.zip`：MV3 扩展包
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.5`)

A focused release improving the local MCP tool surface for two situations — no active ACP turn and multi-worktree parent directories — while keeping the existing fail-closed security boundary.

- **No active ACP turn is reported as its own gate**: turnless mutating calls previously surfaced a misleading `[Plan Mode Read-Only Gate]` error; they now return an explicit `[No Active ACP Turn]` message, and the plan-gate wording appears only during a real plan-mode turn.
- **Standby grants and an explicit killswitch**: choosing "Allow for session" inside a turn persists the exact command fingerprint (0600, 7-day TTL, bound to session workspace roots); turnless calls matching it are admitted and marked `[Standby Grant]`. `GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS=yolo` (honored only while the funnel is off) covers purely local setups. Exact fingerprints stay admitted with the funnel active; yolo stays funnel-gated.
- **Trusted local loopback `mcp-bridge` exemption**: stdio bridge requests over loopback with the local gatewaySecret, `X-Gwa-Local-Bridge: 1`, and no proxy headers (for example Gemini.app's local MCP entry) are owned by the local host's own confirmation UI and bypass the ACP-turn gate. Proxied or non-loopback-Host spoofed requests remain rejected.
- **Explicit `project` selector and deterministic worktree inference**: the four builtin tool schemas now declare an optional `project` field. Without an explicit `project`, the gateway extracts paths from `cwd`, `path`, `items[].path`, and `operations[].path` in a fixed order and auto-selects a worktree only when every path falls inside the same one; multiple matches or no match still return `ambiguous_project` with the available worktrees listed. Ambiguous concurrent-session errors now include the active workspace list.

#### Release Assets
- `gemini-web-acp-v0.5.5.tar.gz`: standalone runtime bundle
- `gemini-web-acp-extension-v0.5.5.zip`: MV3 extension bundle
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.5.4 (2026-12-19)

### 中文发布说明（Release Notes — zh-CN）

本版本专项处理 Gemini Web 线上模型菜单换代：氢（Hydrogen）已被氦（Helium，中文标签「日常帮助 — 氦」）取代，旧版在选不到模型时会静默跑在标签页当前模型上。

- **氢→氦自动回落与一次性提示**：每回合发送前对照线上菜单探测（5 分钟缓存、6 秒超时上限），请求 `Hydrogen` 而线上不可用时自动改发线上氦条目，并向用户流式输出一条提示（同一会话同一对回落只提示一次）；探测失败则保持静态模型表行为，反向 `Helium`→`Hydrogen` 也做对称兜底以防灰度回滚。
- **动态模型目录合并**：新增 `src/model-catalog.mjs` 纯函数模块，写死模型表作为性能排序骨架与线上已解锁菜单合并——匹配到锚点的条目保留宿主侧 value（既有选择不失效）但采用线上新标签，线上独有模型按菜单位置插值（两锚点之间插中间、顶锚之上排最前、底锚之下排最后、零锚点时全按线上序），消失锚点剔除（会话当前模型别名感知保留并标注不可用）；`/models` 斜杠命令与 session/new（经 `probeModelsOnNewSession` 能力开关，副作用零的宿主不受影响）均接入合并逻辑。
- **扩展端不再静默失败**：模型家族识别加入 `helium`/`氢`/`氦` 等双语别名，两个关键字都能选中同一线上条目；选不到模型时通过 `TURN_WARNING` 事件透出为任务流提示而非无声吞掉；会话压缩的硬编码 `Hydrogen` 改为动态解析。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.4.tar.gz`：单仓运行包
- `gemini-web-acp-extension-v0.5.4.zip`：MV3 扩展包（含氦/氢别名与模型切换警告透传）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.4`)

A focused release handling the live Gemini Web model menu generation change: Hydrogen has been replaced by Helium (localized label "日常帮助 — 氦"); previous builds silently ran on whatever model the tab already had when the requested model was missing.

- **Hydrogen -> Helium automatic fallback with a one-shot notice**: each turn now resolves the requested model against a cached live-menu probe (5 min TTL, 6 s bounded timeout); when Hydrogen is unavailable the live Helium entry is sent instead and a notice streams to the user (at most once per session per fallback pair). Probe failures keep the static model table behavior, and the reverse Helium -> Hydrogen fallback guards against gray-rollout rollbacks.
- **Merged dynamic model catalog**: new `src/model-catalog.mjs` pure-function module merges the static performance-order skeleton with the live unlocked menu — matched anchors keep host-facing values (existing selections keep working) but adopt live labels, live-only models interpolate by menu position (between anchors, above the top anchor, below the bottom anchor, live order alone with zero anchors), and vanished anchors are dropped unless they are the session's current model (alias-aware, marked unavailable). The `/models` slash command and session/new (gated by the `probeModelsOnNewSession` backend capability so side-effect-free hosts stay untouched) both use the merged catalog.
- **The extension no longer fails silently**: model family matching now understands helium plus localized aliases (氦/氢/碳/氖/闪电/专业) so both keywords select the same live entry; an unresolvable model emits `TURN_WARNING` surfaced as a task thought delta; session compaction resolves Helium dynamically instead of hardcoding Hydrogen.

#### Release Assets
- `gemini-web-acp-v0.5.4.tar.gz`: standalone runtime bundle
- `gemini-web-acp-extension-v0.5.4.zip`: MV3 extension bundle (with helium/hydrogen aliases and model-switch warning relay)
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.5.3 (2026-12-18)

### 中文发布说明（Release Notes — zh-CN）

本版本专项修复 `/sync` 从 Gemini Web 增量回读手动对话时的重复计数、空回复错位以及思考中过早同步问题。

- **修复嵌套 `user-query` 节点导致单轮手动提问被重复计为 4 轮**：`extension/content.js` 新增 `dedupeOutermostNodes()` 仅保留最外层 `user-query` 与 `model-response` 容器，彻底消除嵌套 `.user-query-container` / `[data-test-id="user-query"]` 带来的重复抓取与索引错位，并改用 DOM 顺序归并同一提问后的多段回答（兼容 `@deep-research` 两段输出）。
- **思考/生成中拦截与明确提示**：`scrapeManualTurnsWithStatus()` 检测尾部轮次是否仍处于思考或生成中（停止按钮可见、云端子智能体运行中、或仅有思考过程/空正文且无底部操作栏），暂不吐出空轮次，并在 `/sync` 回复中明确提示待网页回答完成后再同步。
- **空回复自动回填与膨胀计数恢复**：`src/store.mjs` 的 `recordExternalTurns()` 支持对历史已同步但正文为空的 `web:manual` / `web:pulled` 记录原地回填完整回答（不重复增加 `sessions.turns`），并在旧版本撑大 `synced_external_count` 的会话中正常拾取后续新手动轮次。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.3.tar.gz`：单仓运行包
- `gemini-web-acp-extension-v0.5.3.zip`：MV3 扩展包（含 `/sync` 节点去重与思考中守卫修复）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.3`)

A focused patch release fixing `/sync` duplicate turn counts, reply misalignment, and premature empty-reply capture while Gemini Web is still thinking.

- **Fixed nested `user-query` nodes inflating a single manual turn into 4 duplicates**: `extension/content.js` now deduplicates matched `user-query` and `model-response` containers to outermost DOM nodes (`dedupeOutermostNodes`) and groups all response blocks following each query in DOM order (supporting multi-block `@deep-research` replies).
- **Held back in-progress thinking turns on `/sync`**: `scrapeManualTurnsWithStatus()` detects when the trailing manual turn is still generating (visible Stop button, active cloud subagent, or empty reply with thoughts and no finished footer chrome), withholding empty entries and surfacing a clear status notice in `/sync`.
- **Automatic empty-reply backfill & inflated-count recovery**: `TaskStore.recordExternalTurns()` now backfills completed replies onto previously recorded empty `web:manual` / `web:pulled` rows without inflating `sessions.turns`, and recovers cleanly on sessions whose `synced_external_count` was inflated by prior builds.

#### Release Assets
- `gemini-web-acp-v0.5.3.tar.gz`: standalone runtime bundle
- `gemini-web-acp-extension-v0.5.3.zip`: MV3 extension bundle (with `/sync` DOM deduplication and in-progress turn guard)
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.5.2 (2026-12-18)

### 中文发布说明（Release Notes — zh-CN）

本版本为高价值运行时稳定性修复版，集中解决了守护进程主线程同步阻塞导致的 `fetch failed`、macOS `launchd` 下 Tailscale Funnel 无法自动识别、以及 Gemini Web 新版界面下的图片上传、中文打断弹窗与云端子智能体（`@deep-research`）提前截断问题。

- **消除守护进程主线程同步阻塞与 `fetch failed` 断连**：`src/tailscale-funnel.mjs` 与 `src/webcodex.mjs` 新增非阻塞异步探测（并行扫描多仓库/worktree + 30s 缓存）；`src/daemon.mjs` 将任务派发改为 `setImmediate`（含数据库关闭态防护），`#executeTask` 改走异步 transport 解析，并调高 HTTP `keepAliveTimeout` / `headersTimeout` 至 65s/66s；`src/acp.mjs` 为 SSE 事件流打开增加 1 次快速重试并在异常退出时自动取消后台任务。
- **修复 macOS `launchd` 下 Native MCP 无法自动切换**：`sanitizeTailscaleEnv()` 在调用 `Tailscale.app` 二进制前剔除 `XPC_SERVICE_NAME` / `XPC_FLAGS` / `LAUNCH_JOB_LABEL` / `__CFBundleIdentifier`（防止 `SIGABRT` 崩溃），并补齐默认 `TERM=xterm-256color`（防止 `Tailscale.app` 误走 GUI 模式退出 0 返回空 JSON），让 `/transport auto` 与 `readyForAuto` 在 `launchd` 托管下稳定生效。
- **修复云端子智能体（`@deep-research`）两段回复提前截断**：`extension/content.js` 新增 `inspectSubagentStatus()`，识别 `remy-subagents-status-row` 运行态与终态，并在终态后保留有界交接窗口（默认 30s）等待第 2 个 `<model-response>` 最终报告挂载，随后用 `\n\n` 无缝合并两段流式输出。
- **加固 Gemini Web 编辑器就绪、图片上传与中文打断弹窗**：`runTurn()` 新增 `editorWaitMs = 12000` 轮询等待输入框；扩展 `countAttachmentPreviews()` 覆盖 `input-area-v2` / `file-preview-chip` 并提高等待时间与点击上传按钮兜底；`CANCEL_DIALOG_KEEP_RE` 与 `CANCEL_DIALOG_CONFIRM_RE` 补充匹配「不要」「是，取消」「Yes, cancel」等文案。
- **测试隔离修复**：`test/acp-standard-features.test.mjs` 在断言 `run_shell` 默认环境变量前临时隔离宿主继承的 `TERM` / `PAGER` 等变量，确保交互式终端下 `npm test` 稳定通过。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.2.tar.gz`：单仓运行包
- `gemini-web-acp-extension-v0.5.2.zip`：MV3 扩展包（含子智能体守卫、图片上传与中文打断弹窗修复）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.2`)

A focused runtime-stability patch release fixing daemon event-loop stalls (`fetch failed`), macOS `launchd` Tailscale Funnel auto-detection, and Gemini Web extension reliability for image attachments, Chinese interrupt dialogs, and two-stage cloud subagent (`@deep-research`) turns.

- **Eliminated daemon event-loop freezes & `fetch failed` disconnects**: added async non-blocking probes (`locateTailscaleCliAsync`, `getTunnelStatusAsync`, `resolveWebCodexTargetsAsync` with 30s cache); switched `kick()` to `setImmediate` with SQLite open-state guards, raised HTTP `keepAliveTimeout`/`headersTimeout` to 65s/66s, added a fast SSE open retry in `src/acp.mjs`, and ensured leaked background tasks are cancelled on stream errors.
- **Fixed macOS `launchd` Native MCP auto-activation**: `sanitizeTailscaleEnv()` strips inherited `XPC_SERVICE_NAME` / `XPC_FLAGS` / `LAUNCH_JOB_LABEL` / `__CFBundleIdentifier` (preventing `SIGABRT` in `Tailscale.app`) and sets a default `TERM=xterm-256color` (preventing `Tailscale.app` from launching in GUI mode with empty stdout), restoring `funnelActive: true` and `readyForAuto: true` under `launchd`.
- **Fixed premature truncation on cloud subagent (`@deep-research`) turns**: `extension/content.js` now tracks `remy-subagents-status-row` running vs. terminal states with a bounded 30s handoff window for the second synthesis `<model-response>` and seamlessly merges both stages into monotonic `STREAM_DELTA` / `TURN_DONE` output.
- **Hardened Gemini Web editor wait, image upload, and cancel dialogs**: added `editorWaitMs = 12000` polling before `ERR_NO_EDITOR`, expanded `input-area-v2` / `file-preview-chip` preview detection with upload-button fallback and DOM diagnostics, and added `不要` / `是，取消` / `Yes, cancel` dialog button patterns.
- **Test environment isolation**: isolated inherited `TERM` / `PAGER` env vars in `test/acp-standard-features.test.mjs` so `npm test` passes reliably in interactive terminals.

#### Release Assets
- `gemini-web-acp-v0.5.2.tar.gz`: standalone runtime bundle
- `gemini-web-acp-extension-v0.5.2.zip`: MV3 extension bundle (with subagent guard, image upload, and cancel dialog fixes)
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.5.1 (2026-12-18)

### 中文发布说明（Release Notes — zh-CN）

本版本**复活了 v0.5.0 随 macOS 切片误删的 stdio↔HTTP MCP 桥**，以平台无关的 `mcp-bridge` 子命令形态重生，让只支持「本地命令」的 MCP 宿主（桌面 AI 助手、部分 IDE、Gemini.app 自定义 MCP 等）一条命令接入完整 9 工具面，无需实现 OAuth 或 Streamable HTTP。

- **新增 `gemini-web-acp mcp-bridge`**：stdio JSON-RPC ⇄ `127.0.0.1:18770` 原生网关双向翻译。帧序列化保证 `initialize` 先于后续消息；服务器通知（`notifications/tools/list_changed` 等）经 SSE 透传回宿主；会话结束发送标准 `DELETE` 关闭。本地 token 从 `native-mcp-secret.txt`（`0600`）自动读取，或用 `GEMINI_WEB_ACP_NATIVE_MCP_SECRET` / `GEMINI_WEB_ACP_BRIDGE_URL`（跨机器指向 Funnel 公网网关）覆盖。
- **README 新增「接入场景」章节**：四类客户端（T3 Code ACP / stdio-only 应用 / HTTP+OAuth 客户端 / 只读观测）的场景对照表与逐步配置，含 curl 调试样例。
- **与 v0.4.0 被删的 `mcp-shim` 的区别**：零 macOS 依赖、指向通用原生网关而非已删除的 `mac-daemon`、无自动拉起后台进程的隐式行为（网关离线时桥在 stderr 输出明确的修复指引后原样转发错误）。
- 工具面、执行路径与安全护栏零变化——桥只翻译协议，不新增工具。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.1.tar.gz`：含 `mcp-bridge` 的单仓运行包
- `gemini-web-acp-extension-v0.5.1.zip`：MV3 扩展包（版本号随动）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.1`)

Revives the stdio↔HTTP MCP bridge accidentally removed with the macOS slice in v0.5.0, reborn as the platform-neutral `mcp-bridge` subcommand: stdio-only MCP hosts (desktop assistants, some IDEs, Gemini.app custom MCP) get the full 9-tool surface with one command, no OAuth or Streamable HTTP required on their side.

- **Added `gemini-web-acp mcp-bridge`**: bidirectional translation between stdio JSON-RPC and the native gateway on `127.0.0.1:18770`. Ordered frame processing keeps `initialize` ahead of follow-ups; server notifications (`notifications/tools/list_changed` etc.) pass through from SSE; standard `DELETE` on session close. The local token is auto-read from `native-mcp-secret.txt` (`0600`), overridable via `GEMINI_WEB_ACP_NATIVE_MCP_SECRET` / `GEMINI_WEB_ACP_BRIDGE_URL` (point at a Funnel public URL for remote hosts).
- **README gains an "Integration scenarios" chapter**: a four-row scenario table (T3 Code ACP / stdio-only apps / HTTP+OAuth clients / read-only observability) with step-by-step wiring and a curl debugging sample.
- **Difference from v0.4.0's removed `mcp-shim`**: zero macOS coupling, targets the generic native gateway instead of the removed `mac-daemon`, and no implicit background-daemon auto-spawn (when the gateway is offline the bridge prints an explicit fix hint on stderr and forwards the error verbatim).
- Tool surface, execution path, and guardrails unchanged — the bridge translates protocol only and adds no tools.

#### Release Assets
- `gemini-web-acp-v0.5.1.tar.gz`: single-repo runtime bundle including `mcp-bridge`
- `gemini-web-acp-extension-v0.5.1.zip`: MV3 extension bundle (version bump only)
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.5.0 (2026-12-18)

### 中文发布说明（Release Notes — zh-CN）

本版本**移除 v0.4.0 吸收的 macOS 官方 `Gemini.app` AX 桥切片（`src/mac-app/*` + `swift/*`，约 6.9k 行）**，回归「标准接口、跨平台通用」的单桥定位。平台专属 GUI 自动化依赖 macOS TCC 授权与私有辅助功能指纹（随 `Gemini.app` 更新随时断裂），且复制了一整套与主栈平行的 daemon/acp/store 状态机；其通用价值已由标准接口等价物覆盖：给任意 MCP-capable 应用注入本地工具走 `host-mcp`（stdio）或 `native-mcp-gateway`（HTTP），`/pull` 保留 Web 端对话发现与续聊。

- **移除 `mac-acp` / `mac-daemon` / `mcp-shim` / `build-ax` / `authorize-ax` / `install-cua` / `mac-status` / `stop-mac-daemon` / `restart-mac-daemon` 子命令与 `--with-mac-app` / `--without-mac-app` / `--copy-mcp-shim` 标志**；`setup` / `init` / `doctor` 不再探测 `Gemini.app`。
- **遗留清理**：T3 Code 设置中遗留的 `gemini-mac-app` provider 由下一次 `setup --apply` 自动删除；`GEMINI_WEB_ACP_MAC_PORT`（18768）不再使用。
- **保留不变**：Web 端全部能力（ACP v1、多页签并发、内置/WebCodex 双引擎、原生 Cloud MCP 网关、`/pull`、用量账本）与 `host-mcp` stdio 注入路径均不受影响。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.5.0.tar.gz`：开箱即用单仓全量运行包（Node 24 核心、内置回退工具、MV3 扩展、许可证与校验脚本；较 v0.4.0 瘦身约 22%）
- `gemini-web-acp-extension-v0.5.0.zip`：独立 Chrome MV3 扩展包（`ISOLATED` world）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.5.0`)

Removes the macOS official `Gemini.app` AX bridge slice absorbed in v0.4.0 (`src/mac-app/*` + `swift/*`, ~6.9k lines), returning to the standard-interface, platform-generic single-bridge positioning. Platform-specific GUI automation depends on macOS TCC grants and private accessibility fingerprints (fragile against `Gemini.app` updates) and duplicated a full daemon/acp/store state machine parallel to the main stack; its generic value is covered by standard-interface equivalents: `host-mcp` (stdio) or `native-mcp-gateway` (HTTP) inject local tools into any MCP-capable app, and `/pull` keeps Web-side conversation discovery and continuation.

- **Removed** the `mac-acp` / `mac-daemon` / `mcp-shim` / `build-ax` / `authorize-ax` / `install-cua` / `mac-status` / `stop-mac-daemon` / `restart-mac-daemon` subcommands and the `--with-mac-app` / `--without-mac-app` / `--copy-mcp-shim` flags; `setup` / `init` / `doctor` no longer probe for `Gemini.app`.
- **Legacy cleanup**: a leftover `gemini-mac-app` provider in T3 Code settings is deleted automatically by the next `setup --apply`; `GEMINI_WEB_ACP_MAC_PORT` (18768) is no longer used.
- **Unchanged**: all Web-side capabilities (ACP v1, multi-tab concurrency, built-in/WebCodex dual engine, native Cloud MCP gateway, `/pull`, usage ledger) and the `host-mcp` stdio injection path.

#### Release Assets
- `gemini-web-acp-v0.5.0.tar.gz`: out-of-the-box single-repo runtime bundle (Node 24 core, built-in fallback tools, MV3 extension, licenses, and verification scripts; ~22% smaller than v0.4.0)
- `gemini-web-acp-extension-v0.5.0.zip`: standalone Chrome MV3 extension bundle (`ISOLATED` world)
- `SHA256SUMS.txt`: SHA-256 checksum manifest

## v0.4.0 (2026-12-18)

### 中文发布说明（Release Notes — zh-CN）

`gemini-web-acp v0.4.0` 是一次 **单仓统一架构（Gemini Web + macOS 官方 `Gemini.app`）、全链路 WebCodex 式零配置自动发现与原生 Cloud MCP 双模升级** 的里程碑版本。完全对齐 `v0.3.0` 的 **100% 零外部 npm 依赖（纯 Node.js >= 24 + MV3 扩展）** 与 **零门槛开箱即用体验**。

#### 1. 对齐 `v0.3.0` 的零门槛开箱即用与全链路自动发现（`auto` 默认）
- **默认传输升级为 `/transport auto`（零开销快路径）**：未绑定 Cloud MCP 或未开启 HTTPS 隧道时，`resolveEffectiveTransport('auto', mode)` 在内存态 **0ms 直通 `127.0.0.1` WebCodex（未安装 `webcodex` 时自动回退内置 Node 24 4 工具）**，不派生任何 `tailscale` 子进程，也不会误点尚未绑定的 `@Chip`，开箱体验与 `v0.3.0` 100% 一致。
- **单次 OAuth 绑定后跨重启自动切流（无明文令牌落盘）**：一旦完成单次 Cloud MCP OAuth 2.1 授权，`0600` `<stateDir>/native-mcp-oauth.json` 仅持久化 DCR 客户端元数据与 `access_token` / `refresh_token` 的 **SHA-256 哈希摘要（磁盘零明文 Bearer Token）**；守护进程重启或机器重启后无需重新绑定，隧道在线时自动启用原生 `@Gemini Web Acp Native Mcp` Streamable HTTP，断网/关隧道时无缝回退本地回环。
- **macOS 官方 `Gemini.app` 自动探测与按需编译**：在装有 `/Applications/Gemini.app` 的 Mac 上运行 `gemini-web-acp init` 或 `setup --t3-dir ~/.t3 --apply`（可用 `--without-mac-app` 关闭），会自动在 T3 Code 同时注册 `gemini-web-acp`（`acp`）与 `gemini-mac-app`（`mac-acp`）；首次调用 AX 时按需自动编译并签名 `~/Applications/GeminiMacAppAX.app`；`mcp-shim` 在 `mac-daemon` 未启动时自动后台拉起并串行化 stdio JSON-RPC 握手；`init` 与 `doctor` 直接输出展开后的绝对路径 `<launcherPath> mcp-shim`（规避 `Gemini.app` 本地 MCP 命令框不展开 `~/` 的问题）。

#### 2. 物理隔离的 OAuth 2.1 Streamable HTTP 原生 MCP 网关与 Tailscale Funnel 协同
- **双端口物理隔离（`127.0.0.1:18770`）**：`src/native-mcp-gateway.mjs` 独立监听 `18770` 端口并配发独立 `native-mcp-secret.txt`（`0600`），物理不含任何 `/internal/*` 或 `/ws/extension` 路由（硬返回 `404`）；支持 RFC 9728 / RFC 8414 `.well-known` 发现、RFC 7591 动态客户端注册（DCR）、OAuth 2.1 Authorization Code + PKCE（`S256`）以及 MCP `2025-11-25` / `2025-06-18` Streamable HTTP。
- **Cloud MCP 自动名称对齐与 `tunnel` 诊断**：默认原生应用名 `DEFAULT_NATIVE_MCP_CHIP_NAME` 对齐 Google Cloud MCP 从 `serverInfo.name` 自动派生的 `'Gemini Web Acp Native Mcp'`（支持 `GEMINI_WEB_ACP_NATIVE_CHIP` 覆盖）；新增 `gemini-web-acp tunnel [status|up|down] [--copy-secret]`，在未开启 Funnel 返回激活链接时自动提示当前机器 Tailscale 登录账号，避免浏览器登错账号触发 `404 node not found`。

#### 3. 单仓吸收 macOS 官方 `Gemini.app` 原生桥接引擎（`127.0.0.1:18768`）
- **单仓双后端垂直切片（`src/mac-app/*` + `swift/*`）**：内置 Swift Accessibility 辅助应用源码与构建脚本，支持首轮自动挂载 `Gemini.app` 原生 Connected Folders，并通过 `gemini-web-acp mcp-shim` 动态聚合可选 `cua_repl` 桌面控制工具与 T3 Code 当前会话下发的 `SessionMcpRegistry`（`params.mcpServers`），实时通过 SSE 推送 `notifications/tools/list_changed` 并将工具调用卡片回传 T3 Code。

#### 4. 首调 `Auto-Bootstrap`、双端 `/pull` 既有对话接力与可观测性加固
- **首轮宿主模板瘦身与首调 `Auto-Bootstrap`（`src/auto-bootstrap.mjs`）**：首轮自动剥离约 `7.5 KB` 静态 `<t3_code_instructions>` / `<pull_request_linking>` 宿主模板，改在会话首次执行本地工具时按 `(sessionId, cwd, generation)` 单次注入 `<= 1,200` 字符的工作区摘要与 `AGENTS.md` / `CLAUDE.md` 规则索引（覆盖 `loopback` 与 `native` 双通道）。
- **Web 与 `Gemini.app` 双端 `/pull` 既有对话发现与续聊**：支持 `/pull list`、`/pull current`、`/pull <对话URL或ID>` 与 `/pull <标题关键词>`，将浏览器已打开页签、侧边栏最近对话或 `Gemini.app` 历史对话清洗导入 SQLite，支持 `session/load` 完整按序重放、无锚点增量 `/sync` 与在 T3 Code 内无缝挂载本地工具续聊。
- **守护进程快速探针、步间静默看门狗、非交互 Shell 与零配额用量账本**：
  - `GET /internal/health` 支持 `X-Gwa-Fast-Health: 1` / `?fast=1` 快路径（跳过慢子进程探测）与跨目录 Token 不匹配精准报错，确保 `restart-daemon` / `stop-daemon` 瞬时响应。
  - `run_shell` 默认注入 `PAGER=cat`、`GIT_PAGER=cat`、`GIT_TERMINAL_PROMPT=0` 防交互挂起；新增 `GEMINI_WEB_ACP_TURN_PHASE_IDLE_MS`（默认 `15000ms`）`turn_phase: awaiting_tools` 状态提示与 `gemini-web-acp usage` / `gemini_get_usage_ledger` 本地零配额用量账本。

#### 构建产物（Release Assets）
- `gemini-web-acp-v0.4.0.tar.gz`：开箱即用单仓全量运行包（含 Node 24 Web + macOS `Gemini.app` 双核、Swift AX 源码、内置回退工具、MV3 扩展、许可证与校验脚本）
- `gemini-web-acp-extension-v0.4.0.zip`：独立 Chrome MV3 扩展包（`ISOLATED` world）
- `SHA256SUMS.txt`：产物 SHA-256 校验清单

### English Release Notes (`v0.4.0`)

`gemini-web-acp v0.4.0` unifies **Gemini Web and official macOS `Gemini.app` in a single zero-dependency Node 24 repository**, upgrading every channel to **WebCodex-style zero-config auto-discovery** while preserving 100% out-of-the-box compatibility with `v0.3.0`.

#### 1. `v0.3.0`-Aligned Out-of-the-Box UX & WebCodex-Style Auto-Discovery (`auto` Default)
- **Zero-Overhead `/transport auto` Default**: When no Cloud MCP OAuth client is bound or the HTTPS tunnel is offline, `resolveEffectiveTransport('auto', mode)` fast-paths in 0ms to `127.0.0.1` WebCodex (or the built-in 4-tool Node 24 workspace engine) without spawning `tailscale` subprocesses or selecting unbound `@Chip` mentions.
- **SHA-256 Hashed OAuth 2.1 State Persistence (`native-mcp-oauth.json`)**: Persists DCR client metadata and SHA-256 digests of issued `access_token` / `refresh_token` values (`mode 0600`, zero raw bearer tokens stored on disk) so one-time Cloud MCP binding survives daemon restarts and reboots.
- **Automatic macOS `Gemini.app` Discovery & On-Demand `GeminiMacAppAX.app` Build**: On Macs with `/Applications/Gemini.app` installed, `init` and `setup` automatically register both `gemini-web-acp` (`acp`) and `gemini-mac-app` (`mac-acp`) in T3 Code (disable with `--without-mac-app`), auto-compile and sign `~/Applications/GeminiMacAppAX.app` on first AX invocation, auto-spawn `mac-daemon` from serialized `mcp-shim`, and print the expanded absolute `<launcherPath> mcp-shim` command (avoiding `Gemini.app`'s non-expanding `~/` input field).

#### 2. Physically Isolated OAuth 2.1 Streamable HTTP Native MCP Gateway & Tailscale Funnel CLI
- **Isolated Gateway (`127.0.0.1:18770`, `src/native-mcp-gateway.mjs`)**: Exposes zero `/internal/*` or `/ws/extension` routes (hard `404`), implementing RFC 9728/8414 `.well-known` discovery, RFC 7591 DCR, OAuth 2.1 Authorization Code + PKCE (`S256`), and Streamable HTTP `/mcp` (`2025-11-25` / `2025-06-18`) aligned with Cloud MCP's auto-derived `'Gemini Web Acp Native Mcp'` app name.
- **Tailscale Funnel CLI (`gemini-web-acp tunnel [status|up|down] [--copy-secret]`)**: Automates background port-18770 Funnel forwarding, clipboard passcode copy, and tailnet `LoginName` mismatch hints preventing `404 node not found` browser activation errors.

#### 3. Unified macOS `Gemini.app` Native Bridge (`127.0.0.1:18768`, `src/mac-app/*`, `swift/*`)
- Absorbs the macOS `Gemini.app` AX/Connected Folders + `cua_repl` engine directly into `gemini-web-acp`, dynamically aggregating T3 Code per-session `mcpServers` via `SessionMcpRegistry` and live SSE `notifications/tools/list_changed` through `gemini-web-acp mcp-shim`.

#### 4. First-Call `Auto-Bootstrap`, Web + Mac `/pull` Continuity & Runtime Observability
- **Turn-1 Host Envelope Slimming & First-Call `Auto-Bootstrap` (`src/auto-bootstrap.mjs`)**: Strips ~7.5 KB static host XML boilerplate on Turn 1 and injects a `<= 1,200`-char workspace digest & `AGENTS.md`/`CLAUDE.md` rule index once on the first local tool call per session generation across both `loopback` and `native` transports.
- **Cross-Surface `/pull` Conversation Discovery & Continuation**: `/pull [list | current | <url-or-id> | <title>]` discovers and imports open tabs, sidebar chats, or `Gemini.app` conversations into SQLite with full `session/load` replay, pre-marker `/sync`, and seamless local tool continuation.
- **Fast Health Probe, Turn-Phase Watchdog, Non-Interactive Shell & Zero-Quota Usage Ledger**: Added `X-Gwa-Fast-Health: 1` / `?fast=1` instant ownership checks and token-mismatch diagnostics for `restart-daemon`/`stop-daemon`, non-interactive `PAGER`/`GIT_TERMINAL_PROMPT` defaults on `run_shell`, `turn_phase: awaiting_tools` status notifications, and `gemini-web-acp usage` / `gemini_get_usage_ledger`.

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
