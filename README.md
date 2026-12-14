# gemini-web-acp

**零 macOS 辅助功能 TCC 掉签、零 Tailnet 依赖、零第三方 npm 包：受管隔离浏览器多页签并发 + `127.0.0.1` WebCodex 本地 MCP 回环引擎 + 标准 ACP v1（T3 Code / Orca / Zed）**。

采用零外部依赖的 Node 24 单核架构，用 **受管独立 Chromium Profile + `/ws/extension` 持久 WebSocket + `/app/<conversationId>` URL 精确路由** 彻底替代单窗口抢焦点的桌面 Accessibility GUI 操控。

## 四源正交融合边界（100% 宽松 MIT / Apache-2.0 协议）

1. **`Krittof/gemini-web-bridge-cli`（MIT）—— 独立浏览器与 DOM / 自动点允许底座**：
   - 独立 `--user-data-dir` 浏览器 Profile（绝不碰日常浏览器）+ `browser.mjs` 三重 PGID 归属校验与 macOS `System Events visible=false` 静默隐藏。
   - 浏览器优先级对齐上游 `start-engine.sh`：优先选用原生支持 `--load-extension` 的 `Microsoft Edge` / `Brave` / `Chromium`；若本机仅安装品牌版 `Google Chrome 137+`（该版本起忽略 `--load-extension`），不注入 `--disable-extensions-except`，首次在独立窗口打开 `chrome://extensions` 开启开发者模式并点击「加载已解压的扩展程序」指向本仓库 `extension/` 目录，即在独立 Profile 内永久生效。
   - `/ws/extension` RFC 6455 持久长连接（替代 ZeroG 的 `350ms` HTTP 轮询）。
   - 页面可见的 Gemini 原生 `remy-confirmation-card-v2` 授权卡片不再盲目自动点击，而是通过 `APPROVAL_REQUEST -> session/request_permission -> APPROVE_CARD / REJECT_CARD`（带卡片 `fingerprint` 一致性校验）交给宿主编排器（T3 Code / Orca）按当前会话权限策略统一裁决。`auto-allow.js` 保留为未启用的历史实现。
   - `extension/content.js`：兼容 Gemini 4 元素周期表模型菜单（自动切 `List view`）、流式未闭合代码块扣留防闪烁与手动轮次增量同步（`/sync`）。
2. **`yyjeqhc/webcodex`（Apache-2.0）—— 唯一本地文件/终端/测试工具后端（零 Tailnet 默认直连 + 按 `cwd` 自动托管）**：
   - **默认 `loopback` 模式（零公网暴露、无需 Tailnet、无需手贴临时 Token、不挑账号地区与界面语言）**：`webcodex.mjs` 对齐 WebCodex v0.5.1 `project_entry_setup.rs` 的确定性状态目录（`~/.local/state/webcodex/projects/personal/<slug>-<sha256(gitRoot)[0..10]>/`），按会话 `cwd` 自动发现（未初始化时自动执行 `webcodex setup`、未启动时自动后台拉起仅监听 `127.0.0.1:<port>` 的 `webcodex run`），读取 `0600` `credentials/project-credential` 并自动注入 `X-WebCodex-MCP-Surface: cli` 与 `X-WebCodex-MCP-Project: agent:<runner>:<project>`（默认绑定项目并暴露 8 个带 `expected_read_revision` 乐观锁与 `observe_jobs` 的原子工具），自动完成多步 ReAct 回填、剥离 `gwa_mcp_call` 信封并向 T3 Code / Orca 实时推送原生 ACP `tool_call` / `tool_call_update` 卡片。工具调用只接受单键严格信封 `{"gwa_mcp_call":{"nonce":"...","calls":[{"tool":"...","arguments":{...}}]}}`，nonce 必须与本轮提示一致，参数由 WebCodex 校验；普通 JSON 代码块始终作为文本显示。
   - **可选 `native` 模式（Google 云端原生 Custom App）**：需要跨端云原生 Function Calling 时，不走不稳定的 Tailnet，直接用 WebCodex 官方内置的 **Cloudflare Named Tunnel（`webcodex environment configure-tunnel --oauth-dcr true`）** 或自有域名 VPS HTTPS 反代，在会话内输入 `/transport native` 请求 `@WebCodex` Chip；原生授权卡片需要用户自行确认。
3. **ZeroG + `MCP-SuperAssistant-G` 核心状态机不变量（零 GPL 代码拷入）**：
   - `sessionTabs` 多页签并发池：仅对「粘贴并点发送（约 1.5 至 2.5 秒）」加短互斥锁，`submitted` 后立即释放让多个会话页签后台并发生成，并每 `2200ms` 在并发生成中的受管页签间轮换 `active: true` 破除 Chromium 后台降频。
   - 首轮 `/app` 跳 `/app/<id>` URL 迁移实时回写 SQLite（`TAB_URL_MIGRATED`），跨线程 `A -> B -> A` 直接按 URL 精确寻址。
   - 分层超时不变量：`toolCall (120s) < wsRpc (133s) < turnTotal (600s)`。
4. **极薄宿主编排管道（T3 Code / Orca 原生能力直通，零重复造轮子）**：
   - **宿主 Stdio MCP 内存桥（`src/mcp-stdio.mjs`）**：在 `session/new`、`session/load`、`session/resume` 中按会话内存态挂载宿主下发的 stdio `mcpServers`（如 T3 Code 的 `delegate_task`、`t3_thread_fork`、`t3_worktree_handoff`、`preview_snapshot`），按 `<server>__<tool>` 注入同一 `gwa_mcp_call` ReAct 循环；凭据绝不落盘 SQLite，会话关闭即回收子进程。
   - **多模态图片输入与截图回传（`promptCapabilities.image: true`）**：支持 ACP `image` 与 `resource(blob)` 图片块（`png`/`jpeg`/`webp`/`gif`，单轮最多 4 张、单张上限 10 MiB），并将宿主 MCP 工具返回的截图自动在下一步 ReAct 粘贴回 Gemini Web（`DataTransfer` 粘贴 + `<input type="file">` 兜底 + 上传 Spinner 等待，零自建 `MediaStore`）。
   - **真实 ACP v1 权限回调（`session/request_permission`）**：严格遵循 ACP v1 嵌套 `RequestPermissionResponse`（`{ outcome: { outcome: 'selected', optionId } }`）、`allow_once` / `allow_always` / `reject_once` 三选项及未折叠软链 `locations` 映射，统一接管 WebCodex 写工具、宿主非只读 MCP 工具与页面原生 `remy-confirmation-card-v2` 确认卡片，把写操作审批、软链越界拦截与文件检查点回滚完整交给 T3 Code `clientPolicy.ts` 与 Orca `--approval-mode default|auto-edit|yolo`。详见 [`docs/host-orchestrator-handoff-2026-12-14.md`](docs/host-orchestrator-handoff-2026-12-14.md)。

## 目录结构

```text
LICENSE                      MIT 开源许可证
THIRD_PARTY_NOTICES.md       上游开源项目许可证与归属声明
AGENTS.md                    严禁入仓红线清单、并行 Worktree 无损合入与反假绿工程规范（人类与 AI Agent 共用）
CONTRIBUTING.md              开源贡献流程、Git Hook 配置与提交门禁说明
upstreams.lock.json          锁定 Krittof / WebCodex / T3 Code / Orca 版本与设计契约
package.json                 Node >=24.0.0，内置 node:sqlite 与 node:test
.githooks/pre-commit         提交前作者规范与开源隐私/凭证自动门禁
scripts/
  check-open-source-hygiene.mjs  零依赖全仓敏感凭证、本机路径与扩展配置审计器
docs/
  host-orchestrator-handoff-2026-12-14.md  T3/Orca 极薄管道线级契约、并行交接与反假绿验证矩阵
extension/                   Chrome MV3 扩展
  manifest.json
  background.js              /ws/extension 长连接 + gwa-keepalive 保活 + sessionTabs 2200ms 轮换
  auto-allow.js              历史自动授权脚本；默认不加载
  content.js                 Gemini 4 模型菜单 + 图片粘贴/上传等待 + 流式提取 + 手动轮次同步
src/
  constants.mjs              常量、18769 端口、/mcp URL 规范化、超时层级与路径解析
  ws-hub.mjs                 零依赖 Node 24 RFC 6455 WebSocket 服务端 (/ws/extension)
  store.mjs                  node:sqlite 多会话并发状态库 (sessionId <-> conversation_url)
  webcodex.mjs               127.0.0.1 WebCodex 自动发现/拉起/多仓库隔离客户端 (cli 投影)
  mcp-stdio.mjs              会话级内存态宿主 Stdio MCP 客户端与图片块提取器
  harness.mjs                只读并发批处理、24K 弹性预算、空转/死循环熔断、8步/60K 主动换页与权限元数据映射
  browser.mjs                受管独立 Chromium 启动、Chrome 137+ 兼容、纯谓词 PGID 归属校验与静默隐藏
  daemon.mjs                 常驻协调核（多会话并发 Fiber + 10s 闪断恢复 + Loopback/Host MCP ReAct 循环）
  acp.mjs                    标准 ACP v1 服务端（图片多模态 + 宿主 MCP + 嵌套 request_permission）
  host-mcp.mjs               8 工具宿主侧 stdio MCP（Claude Code / Codex 后台调度）
  cli.mjs                    多态 CLI 入口（daemon / launch-browser / setup / acp --approval-mode / status）
test/
  acp-host-mcp.test.mjs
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

# 2. 启动常驻守护进程（默认监听 127.0.0.1:18769，避开常见本地 18768 端口；本机 WebCodex 按会话 cwd 自动拉起在 127.0.0.1）
node --no-warnings src/cli.mjs daemon

# 3. 首次拉起受管独立浏览器登录一次 Google 账号（若使用 Google Chrome 137+，在 chrome://extensions 加载一次 extension/ 目录）
node --no-warnings src/cli.mjs launch-browser --show

# 4. 检查本机 WebCodex (127.0.0.1) 与浏览器扩展 WS 握手就绪状态
node --no-warnings src/cli.mjs status

# 5. 注册到 T3 Code（无损保留已有自定义 Agent 配置并自动备份 settings.json）
node --no-warnings src/cli.mjs setup --t3-dir ~/.t3 --apply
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
