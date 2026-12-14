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
| `src/constants.mjs`（`18769` 端口、`0700`/`0600` 权限、超时层级 `120s < 133s < 600s`） | M；Z | 本机回环零信任鉴权边界与 `toolCall < wsRpc < turnTotal` 不变量 |
| `src/ws-hub.mjs`（零依赖 Node 24 RFC 6455 `/ws/extension` + `Origin` 校验） | K；M | 替代高频 HTTP 轮询，且拒绝任意非 `chrome-extension://` 网页跨域连接 |
| `src/browser.mjs`（受管独立 `--user-data-dir`、PGID 三重归属校验、`open -g -j` 零抢焦点） | K；M | 物理隔离日常浏览器，杜绝误杀外部浏览器进程或打断前台输入焦点 |
| `src/store.mjs`（`node:sqlite` WAL 会话/任务台账、幂等 `prompt_hash`、原地平滑迁移、单事务 `forkSession`） | M；O `#40169` | 零外部依赖持久化 `sessionId <-> conversation_url`、崩溃恢复 `attention_required` 与原子分叉 |
| `src/webcodex.mjs`（`127.0.0.1` WebCodex 按 `cwd` 自动发现/拉起、多 Worktree 精确路由、同轮同页签 3 行 `nonce` 续步头） | W；M | 已安装 WebCodex 时提供 8 个带乐观锁与 `observe_jobs` 的成熟本地工具，并消除同页签 ReAct 续步重复注入完整工具表的上下文膨胀 |
| `src/builtin-tools.mjs`（内置 Node 24 零依赖 4 工作区工具 + 多处命中硬拒绝与整文件覆写锁 + `ask_user` + `update_plan`） | A；W | 未安装外部 `webcodex` 时保证单仓 Release 开箱即用，杜绝 `old_text` 多处命中静默误改第 1 处或无证据整文件盲覆写，并承载标准 ACP 表单问答与计划结构校验 |
| `src/mcp-stdio.mjs`（会话级内存态宿主 Stdio MCP 桥 + `5s` 启动发现超时与僵尸进程回收 + 截图块回传） | H；A | 原样直通 T3 Code 等宿主下发的 stdio `mcpServers` 与预览截图，区分 `5s` 握手发现窗口与 `60s` 执行窗口且凭据不落盘 SQLite |
| `src/harness.mjs`（只读并发批处理、24K 弹性预算、死循环熔断、五段式压缩 + 70%/30% 切分、主动换页） | O；G；Z | 控制 Web 提示词膨胀、阻断无进展重复读文件循环，并在换页/压缩时保留结构化任务记忆 |
| `src/daemon.mjs`（多会话并发 Fiber、10s 闪断恢复、临时页签 `/compact`、`session/fork`、权限/表单挂起池） | K；O；A；M | 无沙箱常驻协调核，使短生命周期 `cli.mjs acp` 跨连接共享多页签池且不触发宿主沙箱 `spawn EPERM` |
| `src/acp.mjs`（ACP v1 全生命周期、嵌套 `request_permission`、`compaction_update`、`session/fork`、`elicitation/create`、`plan`、`EPIPE` 收敛） | A；H；M | 标准 ACP v1 极薄协议层，按 `clientCapabilities` 动态协商宿主高级能力并在管道断开时立即取消后台生成 |
| `src/host-mcp.mjs`（8 工具宿主侧 stdio MCP 入口） | M | 供仅支持 MCP（不支持 ACP）的客户端异步调用同一本地 `daemon` |
| `src/cli.mjs`（`acp` / `--acp` / `--approval-mode` / `setup` / `status` / `stop-daemon`） | G；H | 同时满足 T3 Code `acpRegistry`、Orca `gemini` 槽位多态参数与安全启停管理 |
| `extension/background.js`（`ensurePoolHydrated` 唤醒门闩、`pendingWsOutbox`、`2200ms` 轮换、`/usage` 直达静默配额探测与原活动页签恢复） | K；Z | 消除 MV3 Service Worker 休眠重连 `no_bound_tab` 竞态，维持多页签后台并发与 `/usage` 额度抓取不被 Chromium 节流且不抢系统焦点 |
| `extension/content.js`（中英文周期表/列表模型探测、家族零弹窗匹配与回读校验、图片粘贴、流式扣留、`/sync` 增量读回、`/usage` 异步轮询与中英文整数/小数配额解析） | K；Z；M | 屏蔽 Gemini Web Angular DOM 重排、中文/英文文案差异与未闭合代码块闪烁 |
| `extension/keep-awake.js` + `popup.html` / `popup.js` | Z | `MAIN` world 页面防后台挂起，以及工具栏可视化查看连接态与切换浏览器自动拉起开关 |
| `scripts/check-open-source-hygiene.mjs` + `scripts/build-release.mjs` + `.github/workflows/{ci,release}.yml` | M | 提交前与发版前强制拦截凭证/路径泄露、锁定四处版本号一致并产出可校验的单仓 Release 包 |
| `scripts/journeys/{disconnect-journey,t3-journey}.mjs` | M | 显式 `--real` 门控端到端旅程，拆分「提交验收」与「完成验收」，单次尝试不盲重试 |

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
| `extension/auto-allow.js` | 盲点网页原生授权弹窗违反宿主编排安全边界；已统一由 `APPROVAL_REQUEST -> session/request_permission` 宿主策略裁决替代 |
| `extension/background.js` `AA_EVENT` 与 `src/daemon.mjs` `AA_APPROVED` | `auto-allow.js` 停用后彻底无调用方的死事件分支；`src/acp.mjs` 中宿主批准原生卡片的通知已正名为 `Gemini Web confirmation approved` |
| `extension/manifest.json` `web_accessible_resources` 暴露 `bridge-config.json` | 会让任意网页脚本读取本地回环 Bearer Token；已彻底移除并由 `check-open-source-hygiene.mjs` 永久封禁 |
| 扁平非标准 `RequestPermissionResponse` 兼容分支 | 容忍 `{ outcome: "selected" }` 扁平结构会制造离线假绿测试；强制只接受 ACP v1 标准嵌套 `{ outcome: { outcome: "selected", optionId } }` |
| `upstreams.lock.json` 将 `--experimental-acp` 列为 Orca 主 `spawnFlags` | 本机 Orca `1.4.301` 实测 `gemini` 槽位主参数为 `["--acp", "--approval-mode", "default"]`；`--experimental-acp` 退居 `acceptedPolymorphicFlags` 兼容列表 |
