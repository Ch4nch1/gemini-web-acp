# 设计与出处（Provenance & Scope Matrix）

本文件记录 `gemini-web-acp` 每个保留模块与协议边界的**确切上游或架构先例出处**及**最小存在理由**，并明确列出「延后不做」与「已删除的无来源 / 无调用项」，防止无契约依据的功能膨胀。

## 依据缩写

| 缩写 | 来源 |
|---|---|
| **A** | 官方 Agent Client Protocol 规范与参考实现（`agentclientprotocol/agent-client-protocol`、`codex-acp`、`claude-agent-acp`，Apache-2.0） |
| **O** | `anomalyco/opencode`（`packages/core/src/session/compaction.ts` 及 `#26707` / `#40169`，MIT） |
| **G** | `google-gemini/gemini-cli`（`chatCompressionService.ts` 70%/30% 整轮保留与多态 CLI 参数，Apache-2.0） |
| **K** | `Krittof/gemini-web-bridge-cli` v1.3.2（`1e6af34`，受管独立 Chromium Profile、持久扩展 WS 与 DOM 提取，MIT） |
| **W** | `yyjeqhc/webcodex` v0.5.1（`0474f79`，`127.0.0.1` `cli` MCP 投影、`expected_read_revision` 乐观锁与后台任务，Apache-2.0） |
| **Z** | ZeroG / `MCP-SuperAssistant-G` 纯状态机不变量（零 GPL 代码拷入：短发送锁 + `2200ms` 多页签轮换、首轮 URL 迁移、分层超时） |
| **H** | 宿主编排器线级契约：`pingdotgg/t3code`（`44f977f`，MIT）与 `stablyai/orca`（`v1.4.301`） |
| **M** | 前序本地桥接先例（`0600` 凭据 / `0700` 目录、`node:sqlite` 崩溃后 `attention_required`、家族级零弹窗模型匹配、带 `--real` 门控的端到端旅程） |

## 一、保留项

| 模块 / 接口 | 出处 | 最小理由 |
|---|---|---|
| `src/constants.mjs`（`18769` 端口、`0700`/`0600` 权限、超时层级 `120s < 133s < 600s`、5 个策略回退开关） | M；Z | 本机回环零信任鉴权边界、`toolCall < wsRpc < turnTotal` 不变量与 `HOST_MCP_MODE` / `OPEN_WORLD_HITL` / `QUOTA_COOLDOWN_MS` / `STRICT_PERMISSION_GRANTS` / `AUTO_CLICK_NATIVE_CARD` 可回退开关 |
| `src/ws-hub.mjs`（零依赖 Node 24 RFC 6455 `/ws/extension` + `Origin` 校验） | K；M | 替代高频 HTTP 轮询，且拒绝任意非 `chrome-extension://` 网页跨域连接 |
| `src/browser.mjs`（受管独立 `--user-data-dir`、C++ `MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling` 引擎层防遮挡冻结/降频、PGID 三重归属校验、`open -g -n` 零抢焦点后台窗口） | K；M | 物理隔离日常浏览器并在浏览器引擎层保障被遮挡后台窗口持续渲染与流式生成，零 `MAIN` world 页面原型污染 |
| `src/store.mjs`（`node:sqlite` WAL 会话/任务台账、幂等 `prompt_hash`、原地平滑迁移、单事务 `forkSession`） | M；O `#40169` | 零外部依赖持久化 `sessionId <-> conversation_url`、崩溃恢复 `attention_required` 与原子分叉 |
| `src/webcodex.mjs`（`127.0.0.1` WebCodex 按 `cwd` 自动发现/拉起、多 Worktree 精确路由、底部锚定 8 位短 `nonce`、CommonMark §4.5 行首锚定围栏、非围栏平衡 JSON 扫描与左到右因果纠错恢复） | W；M | 已安装 WebCodex 时提供 8 个带乐观锁与 `observe_jobs` 的成熟本地工具，防止散文内反引号翻转围栏奇偶，并在模型中途自我纠正 `nonce` 时自救恢复（后序坏块仍 Fail-Closed） |
| `src/json-recovery.mjs`（零依赖三段式工具 JSON 恢复引擎：`safe-tail`/`strict`/`readonly-relaxed` 分级策略、Tier A/B/C 安全闸门与递归下降精确 `line:col`/JSONPath/`^` 代码框诊断器） | M | 在零 npm 依赖约束下按风险分级决定「自动修复」或「携带精确语法报错提示回传 AI 重发」，确保写工具与字符串内部破坏永不静默篡改语义 |
| `src/builtin-tools.mjs`（内置 Node 24 零依赖 4 工作区工具 + 多处命中硬拒绝与整文件覆写锁 + `ask_user` + `update_plan`） | A；W | 未安装外部 `webcodex` 时保证单仓 Release 开箱即用，杜绝 `old_text` 多处命中静默误改第 1 处或无证据整文件盲覆写，并承载标准 ACP 表单问答与计划结构校验 |
| `src/mcp-stdio.mjs`（会话级内存态宿主 Stdio MCP 桥 + MCP `2025-06-18` `ToolAnnotations` 全字段保留 + `5s` 启动发现超时与僵尸进程回收 + 截图块回传） | H；A | 原样直通 T3 Code 等宿主下发的 stdio `mcpServers`、`readOnlyHint` / `destructiveHint` / `openWorldHint` 元数据与预览截图，且凭据不落盘 SQLite |
| `src/harness.mjs`（只读并发批处理、24K 弹性预算、宿主 8KB 静态 XML 剥离与同页续轮去重、五段式压缩换页 `10步/90K`、奇偶感知流式尾部锚点恢复、软链安全根目录包含与按子命令授权键） | O；G；Z；H | 消除大体量宿主包装粘贴卡顿与翻页静默截断，修复流式 DOM 重排丢尾，并对 `allow-always` 与 `auto-edit` 实施防软链越界与安全子命令细粒度约束 |
| `src/daemon.mjs`（多会话并发 Fiber、`TURN_DONE` 权威终态回写、`maxReactSteps` 触顶强制汇总、无审批写工具 Fail-Closed、`openWorldHint` 强制 HITL、原生确认卡默认人工聚焦、`ERR_QUOTA_LIMIT` 事件熔断、`hostingMode` 自描述） | K；O；A；H；M | 无沙箱常驻协调核，保证重任务末尾完整汇总输出、封堵无人值守写工具与越界 `auto-edit`、防止静默代点 Google 原生确认卡并在真实限额触发时秒级 `429` 止损 |
| `src/acp.mjs`（ACP v1 全生命周期、`/models` 不覆盖显式会话模型、按子命令/根目录细粒度缓存的 `request_permission`、原生卡人工确认通知、`compaction_update`、`session/fork`、`elicitation/create`、`plan`、`EPIPE` 收敛） | A；H；M | 标准 ACP v1 极薄协议层，保护会话显式模型配置，杜绝一次 `Allow for session` 放行整会话任意危险 Shell 命令或 `delete` |
| `src/host-mcp.mjs`（默认 5 工具只读观测 stdio MCP 入口；`--full` / `GEMINI_WEB_ACP_HOST_MCP_MODE=full` 回退 9 工具） | M；H | 默认仅暴露健康/模型/配额/结果查询/本地用量账本以切断无审批通道的 Agent-to-Agent 自动传话，同时保留显式开关回退旧版 9 工具 |
| `src/cli.mjs` + `src/onboarding.mjs`（`init` / `doctor` / `install-browser` / `acp` / `--acp` / `--approval-mode` / `host-mcp [--full]` / `setup` Node 24 锁定启动器 / `status` / `restart-daemon` `launchd` 协同 / `stop-daemon`） | G；H；M | 同时满足 T3 Code `acpRegistry`、Orca `gemini` 槽位多态参数、官方 Chrome for Testing 自动拉取、`doctor` 自检与防 nvm GUI PATH 丢失的开箱体验 |
| `extension/background.js`（`ensurePoolHydrated` 唤醒门闩、`pendingWsOutbox`、`2200ms` 多页签轮换 + `GWA_TICK_TURN` `ISOLATED` world IPC 保活心跳、`FOCUS_TAB` 聚焦切换、`/usage` 直达静默配额探测） | K；Z | 消除 MV3 Service Worker 休眠重连竞态，并在不注入任何 `MAIN` world 脚本的前提下驱动后台/最小化页签进度检查 |
| `extension/content.js`（中英文周期表/列表模型探测、未聚焦窗口 Quill `<p>` `Block` blot 双微任务输入、CommonMark 行首 `hasUnclosedFence`、`.md:line` Google 包装还原、图片粘贴、`GWA_TICK_TURN` 推进、`/sync` 与 `/usage` 解析） | K；Z；M | 保障未聚焦后台窗口可靠提交，屏蔽 Gemini Web Angular DOM 重排、搜索链接误包装与未闭合代码块闪烁 |
| `extension/popup.html` / `popup.js` | Z | 工具栏可视化查看连接态、受管页签池状态与切换浏览器自动拉起开关 |
| `scripts/check-open-source-hygiene.mjs` + `scripts/build-release.mjs` + `.github/workflows/{ci,release}.yml` | M | 提交前与发版前强制拦截凭证/路径泄露、锁定四处版本号一致并产出可校验的单仓 Release 包 |
| `scripts/journeys/{disconnect-journey,t3-journey}.mjs` | M | 显式 `--real` 门控端到端旅程，拆分「提交验收」与「完成验收」，单次尝试不盲重试 |
| `src/auto-bootstrap.mjs`（首调 `AutoBootstrapTracker` + `slimInitialHostEnvelope` 首轮静态宿主大包装裁剪） | Z；O | 首轮不再塞入 ~7.5 KB 静态宿主模板，改在该会话首次调用本地工具时按 `(sessionId, cwd, generation)` 单次拼入 `<= 1,200` 字符工作区摘要与规则索引 |
| `src/native-mcp-gateway.mjs` + `src/tailscale-funnel.mjs`（物理隔离端口 `18770`、OAuth 2.1 PKCE `S256` / RFC 7591 DCR、SHA-256 无明文令牌摘要落盘 `native-mcp-oauth.json`、Streamable HTTP `/mcp`、`tunnel [status\|up\|down] [--copy-secret]` 与默认 `/transport auto` 零开销自动发现） | A；W；Z | 未绑定 Cloud MCP 时 `auto` 0ms 直通 `127.0.0.1` 回环（不派发子进程探测）；单次绑定后跨重启保留 SHA-256 哈希状态，隧道在线自动切流 `@Gemini Web Acp Native Mcp`、离线无缝回退本地回环，且隧道端口物理不含 `/internal/*` 或 `/ws/extension` |
| `/pull` 会话拉取与续聊（Web 端 `PULL_CONVERSATION` / `LIST_RECENT_CONVERSATIONS`） | M；H | 支持直接发现并拉取网页已打开页签与侧边栏历史导入 SQLite，支持 `session/load` 重放、无锚点增量 `/sync` 与在 T3 Code 内无缝续聊 |

## 二、明确延后

| 元素 | 出处 | 目标阶段 | 延后说明 |
|---|---|---|---|
| `elicitation/create` 的 `url` 模式 | A（Elicitation RFD） | 待宿主需求触发 | 当前本地工具与问答仅需 `mode: "form"` JSON Schema 表单；外部 OAuth 跳转无需由桥接层代理 |
| 按历史中间 `cursorId` 截断网页端云侧上下文的 `session/fork` | A（`codex-acp`） | 仅在网页端开放分支 URL 时评估 | Gemini Web 不提供按任意历史轮次克隆云端会话的 URL 原语；当前通过新开空白页签 + SQLite 台账交接摘要实现物理隔离分叉 |
| 音频提示块（`promptCapabilities.audio`） | A | 不纳入当前里程碑 | 显式声明 `audio: false`，仅开启已具备完整粘贴与 Spinner 校验契约的 `image: true` |
| Linux `systemd` / Windows 后台服务自动注册命令 | 无当前宿主阻塞 | 跨平台桌面扩展期 | 当前 `createDaemonBackend` 已支持任意平台按需自动拉起本地 `daemon`，macOS 额外提供 `launchd` 托管说明 |

## 三、已删除的无来源 / 无调用项

| 已删除项 | 删除原因 |
|---|---|
| `src/mac-app/*` + `swift/*`（v0.4.0 吸收的 macOS 官方 `Gemini.app` AX 桥：平行 `mac-daemon`/`mac-acp`/store、`GeminiMacAppAX.app` 自动编译、`cua_repl` 桌面控制、`mcp-shim`） | 平台专属 GUI 自动化与「标准接口、跨平台通用」的仓库定位冲突：AX 依赖 macOS TCC 授权与私有辅助功能指纹（随 `Gemini.app` 更新随时断裂），且复制了一整套与主栈平行的 daemon/acp/store 状态机（约 6.9k 行）。其通用价值已被标准接口等价物覆盖：给任意 MCP-capable 应用注入本地工具走 `host-mcp`（stdio）或 `native-mcp-gateway`（HTTP）；`/pull` 的 Web 端 `PULL_CONVERSATION` / `LIST_RECENT_CONVERSATIONS` 保留。T3 Code 中遗留的 `gemini-mac-app` provider 由 `setup --apply` 自动清理 |
| `extension/keep-awake.js`（及 `manifest.json` / `background.js` 的 `world: "MAIN"` 注入） | 在页面 `MAIN` world 篡改 `Document.prototype.hidden` / `visibilityState` / `hasFocus` 会留下显式的 `Function.prototype.toString()` 非 `[native code]` 指纹（ZeroG 与 MCP-SuperAssistant 均不使用该手法）；已彻底移除并由引擎层 `--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling` + `open -g -n` 无抢焦后台窗口 + 扩展 `ISOLATED` world `GWA_TICK_TURN` IPC 心跳干净替代 |
| `extension/auto-allow.js` | 盲点网页原生授权弹窗违反宿主编排安全边界；原生卡片现默认切前台交由人工真实点击（`FOCUS_TAB` + `focusManagedWindow`），可选显式开启宿主 `session/request_permission` 代理 |
| `extension/background.js` `AA_EVENT` 与 `src/daemon.mjs` `AA_APPROVED` | `auto-allow.js` 停用后彻底无调用方的死事件分支；`src/acp.mjs` 中宿主批准原生卡片的通知已正名为 `Gemini Web confirmation approved` |
| `extension/manifest.json` `web_accessible_resources` 暴露 `bridge-config.json` | 会让任意网页脚本读取本地回环 Bearer Token；已彻底移除并由 `check-open-source-hygiene.mjs` 永久封禁 |
| 扁平非标准 `RequestPermissionResponse` 兼容分支 | 容忍 `{ outcome: "selected" }` 扁平结构会制造离线假绿测试；强制只接受 ACP v1 标准嵌套 `{ outcome: { outcome: "selected", optionId } }` |
| `upstreams.lock.json` 将 `--experimental-acp` 列为 Orca 主 `spawnFlags` | 本机 Orca `1.4.301` 实测 `gemini` 槽位主参数为 `["--acp", "--approval-mode", "default"]`；`--experimental-acp` 退居 `acceptedPolymorphicFlags` 兼容列表 |
