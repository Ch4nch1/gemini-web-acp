# gemini-web-acp

**零 macOS 辅助功能 TCC 掉签、零 Tailnet 依赖、零第三方 npm 包：受管隔离浏览器多页签并发 + `127.0.0.1` WebCodex / 内置 Node 24 双引擎本地工作区 + 标准 ACP v1（T3 Code / Orca / Zed）**。

采用零外部依赖的 Node 24 单核架构，用 **受管独立 Chromium Profile + `/ws/extension` 持久 WebSocket + `/app/<conversationId>` URL 精确路由** 彻底替代单窗口抢焦点的桌面 Accessibility GUI 操控。

## 五层正交融合架构（100% 宽松 MIT / Apache-2.0 协议）

1. **`Krittof/gemini-web-bridge-cli`（MIT）—— 独立浏览器与 DOM 底座（全量内化为 Node 24 + MV3 JS）**：
   - 独立 `--user-data-dir` 浏览器 Profile（绝不碰日常浏览器）+ `browser.mjs` 三重 PGID 归属校验与 macOS `System Events visible=false` 静默隐藏。
   - 浏览器优先级对齐上游 `start-engine.sh`：优先选用原生支持 `--load-extension` 的 `Microsoft Edge` / `Brave` / `Chromium`；若本机仅安装品牌版 `Google Chrome 137+`（该版本起忽略 `--load-extension`），不注入 `--disable-extensions-except`，首次在独立窗口打开 `chrome://extensions` 开启开发者模式并点击「加载已解压的扩展程序」指向本仓库 `extension/` 目录，即在独立 Profile 内永久生效。
   - `/ws/extension` RFC 6455 持久长连接（替代 ZeroG 的 `350ms` HTTP 轮询），并在 MV3 Service Worker 冷唤醒时以 `ensurePoolHydrated()` 门闩保护 `sessionTabs` 与重连期生命周期帧缓存。
   - 页面可见的 Gemini 原生 `remy-confirmation-card-v2` 授权卡片通过 `APPROVAL_REQUEST -> session/request_permission -> APPROVE_CARD / REJECT_CARD`（带卡片 `fingerprint` 一致性校验）交给宿主编排器（T3 Code / Orca）按当前会话权限策略统一裁决。`auto-allow.js` 保留为未启用的历史实现。
   - `extension/content.js`：兼容 Gemini 4 元素周期表模型菜单（自动切 `List view`）、流式未闭合代码块扣留防闪烁与手动轮次增量同步（`/sync`）。
2. **`yyjeqhc/webcodex`（Apache-2.0）+ 内置零依赖 Node 24 本地工具回退（`src/builtin-tools.mjs`）—— 开箱即用双引擎工作区后端**：
   - **单仓开箱即用回退（零外部 CLI 强依赖）**：本机未安装 `webcodex` 时，自动回退到内置 Node 24 零依赖工作区工具集（`read_files`、`search_project_texts`、`edit_project_files` 带 `sha256:<hex>` `expected_read_revision` 乐观锁与 `realpathSync` 根目录边界隔离、`run_shell`），解压即可直接用于读写代码与跑单测。
   - **默认 `loopback` WebCodex 引擎（已安装 `webcodex` 时自动接管）**：`webcodex.mjs` 对齐 WebCodex v0.5.1 `project_entry_setup.rs` 的确定性状态目录（`~/.local/state/webcodex/projects/personal/<slug>-<sha256(gitRoot)[0..10]>/`），按会话 `cwd` 自动发现（未初始化时自动执行 `webcodex setup`、未启动时自动后台拉起仅监听 `127.0.0.1:<port>` 的 `webcodex run`），读取 `0600` `credentials/project-credential` 并自动注入 `X-WebCodex-MCP-Surface: cli` 与 `X-WebCodex-MCP-Project: agent:<runner>:<project>`（暴露 8 个带 `expected_read_revision` 乐观锁与 `observe_jobs` 的原子工具），自动完成多步 ReAct 回填、剥离 `gwa_mcp_call` 信封并向 T3 Code / Orca 实时推送原生 ACP `tool_call` / `tool_call_update` 卡片。工具调用只接受单键严格信封 `{"gwa_mcp_call":{"nonce":"...","calls":[{"tool":"...","arguments":{...}}]}}`，nonce 必须与本轮提示一致；普通 JSON 代码块始终作为文本显示。
   - **可选 `native` 模式（Google 云端原生 Custom App）**：需要跨端云原生 Function Calling 时，不走不稳定的 Tailnet，直接用 WebCodex 官方内置的 **Cloudflare Named Tunnel（`webcodex environment configure-tunnel --oauth-dcr true`）** 或自有域名 VPS HTTPS 反代，在会话内输入 `/transport native` 请求 `@WebCodex` Chip；原生授权卡片需要用户自行确认。
3. **ZeroG + `MCP-SuperAssistant-G` 核心状态机不变量（零 GPL 代码拷入）**：
   - `sessionTabs` 多页签并发池：仅对「粘贴并点发送（约 1.5 至 2.5 秒）」加短互斥锁，`submitted` 后立即释放让多个会话页签后台并发生成，并每 `2200ms` 在并发生成中的受管页签间轮换 `active: true` 破除 Chromium 后台降频。
   - 首轮 `/app` 跳 `/app/<id>` URL 迁移实时回写 SQLite（`TAB_URL_MIGRATED`，含 MV3 重启跨周期 `allowUrlMigration` 持久化），跨线程 `A -> B -> A` 直接按 URL 精确寻址。
   - 分层超时不变量：`toolCall (120s) < wsRpc (133s) < turnTotal (600s)`。
4. **极薄宿主编排管道（T3 Code / Orca 原生能力直通，零重复造轮子）**：
   - **宿主 Stdio MCP 内存桥（`src/mcp-stdio.mjs`）**：在 `session/new`、`session/load`、`session/resume` 中按会话内存态挂载宿主下发的 stdio `mcpServers`（如 T3 Code 的 `delegate_task`、`t3_thread_fork`、`t3_worktree_handoff`、`preview_snapshot`），按 `<server>__<tool>` 注入同一 `gwa_mcp_call` ReAct 循环；凭据绝不落盘 SQLite，会话关闭即回收子进程。
   - **多模态图片输入与截图回传（`promptCapabilities.image: true`）**：支持 ACP `image` 与 `resource(blob)` 图片块（`png`/`jpeg`/`webp`/`gif`，单轮最多 4 张、单张上限 10 MiB），并将宿主 MCP 工具返回的截图自动在下一步 ReAct 粘贴回 Gemini Web（`DataTransfer` 粘贴 + `<input type="file">` 兜底 + 上传 Spinner 等待，零自建 `MediaStore`）。
   - **真实 ACP v1 权限回调（`session/request_permission`）**：严格遵循 ACP v1 嵌套 `RequestPermissionResponse`（`{ outcome: { outcome: 'selected', optionId } }`）、`allow_once` / `allow_always` / `reject_once` 三选项及未折叠软链 `locations` 映射，统一接管写工具、宿主非只读 MCP 工具与页面原生 `remy-confirmation-card-v2` 确认卡片，把写操作审批、软链越界拦截与文件检查点回滚完整交给 T3 Code `clientPolicy.ts` 与 Orca `--approval-mode default|auto-edit|yolo`。详见 [`docs/host-orchestrator-handoff-2026-12-14.md`](docs/host-orchestrator-handoff-2026-12-14.md)。
5. **标准 ACP 会话生命周期与交互扩展（`agentclientprotocol/*`、`anomalyco/opencode`、`google-gemini/gemini-cli` 规范对齐）**：
   - **标准会话压缩（`/compact` + 跨轮 Rollover 记忆）**：融合 `anomalyco/opencode` 五段式结构化摘要模板（`Objective` / `Important Details` / `Work State` / `Next Move` / `Relevant Files`）与 `google-gemini/gemini-cli` 70%/30% 整轮保留比例；在独立临时后台 `Hydrogen` 页签生成摘要（失败时自动回退 SQLite 确定性摘要），关闭旧会话页签并在新页签首轮注入交接上下文；按 `clientCapabilities.session.compaction` 动态发送官方 `compaction_update` / `compaction_summary_chunk`（不支持的宿主自动降级为标准 Markdown 消息块）。
   - **标准会话分叉（`session/fork`）**：声明 `agentCapabilities.sessionCapabilities.fork`，在 SQLite 单事务内克隆已完成任务台账与压缩摘要，同时清空新分支 `conversation_url` / `tab_id` 确保父子会话浏览器页签 100% 物理隔离，并继承宿主当前内存中未落盘的 `mode` / `model`（对齐 `claude-agent-acp#1749`）。
   - **标准表单问答（`elicitation/create`）与计划卡片（`sessionUpdate: "plan"`）**：当宿主声明 `clientCapabilities.elicitation.form` 时动态暴露 `ask_user` 工具（`mode: "form"` JSON Schema 表单弹窗，完整处理 `accept` / `decline` / `cancel`），并通过 `update_plan` 工具向宿主实时同步标准 ACP `plan` 进度列表。

## 目录结构

```text
LICENSE                      MIT 开源许可证
THIRD_PARTY_NOTICES.md       上游开源项目许可证与归属声明
AGENTS.md                    严禁入仓红线清单、并行 Worktree 无损合入与反假绿工程规范（人类与 AI Agent 共用）
CONTRIBUTING.md              开源贡献流程、Git Hook 配置与提交门禁说明
upstreams.lock.json          锁定官方 ACP / OpenCode / Gemini CLI / Krittof / WebCodex / T3 Code / Orca 契约
package.json                 Node >=24.0.0，内置 node:sqlite 与 node:test
.githooks/pre-commit         提交前作者规范与开源隐私/凭证自动门禁
scripts/
  check-open-source-hygiene.mjs  零依赖全仓敏感凭证、本机路径与扩展配置审计器
  build-release.mjs              单仓开箱即用 Release 打包器（全量源码归档 + MV3 扩展 Zip + SHA-256 校验单）
docs/
  host-orchestrator-handoff-2026-12-14.md  T3/Orca 极薄管道线级契约、并行交接与反假绿验证矩阵
extension/                   Chrome MV3 扩展
  manifest.json
  background.js              /ws/extension 长连接 + hydration 唤醒门闩 + gwa-keepalive 保活 + sessionTabs 轮换
  popup.html / popup.js      扩展工具栏连接状态面板与后台自动拉起浏览器开关
  keep-awake.js              MAIN world 后台页面防节流保活
  auto-allow.js              历史自动授权脚本；默认不加载
  content.js                 Gemini 4 模型菜单 + 图片粘贴/上传等待 + 流式提取 + 手动轮次同步
src/
  constants.mjs              常量、18769 端口、/mcp URL 规范化、超时层级与路径解析
  ws-hub.mjs                 零依赖 Node 24 RFC 6455 WebSocket 服务端 (/ws/extension)
  store.mjs                  node:sqlite 多会话并发状态库（含 compaction 摘要与单事务 session/fork）
  builtin-tools.mjs          内置零依赖 Node 24 工作区回退工具、ask_user 表单校验与 update_plan 规范化
  webcodex.mjs               127.0.0.1 WebCodex 自动发现/拉起/多仓库隔离客户端 (cli 投影)
  mcp-stdio.mjs              会话级内存态宿主 Stdio MCP 客户端与图片块提取器
  harness.mjs                并发批处理、24K 弹性预算、五段式会话压缩/70-30 切分、8步/60K 主动换页与权限映射
  browser.mjs                受管独立 Chromium 启动、Chrome 137+ 兼容、纯谓词 PGID 归属校验与静默隐藏
  daemon.mjs                 常驻协调核（多会话并发 Fiber + 10s 闪断恢复 + Compaction/Fork/Elicitation + ReAct 循环）
  acp.mjs                    标准 ACP v1 服务端（Compaction + session/fork + elicitation/create + plan + request_permission）
  host-mcp.mjs               8 工具宿主侧 stdio MCP（Claude Code / Codex 后台调度）
  cli.mjs                    多态 CLI 入口（daemon / launch-browser / setup / acp --approval-mode / status）
test/
  acp-standard-features.test.mjs
  acp-host-mcp.test.mjs
  counterexamples-regression.test.mjs
  extension-dom-engine.test.mjs
  harness-hardening.test.mjs
  mcp-stdio.test.mjs
  ws-multitab.test.mjs
  contracts/
    host-launch-contract.test.mjs
    t3code-contract.test.mjs
    orca-contract.test.mjs
```

## 快速启动

```bash
# 1. 运行全量离线契约与多页签并发测试
npm test

# 2. 启动常驻守护进程（默认监听 127.0.0.1:18769，避开常见本地 18768 端口；未安装 WebCodex 时自动启用内置工具集）
node --no-warnings src/cli.mjs daemon

# 3. 首次拉起受管独立浏览器登录一次 Google 账号（若使用 Google Chrome 137+，在 chrome://extensions 加载一次 extension/ 目录）
node --no-warnings src/cli.mjs launch-browser --show

# 4. 检查本机工具引擎与浏览器扩展 WS 握手就绪状态
node --no-warnings src/cli.mjs status

# 5. 注册到 T3 Code（无损保留已有自定义 Agent 配置并自动备份 settings.json）
node --no-warnings src/cli.mjs setup --t3-dir ~/.t3 --apply

# 6. 构建开箱即用的单仓开源发行包（自动执行开源隐私/凭证门禁并输出至 dist/）
npm run build:release
```

## 常驻与自愈（launchd）

`daemon` 由 LaunchAgent `com.local.gemini-web-acp.daemon` 托管（plist 在
`~/Library/LaunchAgents/`），登录即启动，异常退出自动拉起。`KeepAlive` 只配
`SuccessfulExit=false`，`ThrottleInterval=20`，避免端口占用时形成密集重试。

```bash
launchctl print gui/$UID/com.local.gemini-web-acp.daemon   # 状态与最近退出码
launchctl kickstart -k gui/$UID/com.local.gemini-web-acp.daemon   # 托管下的重启方式
launchctl bootout gui/$UID/com.local.gemini-web-acp.daemon        # 真正停掉（再次 bootstrap 才恢复）
```

托管模式下进程的事件日志在 `~/Library/Logs/gemini-web-acp/daemon.log`。不能沿用
`runtime-data/daemon.log`：该路径在 `~/Desktop`，而 launchd 打开 `StandardOutPath`
时没有 Desktop 的 TCC 授权，会以 `EX_CONFIG (78)` 直接启动失败。手工运行
`daemon` / `restart-daemon` 时仍写 `runtime-data/daemon.log`。

`stop-daemon` 走的是 `/internal/shutdown` 的干净退出，但 launchd 会在节流窗口后
把它重新拉起，因此托管期间请用上面的 `bootout` 停、`kickstart` 重启；`restart-daemon`
会与 launchd 抢同一个端口，托管期间不要使用。
