# gemini-web-acp

**零 macOS 辅助功能 TCC 掉签、零 Tailnet 依赖、零第三方 npm 包：受管隔离浏览器多页签并发 + `127.0.0.1` WebCodex（推荐）/ 内置 Node 24 双引擎本地工作区 + 标准 ACP v1（首选 T3 Code）**。

采用零外部依赖的 Node 24 单核架构，用 **受管独立 Chromium Profile + `/ws/extension` 持久 WebSocket + `/app/<conversationId>` URL 精确路由** 彻底替代单窗口抢焦点的桌面 Accessibility GUI 操控。

## Release 快速上手（普通用户双轨安装）

**首选推荐组合：T3 Code（ACP 宿主）+ WebCodex（本地工作区引擎）**。

从 GitHub Releases 下载 `gemini-web-acp-v0.4.0.tar.gz` 与 `SHA256SUMS.txt` 即可开箱使用（前置要求：**Node.js >= 24** + 任意 Chromium 系浏览器）。**零第三方 npm 依赖，无需 `npm install`**；未安装 `webcodex` 时会自动回退到内置 Node 24 工作区工具集（4 工具），**但强烈推荐安装 [`webcodex`](https://github.com/yyjeqhc/webcodex)** 以解锁 8 工具异步长任务托管（`observe_jobs` / `stop_job`）与多仓库隔离；守护进程默认采用 `acp-autospawn` 按需后台拉起，无需预配常驻服务。

### 方式 A：让 AI 帮你装（推荐，复制提示词给 Claude Code / Codex / Cursor 等任意 AI）

将下面这段提示词直接发给你手头已有的 AI 编程助手，它会自动完成校验、解压与宿主注册，并在唯一需要人工登录浏览器的步骤停下来等你：

```text
请帮我安装并配置 gemini-web-acp（Release 包位于当前目录或 ~/Downloads 下的 gemini-web-acp-v0.4.0.tar.gz）：
1. 检查本机 node -v >= 24；如有 SHA256SUMS.txt，先做 SHA-256 校验。
2. 将压缩包解压到 ~/.local/share/gemini-web-acp（避免放在 ~/Desktop 或 ~/Documents 触发 macOS TCC 限制）。
3. 执行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs setup --t3-dir ~/.t3 --apply 注册到 T3 Code（无损备份原 settings.json）。
4. 执行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs launch-browser --show 拉起独立受管浏览器，然后停下来提醒我手动登录一次 Google 账号（若弹出的是品牌版 Google Chrome，请同时提醒我在 chrome://extensions 开启开发者模式并加载 ~/.local/share/gemini-web-acp/extension 目录）。
5. 等我确认登录并加载扩展完成后，运行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs status 验证 ws.online=true 与浏览器状态，并告诉我是否需要进一步升级 WebCodex 或配置 macOS launchd 常驻。
```

> **进阶自举**：最小闭环跑通后，你也可以直接在 T3 Code 里通过 `gemini-web-acp` 自己继续补装 `webcodex`、生成并加载 macOS `launchd` plist 或调整环境变量。若后续通过 ACP 自我升级版本，请先将新版解压到独立目录再原子替换，并在本轮回复结束后再执行 `restart-daemon`（避免旧守护进程退出直接切断当前对话；若 `extension/` 有更新，仍需在 `chrome://extensions` 点一次刷新）。

### 方式 B：一键脚本安装 + 交互式向导（推荐手动用户）

```bash
# 1. 从本地 Release 包（或 --repo OWNER/REPO）一键校验并安装到 ~/.local/share/gemini-web-acp
#    同时在 ~/.local/bin/gemini-web-acp 生成锁定 Node 24 的启动脚本（免疫 macOS GUI 找不到 nvm PATH）
sh scripts/install.sh --from-tarball ./gemini-web-acp-v0.4.0.tar.gz --checksums ./SHA256SUMS.txt

# 2. 一键完成引导：Node 24 检查 → 可选自动下载官方 Chrome for Testing（免手动加载扩展）→ 注册 T3 Code → 弹窗登录
gemini-web-acp init

# 3. 随时自检环境与连接状态
gemini-web-acp doctor
```

### 首选宿主 T3 Code 手动配置参考

运行 `node --no-warnings src/cli.mjs setup --t3-dir ~/.t3 --apply` 会自动无损写入并备份 `~/.t3/userdata/settings.json`。如需手动核对或配置，可在 `providers` 下加入：

```json
"gemini-web-acp": {
  "driver": "acpRegistry",
  "displayName": "Gemini Web (Multi-Tab + WebCodex)",
  "enabled": true,
  "config": {
    "source": "local",
    "commandPath": "/Users/example/.local/share/gemini-web-acp/src/cli.mjs",
    "commandArgs": ["acp"],
    "authMethodId": "",
    "distribution": "auto",
    "customModels": []
  }
}
```

**推荐搭配与全链路自动发现（详见下方章节）**：
- **推荐安装 `webcodex`**：本机安装 `webcodex` 后会自动从内置 4 工具升级为 8 工具引擎（支持 `observe_jobs` / `stop_job` 异步长任务托管、多仓库隔离与 `read_tool_manifest` 动态工具发现）。
- **默认 `/transport auto` 零开销双模（对齐 `v0.3.0` 开箱即用 + 原生 Cloud MCP 自动切流）**：未配置隧道或未绑定 Cloud MCP 时，默认 `auto` 在内存态 **0ms 直通 `127.0.0.1` WebCodex（或内置回退工具）**，不执行任何外部子进程探测；需要云原生工具调用时执行 `gemini-web-acp tunnel up --copy-secret` 开启物理隔离在 `127.0.0.1:18770`（零 `/internal/*` 与 `/ws/extension` 暴露）的 Tailscale Funnel，在 Gemini 设置 -> 关联应用 -> Cloud MCP 填入输出的 `/mcp` 地址（自动识别名称 `Gemini Web Acp Native Mcp`）并用剪贴板密码完成单次 OAuth 2.1 PKCE 授权后，网关仅落盘 SHA-256 令牌哈希摘要（`0600` `native-mcp-oauth.json`，零明文 Token），跨重启持久有效，在线自动走原生 MCP、离线自动回退本地回环。
- **首调 `Auto-Bootstrap` 与 `/pull` 既有对话接力**：首轮自动剥离宿主 ~7.5 KB 静态模板并在首次调用本地工具时单次注入 `<= 1,200` 字符工作区摘要与规则索引；在 T3 Code 输入 `/pull list`、`/pull current` 或 `/pull <标题或ID>` 即可将网页已打开页签、侧边栏历史或 `Gemini.app` 已有对话导入当前会话继续协作。
- **macOS 官方 `Gemini.app` 自动发现与按需编译**：在装有 `/Applications/Gemini.app` 的 Mac 上，`gemini-web-acp init` 与 `setup --t3-dir ~/.t3 --apply` 会自动在 T3 Code 同时注册 `Gemini Web`（`acp`）与 `Gemini App`（`mac-acp`，可用 `--without-mac-app` 关闭），首次调用 AX 时自动按需编译签名 `~/Applications/GeminiMacAppAX.app`（执行 `gemini-web-acp authorize-ax` 授权一次辅助功能即可），并直接输出展开后的绝对路径 `<launcherPath> mcp-shim`（切勿在 `Gemini.app` 本地 MCP 命令框填写 `~/`；`mcp-shim` 会按需自动拉起 `mac-daemon` 并动态聚合 `cua_repl` 与 T3 当前会话 `mcpServers`）。
- **升级开机常驻**：参考下方「可选系统级常驻与崩溃自愈（macOS `launchd`）」加载 LaunchAgent。
- **自定义运行参数**：在 `launchd` plist 的 `EnvironmentVariables` 或启动环境中配置下方「运行时与五段式换页调优配置」与「安全护栏与保留回退开关」。

## 平台支持矩阵

| 平台 | 支持状态 | 说明 |
|---|---|---|
| **macOS** | **完整支持（Web + 官方 `Gemini.app` 双后端）** | Web 端受管浏览器无抢焦后台并发 + macOS 官方 `Gemini.app`（`GeminiMacAppAX.app` + Connected Folders + `mcp-shim` CUA/T3 MCP 动态聚合）均单仓内置。 |
| **Linux** | **实验性支持（Web 后端 CI 通过）** | `ubuntu-latest` 全量测试与打包通过；自动探测 `PATH` 中的 `chromium` / `chromium-browser` / `brave-browser` / `microsoft-edge` / Playwright CfT / `google-chrome`，也可用 `GEMINI_WEB_ACP_BROWSER_BIN` 指定浏览器路径；支持 `systemd` `INVOCATION_ID` 自动识别。 |
| **Windows** | **暂未原生适配** | 核心 Node 24 协议与内置 `run_shell` 已含 `cmd.exe` 分支，但 `src/browser.mjs` 的进程归属校验仍依赖 Unix `ps` 命令且未覆盖 Windows 浏览器路径与 CI 矩阵。 |

## 五层正交融合架构（100% 宽松 MIT / Apache-2.0 协议）

完整模块级来源追踪、延后项与已删死代码账本见 [`DESIGN.md`](DESIGN.md)。

1. **`Krittof/gemini-web-bridge-cli`（MIT）—— 独立浏览器与 DOM 底座（全量内化为 Node 24 + MV3 JS）**：
   - 独立 `--user-data-dir` 浏览器 Profile（绝不碰日常浏览器）+ C++ 引擎层 `--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling` 防遮挡冻结/降频 + `browser.mjs` 三重 PGID 归属校验与 macOS `open -g -n` 无抢焦后台窗口启动（零 `MAIN` world `Document.prototype` 篡改）。
   - 浏览器优先级对齐上游 `start-engine.sh`：优先选用原生支持 `--load-extension` 的 `Chrome for Testing` / `Microsoft Edge` / `Brave` / `Chromium`；若本机仅安装品牌版 `Google Chrome`（忽略 `--load-extension`），不注入 `--disable-extensions-except`，首次在独立窗口打开 `chrome://extensions` 开启开发者模式并点击「加载已解压的扩展程序」指向本仓库 `extension/` 目录，即可在独立 Profile 内使用。
   - `/ws/extension` RFC 6455 持久长连接（替代高频 HTTP 轮询），在 MV3 Service Worker 冷唤醒时以 `ensurePoolHydrated()` 门闩保护 `sessionTabs` 与重连期生命周期帧缓存，并通过 `ISOLATED` world `GWA_TICK_TURN` IPC 心跳驱动后台或最小化页签的流式进度检查。
   - 页面可见的 Gemini 原生 `remy-confirmation-card-v2` 授权卡片默认采用人工聚焦确认（`FOCUS_TAB` + `focusManagedWindow` 唤出对应页签由用户真实点击，杜绝宿主 `full-access` 模式静默代点 Google 原生安全确认卡；如需恢复宿主 `session/request_permission` 代理点击，可显式设置 `GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1`）。
   - `extension/content.js`：兼容中英文 Gemini 4 元素周期表模型菜单（自动切 `List view` / `列表视图`、剥离原子序数前缀、家族级零弹窗匹配与切换后回读校验）、中英文 5 小时/周限额解析（区分 `已使用` 与 `剩余`）、流式未闭合代码块扣留防闪烁与手动轮次增量同步（`/sync`）。
2. **`yyjeqhc/webcodex`（Apache-2.0）+ 内置零依赖 Node 24 本地工具回退（`src/builtin-tools.mjs`）—— 开箱即用双引擎工作区后端**：
   - **单仓开箱即用回退（零外部 CLI 强依赖）**：本机未安装 `webcodex` 时，自动回退到内置 Node 24 零依赖工作区工具集（`read_files`、`search_project_texts`、`edit_project_files` 带 `sha256:<hex>` `expected_read_revision` 乐观锁与 `realpathSync` 根目录边界隔离、`run_shell`），解压即可直接用于读写代码与跑单测。
   - **默认 `loopback` WebCodex 引擎（已安装 `webcodex` 时自动接管）**：`webcodex.mjs` 对齐 WebCodex v0.5.1 `project_entry_setup.rs` 的确定性状态目录（`~/.local/state/webcodex/projects/personal/<slug>-<sha256(gitRoot)[0..10]>/`），按会话 `cwd` 自动发现（未初始化时自动执行 `webcodex setup`、未启动时自动后台拉起仅监听 `127.0.0.1:<port>` 的 `webcodex run`），读取 `0600` `credentials/project-credential` 并自动注入 `X-WebCodex-MCP-Surface: cli` 与 `X-WebCodex-MCP-Project: agent:<runner>:<project>`（暴露 8 个带 `expected_read_revision` 乐观锁与 `observe_jobs` 的原子工具），自动完成多步 ReAct 回填、剥离 `gwa_mcp_call` 信封并向 T3 Code 等标准 ACP 宿主实时推送原生 `tool_call` / `tool_call_update` 卡片。工具调用只接受匹配本步底部锚定 8 位 `nonce` 的单键严格信封 `{"gwa_mcp_call":{"nonce":"...","calls":[{"tool":"...","arguments":{...}}]}}`（采用 CommonMark §4.5 行首锚定围栏、非围栏平衡 JSON 扫描与左到右因果纠错折叠：后序合法块自动覆盖前序废弃草稿，后序坏块严格 Fail-Closed，普通 JSON 代码块始终原样显示）。
   - **可选 `native` 模式（Google 云端原生 Custom App）**：需要跨端云原生 Function Calling 时，不走不稳定的 Tailnet，直接用 WebCodex 官方内置的 **Cloudflare Named Tunnel（`webcodex environment configure-tunnel --oauth-dcr true`）** 或自有域名 VPS HTTPS 反代，在会话内输入 `/transport native` 请求 `@WebCodex` Chip；原生授权卡片由用户或宿主策略明确确认。
3. **ZeroG + `MCP-SuperAssistant-G` 核心状态机不变量（零 GPL 代码拷入）**：
   - `sessionTabs` 多页签并发池：仅对「粘贴并点发送（约 1.5 至 2.5 秒）」加短互斥锁，`submitted` 后立即释放让多个会话页签后台并发生成，并每 `2200ms` 在并发生成中的受管页签间轮换 `active: true` 破除 Chromium 后台降频。
   - 首轮 `/app` 跳 `/app/<id>` URL 迁移实时回写 SQLite（`TAB_URL_MIGRATED`，含 MV3 重启跨周期 `allowUrlMigration` 持久化），跨线程 `A -> B -> A` 直接按 URL 精确寻址。
   - 分层超时不变量：`toolCall (120s) < wsRpc (133s) < turnTotal (600s)`。
4. **极薄宿主编排管道（T3 Code 等 ACP 宿主原生能力直通，零重复造轮子）**：
   - **宿主 Stdio MCP 内存桥（`src/mcp-stdio.mjs`）**：在 `session/new`、`session/load`、`session/resume` 中按会话内存态挂载宿主下发的 stdio `mcpServers`（如 T3 Code 的 `t3_worktree_status`、`t3_thread_fork`、`t3_worktree_handoff`、`preview_snapshot`），保留 MCP `2025-06-18` `ToolAnnotations` 并按 `<server>__<tool>` 注入同一 `gwa_mcp_call` ReAct 循环；凭据绝不落盘 SQLite，会话关闭即回收子进程。
   - **多模态图片输入与截图回传（`promptCapabilities.image: true`）**：支持 ACP `image` 与 `resource(blob)` 图片块（`png`/`jpeg`/`webp`/`gif`，单轮最多 4 张、单张上限 10 MiB），并将宿主 MCP 工具返回的截图自动在下一步 ReAct 粘贴回 Gemini Web（`DataTransfer` 粘贴 + `<input type="file">` 兜底 + 上传 Spinner 等待，零自建 `MediaStore`）。
   - **细粒度 ACP v1 权限回调（`session/request_permission`）与软链安全根目录隔离**：严格遵循 ACP v1 嵌套 `RequestPermissionResponse`（`{ outcome: { outcome: 'selected', optionId } }`）、未折叠软链 `locations` 映射及 `realpathSync.native` 根目录包含校验；`allow-always`（`Allow for session`）按安全 Shell 子命令（如 `cmd:git:status`、`cmd:npm:test`，拒绝管道/元字符/解释器与危险二进制）及工作区根目录内纯 `edit` 细粒度缓存，且 `--approval-mode auto-edit` 强制拦截 `delete` / `move` 与越界路径。详见 [`docs/host-orchestrator-handoff-2026-12-14.md`](docs/host-orchestrator-handoff-2026-12-14.md)。
5. **标准 ACP 会话生命周期与交互扩展（`agentclientprotocol/*`、`anomalyco/opencode`、`google-gemini/gemini-cli` 规范对齐）**：
   - **标准会话压缩（`/compact` + 跨轮五段式无损换页）**：融合 `anomalyco/opencode` 五段式结构化摘要模板（`Objective` / `Important Details` / `Work State` / `Next Move` / `Relevant Files`）与 `google-gemini/gemini-cli` 70%/30% 整轮保留比例；自动剥离宿主注入的静态大体量 XML 包装并在同页第 2 轮起折叠重复宿主说明（降低 >90% 粘贴体积），在达到单页 `10` 步 / `90K` 字符换页阈值时以五段式锚定状态无损接力（零 `.slice()` 静默截断，触达 `GEMINI_WEB_ACP_MAX_REACT_STEPS` 时自动执行无工具最终汇总步）；`/compact` 在独立临时后台 `Hydrogen` 页签生成摘要（失败时回退 SQLite 确定性摘要），并按 `clientCapabilities.session.compaction` 动态发送官方 `compaction_update` / `compaction_summary_chunk`。
   - **标准会话分叉（`session/fork`）**：声明 `agentCapabilities.sessionCapabilities.fork`，在 SQLite 单事务内克隆已完成任务台账与压缩摘要，同时清空新分支 `conversation_url` / `tab_id` 确保父子会话浏览器页签 100% 物理隔离，并继承宿主当前内存中未落盘的 `mode` / `model`（对齐 `claude-agent-acp#1749`）。
   - **标准表单问答（`elicitation/create`）与计划卡片（`sessionUpdate: "plan"`）**：当宿主声明 `clientCapabilities.elicitation.form` 时动态暴露 `ask_user` 工具（`mode: "form"` JSON Schema 表单弹窗，完整处理 `accept` / `decline` / `cancel`），并通过 `update_plan` 工具向宿主实时同步标准 ACP `plan` 进度列表。

## Supported Surface（支持面与验证分级声明）

为保持与 [`docs/compatibility-evidence-correction-2026-12-13.md`](docs/compatibility-evidence-correction-2026-12-13.md) 一致的工程证据标准，本仓库按验证强度分级声明支持面：

- **已实机验证（Live-Verified）**：
  - 受管独立 Chromium Profile（`Chrome for Testing` 自动加载与品牌版 `Google Chrome` 手动 Load Unpacked）与 `/ws/extension` 持久 WebSocket 握手；
  - 中文 Gemini 4 元素周期表模型菜单探测（`/internal/models` 在 `task` 与 `chat` 模式下解析出 `4 Hydrogen` / `4 Neon` / `4 Carbon` 及 `自动` 档位）与真实页面模型切换（`Neon -> Hydrogen`）；
  - 官方用量限额直达探测（`/internal/quota` 后台直连 `https://gemini.google.com/usage`、空闲窗口内静默解限流与原活动页签恢复，实机解析出中文 5 小时与每周已用/剩余百分比及重置时间并在探测后自动回收临时页签）；
  - `scripts/journeys/t3-journey.mjs --real` 真实 ACP stdio 子进程双轮会话旅程：首轮 `/app -> /app/<conversation-id>` URL 迁移、独立 SQLite `turns: 1 -> 2` 状态回写校验、次轮同 URL 跨轮随机标签召回、`session/close` 与测试页签自动回收；
  - `launchd` 常驻守护进程、本机 `127.0.0.1` WebCodex 8 工具连接探针、执行位补齐与软链 CLI 入口解析；
  - T3 Code ACP v1 协议代际协商（`protocolVersion: 1`）与多模型列表动态探测。
- **离线契约、VM DOM 与多进程替身验证（Contract & Fixture Verified —— 提供 `--real` 旅程供真机复核）**：
  - 英文及小数百分比配额文案分支、`/app` 设置菜单回退路径与模型家族零弹窗快路径；
  - 多会话 `2200ms` 页签轮换、MV3 `hydrationPromise` 冷唤醒恢复（`GWA-CE-003`）、`/compact` 临时页签压缩换页、`session/fork` 物理页签隔离、`elicitation/create` 表单问答、多模态图片粘贴回传与原生 `remy-confirmation-card-v2` 默认人工聚焦接管（及可选宿主审批点击）；
  - `eof` / `broken-pipe` / `session/close` 断连取消与从 T3 Code 图形界面直接发起的完整多步工具回合（可通过下方 `scripts/journeys/*.mjs --real` 在已登录浏览器上单次复核）。
- **明确不声称支持（Explicitly Not Claimed）**：
  - 不提取或复用日常浏览器的 Cookie、Keychain 登录态或非公开 Google 内部 API / Antigravity 凭据；
  - 不支持音频提示块（`promptCapabilities.audio: false`）；
  - 不支持同一会话产生轮次后在 `Task/Plan` 与 `Chat` 模式间强行切换，也不声称可按历史中间 `cursorId` 截断 Gemini Web 云端上下文（`session/fork` 通过新开空白页签并注入本地 SQLite 台账交接摘要实现分支隔离）；
  - 绝不提供绕过宿主授权策略静默盲点 Google 原生未知安全确认弹窗的自动点击器。

## 目录结构

```text
LICENSE                      MIT 开源许可证
THIRD_PARTY_NOTICES.md       上游开源项目许可证与归属声明
DESIGN.md                    模块级出处追踪矩阵、明确延后清单与已删除无调用项账本
AGENTS.md                    严禁入仓红线清单、并行 Worktree 无损合入与反假绿工程规范（人类与 AI Agent 共用）
CONTRIBUTING.md              开源贡献流程、Git Hook 配置与提交门禁说明
upstreams.lock.json          锁定官方 ACP / OpenCode / Gemini CLI / Krittof / WebCodex / T3 Code / Orca 契约
package.json                 Node >=24.0.0，内置 node:sqlite 与 node:test
.githooks/pre-commit         提交前作者规范与开源隐私/凭证自动门禁
.github/workflows/
  ci.yml                     Ubuntu Node 24 测试、开源门禁与打包干跑（macOS 发版前本地 npm test 补验）
  release.yml                v* Tag 四处版本一致性锁、归档反扫与 GitHub Release 自动发布
scripts/
  install.sh                     通用 POSIX 一键安装器（SHA-256 校验、避开 macOS TCC 目录、生成 Node 24 锁定启动器）
  check-open-source-hygiene.mjs  零依赖全仓敏感凭证、本机路径与扩展配置审计器
  build-release.mjs              单仓开箱即用 Release 打包器（全量源码归档 + MV3 扩展 Zip + SHA-256 校验单）
  journeys/
    disconnect-journey.mjs       显式 --fixture / --real 门控的 eof / broken-pipe / session/close 断连取消旅程
    t3-journey.mjs               显式 --fixture / --real 门控的双轮会话记忆、模型探针与隔离 T3 端到端旅程
docs/
  compatibility-evidence-correction-2026-12-13.md  实机验证证据边界勘误
  host-orchestrator-handoff-2026-12-14.md          T3/Orca 极薄管道线级契约与反假绿验证矩阵
extension/                   Chrome MV3 扩展（100% ISOLATED world，零 MAIN world 原型注入）
  manifest.json
  background.js              /ws/extension 长连接 + hydration 唤醒门闩 + GWA_TICK_TURN IPC 保活 + sessionTabs 轮换
  popup.html / popup.js      扩展工具栏连接状态面板与后台自动拉起浏览器开关
  content.js                 中英文周期表模型菜单 + 图片粘贴 + 流式提取 + 中英文配额解析 + 手动轮次同步
swift/
  GeminiMacAppAX.swift       macOS 官方 Gemini.app 原生 Accessibility / Connected Folders / 对话拉取辅助引擎
  Info.plist / build.sh      ~/Applications/GeminiMacAppAX.app 自动编译与本地签名脚本
src/
  constants.mjs              常量、三隔离端口（18769 Web / 18770 Native MCP / 18768 Mac App）、超时层级与路径解析
  auto-bootstrap.mjs         首调工作区摘要（<=1200 字符）与 AGENTS.md/CLAUDE.md 规则索引单次注入跟踪器
  native-mcp-gateway.mjs     物理隔离 18770 端口的 OAuth 2.1 PKCE S256 + SHA-256 无明文持久化 Streamable HTTP /mcp 网关
  tailscale-funnel.mjs       Tailscale Funnel 自动状态探测、账号匹配提示与公网 HTTPS 隧道向导
  mac-app/                   单仓统一 macOS 官方 Gemini.app 垂直切片（ax / coordinator / daemon / mcp-shim / acp / store / install）
  ws-hub.mjs                 零依赖 Node 24 RFC 6455 WebSocket 服务端 (/ws/extension)
  store.mjs                  node:sqlite 多会话并发状态库（含 /pull 导入、compaction 摘要、session/fork 与本地用量账本）
  builtin-tools.mjs          内置零依赖 Node 24 工作区回退工具、ask_user 表单校验与 update_plan 规范化
  json-recovery.mjs          零依赖三段式工具 JSON 恢复引擎（Tier A/B/C 分级策略 + 精确 line:col/JSONPath/代码框诊断器）
  webcodex.mjs               127.0.0.1 WebCodex 自动发现/拉起/多仓库隔离 + CommonMark 行首围栏与中途 nonce 纠错恢复
  mcp-stdio.mjs              会话级内存态宿主 Stdio MCP 客户端与图片块提取器
  harness.mjs                并发批处理、24K 弹性预算、首轮静态模板裁剪、五段式换页 10步/90K 与权限映射
  browser.mjs                受管独立 Chromium 启动、C++ 防遮挡冻结参数、纯谓词 PGID 归属校验与 open -g -n 后台拉起
  daemon.mjs                 常驻协调核（auto 零开销双模 + 快速健康探针 + 多会话并发 Fiber + openWorld HITL + 限额熔断）
  acp.mjs                    标准 ACP v1 服务端（/pull + /compact + session/fork + elicitation/create + plan + EPIPE 收敛）
  host-mcp.mjs               默认 5 工具只读观测 stdio MCP（--full 或环境变量可回退 9 工具）
  onboarding.mjs             零依赖开箱引导（Node 24 预检、锁定启动器、CfT 下载器、Gemini.app 自动探测与 doctor 诊断）
  cli.mjs                    统一多态 CLI 入口（init / doctor / tunnel / acp / mac-acp / mcp-shim / daemon / setup / status）
test/
  onboarding.test.mjs
  acp-standard-features.test.mjs
  acp-host-mcp.test.mjs
  cross-repo-hardening.test.mjs
  counterexamples-regression.test.mjs
  extension-dom-engine.test.mjs
  harness-hardening.test.mjs
  json-recovery.test.mjs
  mcp-stdio.test.mjs
  ws-multitab.test.mjs
  contracts/
    host-launch-contract.test.mjs
    open-source-hygiene.test.mjs
    orca-contract.test.mjs
    release-workflow-contract.test.mjs
    t3code-contract.test.mjs
```

## 快速启动与端到端旅程

```bash
# 1. 运行全量离线契约、DOM 引擎与多页签并发测试
npm test

# 2. 运行隔离替身端到端断连与会话旅程（不触碰真机端口与浏览器）
npm run test:journeys

# 3. 启动常驻守护进程（默认监听 127.0.0.1:18769；未安装 WebCodex 时自动启用内置工具集）
node --no-warnings src/cli.mjs daemon

# 4. 首次拉起受管独立浏览器登录一次 Google 账号（若使用品牌版 Google Chrome，在 chrome://extensions 加载一次 extension/ 目录）
node --no-warnings src/cli.mjs launch-browser --show

# 5. 检查本机工具引擎与浏览器扩展 WS 握手就绪状态（修改扩展代码后请在 chrome://extensions 点一次刷新）
node --no-warnings src/cli.mjs status

# 6. 在已登录且空闲的真机环境执行单次 Guarded 旅程（拆分提交验收与完成验收，绝不盲重试）
node --no-warnings scripts/journeys/disconnect-journey.mjs --real close
node --no-warnings scripts/journeys/t3-journey.mjs --real

# 7. 注册到 T3 Code（无损保留已有自定义 Agent 配置并自动备份 settings.json）
node --no-warnings src/cli.mjs setup --t3-dir ~/.t3 --apply

# 8. 构建开箱即用的单仓开源发行包（自动执行开源隐私/凭证与四处版本号锁门禁并输出至 dist/）
npm run build:release
```

## 守护进程托管模式（Release 三态契约）

`gemini-web-acp` 守护进程默认监听 `127.0.0.1:18769`，并做单实例互斥保护（若同端口已运行本服务，重复启动会安全退出而不会损坏 SQLite WAL）。可通过 `node src/cli.mjs status` 或会话内 `/health` 查看当前实例的 `hostingMode` 字段，精确区分以下三种托管形态：

### 1. 默认开箱即用：按需自动拉起（`hostingMode: "acp-autospawn"`，零配置 / 跨平台）

- **Release 发行包开箱默认形态，无需预装 `launchd` 或手动常开终端**。
- 当 T3 Code（`gemini-web-acp acp`）等 ACP 宿主发起请求且 `127.0.0.1:18769` 尚未监听时，`createDaemonBackend` 会自动单次合并拉起后台 `daemon` 进程，并将结构化日志写入 `<GEMINI_WEB_ACP_DIR>/daemon.log`（默认 `<install-dir>/runtime-data/daemon.log`）。

### 2. 手动 CLI 启停（`hostingMode: "cli-foreground"` / `"cli-detached"`）

- `node src/cli.mjs daemon`：前台运行（调试排障用，`cli-foreground`）。
- `node src/cli.mjs restart-daemon`：优雅请求 `/internal/shutdown` 排空旧实例并重启后台守护进程。
  - **与 `launchd` 零抢端口协同**：在 macOS 上，`restart-daemon` 会自动探测 `launchctl print gui/$UID/<label>`。若检测到本机已加载 LaunchAgent，排空旧端口后**自动移交 `launchctl kickstart -k` 重启（保持 `hostingMode: "launchd"`）**，绝不会私自拉起脱管孤儿进程抢占 `launchd` 端口；仅在未注册 LaunchAgent（或显式传入 `--standalone`）时才以 `cli-detached` 模式后台启动。
- `node src/cli.mjs stop-daemon`：通过 `/internal/shutdown` 干净退出当前实例（退出码 `0`）；若本机已注册 LaunchAgent，输出会明确提示如需彻底卸载登录自启请执行 `launchctl bootout`。

### 3. 可选系统级常驻与崩溃自愈（macOS `launchd`，`hostingMode: "launchd"`）

需要开机登录即就绪、意外非零退出自动拉起的 macOS 用户，可将以下模板保存为 `~/Library/LaunchAgents/com.local.gemini-web-acp.daemon.plist`（将 `/Users/example/.local/share/gemini-web-acp` 与 Node 24 路径替换为本机实际路径）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.local.gemini-web-acp.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>--no-warnings</string>
    <string>/Users/example/.local/share/gemini-web-acp/src/cli.mjs</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>20</integer>
  <key>StandardOutPath</key>
  <string>/Users/example/Library/Logs/gemini-web-acp/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/example/Library/Logs/gemini-web-acp/daemon.log</string>
</dict>
</plist>
```

```bash
mkdir -p ~/Library/Logs/gemini-web-acp
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.local.gemini-web-acp.daemon.plist
launchctl print gui/$UID/com.local.gemini-web-acp.daemon       # 查看运行态与最近退出码
node src/cli.mjs restart-daemon                                # 自动协同 kickstart -k 重启
launchctl bootout gui/$UID/com.local.gemini-web-acp.daemon     # 彻底停用并卸载托管
```

**macOS TCC 路径注意事项**：
- **推荐安装目录**：建议将 Release 发行包解压至 `~/.local/share/gemini-web-acp` 或 `~/opt/gemini-web-acp` 等非 TCC 保护目录。
- **桌面/文稿目录限制**：若代码位于 `~/Desktop`、`~/Documents` 或 `~/Downloads`，macOS `launchd` 在无额外 Full Disk Access 授权时无法打开这些目录下的 `StandardOutPath`（会直接报 `EX_CONFIG (78)` 启动失败），因此 plist 中的日志路径务必指向 `~/Library/Logs/gemini-web-acp/daemon.log`。
- **`SuccessfulExit: false` 语义**：正常执行 `stop-daemon`（退出码 `0`）不会触发 `launchd` 死循环重拉；仅当进程崩溃（非零退出码）时才在 `20s` 节流窗口后自动自愈拉起。

## 运行时与五段式换页调优配置

| 环境变量 | 默认值 | 作用说明 |
|---|---|---|
| `GEMINI_WEB_ACP_PORT` | `18769` | Web 守护进程本地 HTTP/SSE 与 `/ws/extension` 监听端口 |
| `GEMINI_WEB_ACP_TOOL_TRANSPORT` | `auto` | 默认工具传输模式：`auto`（未绑定 Cloud MCP 或隧道离线时 0ms 直通 `loopback`，单次绑定且隧道在线时自动走 `native`）、`loopback`、`native`、`none` |
| `GEMINI_WEB_ACP_NATIVE_MCP_PORT` | `18770` | 物理隔离的 OAuth 2.1 Streamable HTTP `/mcp` 网关监听端口（零 `/internal/*` 路由） |
| `GEMINI_WEB_ACP_NATIVE_CHIP` | `Gemini Web Acp Native Mcp` | `native` 模式下首轮自动激活的 Cloud MCP `@` 应用名称（默认对齐 `serverInfo.name` 自动派生名） |
| `GEMINI_WEB_ACP_PUBLIC_MCP_URL` | 空（自动读 Funnel） | 自定义公网 HTTPS `/mcp` 端点（不使用 Tailscale Funnel 时可指向 Cloudflare Tunnel 等 HTTPS 反代） |
| `GEMINI_WEB_ACP_MAC_PORT` | `18768` | macOS 官方 `Gemini.app` 本地守护进程与 `mcp-shim` 监听端口 |
| `GEMINI_WEB_ACP_DIR` | `<repo>/runtime-data` | SQLite 台账、`0600` 令牌、SHA-256 OAuth 哈希状态与受管浏览器独立 Profile 存储根目录 |
| `GEMINI_WEB_ACP_MAX_REACT_STEPS` | `16` | 单轮用户提问允许的最大本地工具往返步数（触顶时自动撤除 `nonce` 执行最后一次强制汇总步） |
| `GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_STEPS` | `10` | 单个网页标签页触发五段式主动压缩换页的步数阈值（`0` 表示仅按字符阈值或网页报错换页） |
| `GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_CHARS` | `90000` | 单个网页标签页累计往返字符触发五段式主动换页的阈值 |
| `GEMINI_WEB_ACP_MAX_CONTEXT_ROLLOVERS` | `3` | 单轮任务内允许的最大自动换页接力次数 |
| `GEMINI_WEB_ACP_LAUNCHD_LABEL` | `com.local.gemini-web-acp.daemon` | `status` 与 `restart-daemon` 识别的 macOS LaunchAgent 标签名 |
| `GEMINI_WEB_ACP_JSON_POLICY` | `safe-tail` | 工具调用 JSON 信封恢复策略：`safe-tail`（仅修 Tier A 安全尾部）、`strict`（零自动修复，全部附带代码框报错提示 AI 重发）、`readonly-relaxed`（纯只读调用开放 Tier B 注释/Python 字面量修复，含写工具自动降级回报错提示） |
| `GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES` | 随策略派生 | 细粒度自动修复白名单（逗号分隔 `trailingComma,missingOuterBrace,bomAndControlWs,commentsOutsideStrings,pythonLiterals` 或 `none`；Tier C 永久锁定报错提示） |
| `GEMINI_WEB_ACP_JSON_MAX_HINTS` | `2` | 单步 ReAct 附带 `[JSON Syntax Location]` 精确报错提示要求 AI 自修的最大次数（`0..5`） |
| `GEMINI_WEB_ACP_TURN_PHASE_IDLE_MS` | `15000` | 回复输出停止流式后判定「输出已完、回合仍在等本地工具/换页」的静默阈值；超时推送 `turn_phase: awaiting_tools` 事件并在下一段输出恢复时回发 `streaming`（`0` 关闭看门狗） |

## 安全护栏与保留回退开关

| 护栏边界 | 默认行为 | 保留回退开关 |
|---|---|---|
| `host-mcp` 无人值守边界 | 默认只读观测模式（仅暴露 `gemini_health`、`gemini_list_models`、`gemini_get_weekly_quota`、`gemini_get_result`、`gemini_get_usage_ledger`；未挂载 ACP 审批通道的任务在 `daemon` 内对写工具一律 Fail-Closed） | `GEMINI_WEB_ACP_HOST_MCP_MODE=full` 或 `node src/cli.mjs host-mcp --full` 恢复旧版 9 工具 |
| 跨 Agent 编排 `openWorldHint` 人工确认 | 保留 MCP `2025-06-18` `ToolAnnotations`；即使在 `--yolo` 下，带 `openWorldHint: true` 的非只读宿主工具（如 `delegate_task`、`schedule_task`、`create_threads`、`t3_thread_send`）仍强制弹出 ACP `session/request_permission` | `GEMINI_WEB_ACP_OPEN_WORLD_HITL=0` 恢复 `--yolo` 全量放行 |
| 真实 `ERR_QUOTA_LIMIT` 事件熔断 | 正常请求 0ms 额外延迟；仅当浏览器收到真实 `ERR_QUOTA_LIMIT` / `QUOTA_NOTICE` 时熔断 `60000ms`（或解析 `resetAt`），后续请求秒级返回 `429` 不再盲敲网页，收到 `TURN_DONE` 或到期自动恢复 | `GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS=0` 关闭熔断器 |
| `allow-always` 与 `auto-edit` 细粒度范围及软链边界 | `allow-always` 仅按无元字符安全子命令（如 `cmd:git:status`、`cmd:npm:test`）或 `realpathSync.native` 工作区根目录内纯 `edit` 缓存，永不缓存 `delete`、`openWorldHint: true` 或解释器/破坏性命令；`--approval-mode auto-edit` 强制校验根目录包含并拦截 `delete` / `move` | `GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0` 恢复按 `${source}:${name}` 工具名缓存与旧版 `auto-edit` 范围 |
| Google 原生确认卡片（`remy-confirmation-card-v2`）人工聚焦确认 | 默认不向网页发送合成点击（防止宿主 `full-access` 模式 1ms 静默代点原生安全卡），收到 `APPROVAL_REQUEST` 时推送 `in_progress` 提示并通过 `FOCUS_TAB` + `focusManagedWindow` 切出目标页签由人工真实点击，卡片消失后自动标记 `completed` | `GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1` 恢复 `session/request_permission -> APPROVE_CARD / REJECT_CARD` 宿主代点 |
| 工具调用 JSON 信封分级修复与诊断提示 | 默认 `safe-tail` 仅自动修复不改写语义的 Tier A 尾部/外围噪声（尾随逗号、外层缺 `}`、BOM/控制空白），字符串内部破坏（Tier C）与含写工具的 Tier B 一律 Fail-Closed 并向 AI 返回 `line:col` + JSONPath + `^` 代码框提示重试 | `GEMINI_WEB_ACP_JSON_POLICY=strict`（或旧开关 `GEMINI_WEB_ACP_NARROW_JSON_REPAIR=0`）关闭全部自动修复，全部交由 AI 按报错提示重发 |

