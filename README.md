# gemini-web-acp

[![CI](https://github.com/Ch4nch1/gemini-web-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/Ch4nch1/gemini-web-acp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Ch4nch1/gemini-web-acp)](https://github.com/Ch4nch1/gemini-web-acp/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-green.svg)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#特性)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg)](#平台支持矩阵)

把 **Gemini Web**（浏览器网页版）变成任意 ACP v1 宿主（T3 Code / Orca / Zed 等）可调度的编码代理后端。零第三方 npm 依赖，纯 Node.js ≥ 24 + Chrome MV3 扩展；所有对外接口都是标准 ACP / MCP，不绑定任何单一平台或桌面应用。

**它解决什么问题**：把你在浏览器中已登录的 Gemini Web 会话通过标准 ACP / MCP 协议桥接到本地开发工作流——受管独立 Chromium 在后台页签中配合宿主编排器执行任务、调用工具与审批权限，不抢日常浏览器焦点，也不碰日常浏览器的登录态（实验性个人工具；需要稳定配额与合规 SLA 请直接使用官方 Gemini API）。

> [!WARNING]
> **风险与合规声明 / Risk & Compliance Disclaimer**
> - **非官方实验工具**：本项目为个人实验性工具，与 Google 无任何关联、合作或背书。
> - **服务条款与账号风控**：通过浏览器扩展自动化操作 `gemini.google.com` 可能违反 [Google 服务条款](https://policies.google.com/terms) 与 [生成式 AI 附加服务条款](https://policies.google.com/terms/generative-ai)，存在触发验证码、限流、降级甚至封号的风险。请仅在备用测试账号上使用，严禁用于批量抓取或绕过服务限制；正式、生产或高频工作流请使用官方 Google AI Studio / Gemini API。
> - **前端稳定性与本机安全**：网页端 DOM 结构随时可能改版导致选择器与自动化失效；请保持默认安全护栏开启，切勿在守护进程环境变量中存入敏感或生产密钥。
>
> **Unofficial & Experimental**: This project is an independent, experimental personal tool and is not affiliated with or endorsed by Google. Automating `gemini.google.com` via a browser extension may violate the Google Terms of Service and Generative AI Additional Terms, risking CAPTCHAs, rate limiting, throttling/degradation, or account suspension. Use only with a dedicated/secondary test account, never for bulk scraping or bypassing service limits, and use the official Google AI Studio / Gemini API for production, high-frequency, or compliant workloads. Web DOM changes may break automation at any time; keep default security guardrails enabled and never place sensitive/production secrets in daemon environment variables.

## 目录

- [特性](#特性)
- [环境要求](#环境要求)
- [安装](#安装)
- [快速开始](#快速开始)
- [接入场景](#接入场景)
- [T3 Code 配置](#t3-code-配置)
- [守护进程托管模式](#守护进程托管模式)
- [运行时配置](#运行时配置)
- [安全护栏](#安全护栏)
- [架构概览](#架构概览)
- [平台支持矩阵](#平台支持矩阵)
- [支持面声明](#支持面声明)
- [项目结构](#项目结构)
- [贡献 / 安全 / 许可证](#贡献--安全--许可证)

## 特性

- **标准 ACP v1**：完整会话生命周期（`session/new` / `load` / `fork` / `compact`）、细粒度 `session/request_permission` 权限回调、`elicitation/create` 表单问答、标准 `plan` 进度卡片、多模态图片输入。
- **多页签并发**：受管独立 Chromium Profile + `/ws/extension` 持久 WebSocket，多个会话页签在受管独立 Profile 中后台保活与调度，不抢占日常浏览器焦点。
- **双引擎本地工具**：安装 [`webcodex`](https://github.com/yyjeqhc/webcodex) 后自动升级为 8 工具异步长任务引擎；未安装时自动回退到内置 Node 24 零依赖 4 工具集（读 / 搜 / 改 / 跑 Shell），解压即用。
- **宿主 MCP 直通**：宿主下发的 stdio `mcpServers` 按会话挂载进同一工具循环，凭据不落盘。
- **原生 Cloud MCP 网关**：物理隔离端口上的 OAuth 2.1 PKCE Streamable HTTP `/mcp`（零明文令牌落盘），配合 Tailscale Funnel 让 Gemini 网页版直接调用本机工具；`/transport auto` 在本机回环与云端原生之间零开销自动切换。
- **标准接口注入本地工具**：三条 MCP 通道覆盖所有客户端形态——`mcp-bridge`（stdio）、原生网关（HTTP + OAuth 2.1）、`host-mcp`（只读观测），让 IDE、桌面助手、Gemini 网页版或其他 agent 各走各的门，用上同一套本机工具面。
- **长任务可靠性**：五段式无损压缩换页（零静默截断）、流式 DOM 重排防丢尾、分级 JSON 修复引擎（带精确 `line:col` 诊断回传）、回合静默看门狗。
- **会话接力**：`/pull` 把网页已开页签与历史会话导入当前会话继续协作；首调自动裁剪宿主静态模板并注入工作区摘要。
- **本地用量账本**：基于本地 SQLite 统计任务/步数/字符，不发起额外网络请求。

## 环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | **≥ 24.0.0** | 使用内置 `node:sqlite` / `node:test`，这是唯一的运行时依赖 |
| 浏览器 | Chromium 系 | 推荐 Chrome for Testing（`init` 可自动下载）；品牌版 Google Chrome 需手动加载扩展 |
| ACP 宿主 | 任意 | 推荐 [T3 Code](https://github.com/pingdotgg/t3code)；兼容 Orca、Zed 等标准 ACP v1 宿主 |

## 安装

从 [Releases](https://github.com/Ch4nch1/gemini-web-acp/releases/latest) 下载最新 `gemini-web-acp-v*.tar.gz` 与 `SHA256SUMS.txt`。**零第三方 npm 依赖，无需 `npm install`**。

### 方式 A：一键脚本安装（推荐）

```bash
# 1. 校验 SHA-256 并安装到 ~/.local/share/gemini-web-acp，
#    同时在 ~/.local/bin/gemini-web-acp 生成锁定 Node 24 的启动器
sh scripts/install.sh --from-tarball ./gemini-web-acp-v*.tar.gz --checksums ./SHA256SUMS.txt

# 2. 交互式引导：Node 24 检查 → 可选自动下载 Chrome for Testing → 注册 T3 Code → 弹窗登录
gemini-web-acp init

# 3. 随时自检环境与连接状态
gemini-web-acp doctor
```

也可以从网络直接安装（自动解析最新版本并校验）：

```bash
sh scripts/install.sh --repo Ch4nch1/gemini-web-acp
```

> 安装目录刻意避开 `~/Desktop` / `~/Documents` / `~/Downloads`——macOS TCC 会让 `launchd` 无法读取这些路径下的日志文件。

### 方式 B：让 AI 帮你装

把下面这段提示词发给你手头已有的 AI 编程助手（Claude Code / Codex / Cursor 等），它会自动完成校验、安装与宿主注册，只在需要人工登录浏览器时停下等你：

```text
请帮我安装并配置 gemini-web-acp（Release 包位于当前目录或 ~/Downloads 下的 gemini-web-acp-v*.tar.gz）：
1. 检查本机 node -v >= 24；如有 SHA256SUMS.txt，先做 SHA-256 校验。
2. 将压缩包解压到 ~/.local/share/gemini-web-acp（避免放在 ~/Desktop 或 ~/Documents 触发 macOS TCC 限制）。
3. 执行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs setup --t3-dir ~/.t3 --apply 注册到 T3 Code（无损备份原 settings.json）。
4. 执行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs launch-browser --show 拉起独立受管浏览器，然后停下来提醒我手动登录一次 Google 账号（若弹出的是品牌版 Google Chrome，请同时提醒我在 chrome://extensions 开启开发者模式并加载 ~/.local/share/gemini-web-acp/extension 目录）。
5. 等我确认登录并加载扩展完成后，运行 node --no-warnings ~/.local/share/gemini-web-acp/src/cli.mjs status 验证 ws.online=true 与浏览器状态，并告诉我是否需要进一步升级 WebCodex 或配置 macOS launchd 常驻。
```

### 方式 C：从源码运行（开发者）

```bash
git clone https://github.com/Ch4nch1/gemini-web-acp.git
cd gemini-web-acp
node --no-warnings src/cli.mjs daemon   # 无需任何安装步骤
```

## 快速开始

```bash
# 1. 首次引导（推荐），或手动逐步执行后续命令
gemini-web-acp init

# 2. 启动守护进程（默认 127.0.0.1:18769；ACP 宿主连接时也会按需自动拉起，此步可跳过）
gemini-web-acp daemon

# 3. 拉起受管独立浏览器，登录一次 Google 账号
gemini-web-acp launch-browser --show

# 4. 检查扩展 WebSocket 与浏览器就绪状态
gemini-web-acp status
```

完成后在 T3 Code 里把 provider 切到 **Gemini Web** 即可开始对话。修改扩展代码后需在 `chrome://extensions` 点一次刷新。

## 接入场景

本机工具面只有一套（WebCodex 8 工具 / 内置 4 工具，同一执行路径、同一套护栏），但按客户端类型分四个标准入口。先选你的场景，再照做：

### 场景对照表

| 你想用什么来调本机工具 | 入口 | 鉴权 | 可用工具 |
|---|---|---|---|
| **T3 Code**（ACP 宿主） | `setup` 自动注册的 `acp` provider | ACP 会话内审批 | 全部 + 宿主 MCP 直通 |
| **只支持本地命令的 MCP 应用**（桌面 AI 助手、部分 IDE、Gemini.app 等） | `mcp-bridge`（stdio MCP） | 本地 token 自动携带 | 全部 9 工具 |
| **支持 HTTP + OAuth 的 MCP 客户端**（含 Gemini 网页版云端通道） | 原生网关 `/mcp`（Streamable HTTP） | OAuth 2.1 PKCE 或本地 token | 全部 9 工具 |
| **只读观测 / 其他 agent 查状态** | `host-mcp`（stdio MCP） | 本地 token | 5 个只读工具 |

### 场景 1：stdio-only 应用（以 Gemini.app 为例）

应用的自定义 MCP 服务器设置里只能填一条本地命令时，用桥：

```bash
# 确认守护进程在线（桥依赖它提供的网关与 token）
gemini-web-acp status

# 在应用的 MCP 命令框填（用展开后的绝对路径，多数应用不展开 ~）：
/Users/example/.local/share/gemini-web-acp/bin/gemini-web-acp mcp-bridge
```

桥是一条纯协议翻译管道：应用往 stdin 写 JSON-RPC，桥转发给本机 `127.0.0.1:18770` 网关并带回结果；`tools/list_changed` 等服务器通知经 SSE 透传回应用。零配置、零 OAuth——token 从 `runtime-data/native-mcp-secret.txt`（`0600`）自动读取。跨机器场景可设 `GEMINI_WEB_ACP_BRIDGE_URL=https://<funnel-host>/mcp` 指向远端网关。

### 场景 2：让 Gemini 网页版反向调用本机工具（云端原生通道）

网页版模型本身也能当工具调用方——网关经 Tailscale Funnel 暴露公网 HTTPS 后，在 Gemini 网页版「设置 → 关联应用」填入 `/mcp` 地址并完成一次 OAuth 授权：

```bash
gemini-web-acp tunnel up --copy-secret   # 开隧道并复制剪贴板密码
gemini-web-acp tunnel status             # 查看激活链接与账号匹配提示
```

授权一次即持久（磁盘只存 SHA-256 哈希，零明文 token）；`/transport auto` 默认在本机回环与云端原生之间零开销自动切换，断网自动回退本机。不用隧道时 `tunnel down` 即可。

### 场景 3：脚本 / curl 调试

网关接受本地 bearer token 直接访问（无需 OAuth）：

```bash
TOKEN=$(cat ~/.local/share/gemini-web-acp/runtime-data/native-mcp-secret.txt)
curl -s -X POST http://127.0.0.1:18770/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### 场景 4：给其他 agent 的只读观测面

不希望别的 agent 提交任务、只想让它看健康/模型/配额/结果时：

```bash
# 应用的 MCP 命令框填：
/Users/example/.local/share/gemini-web-acp/bin/gemini-web-acp host-mcp
```

`host-mcp` 默认 5 工具只读（`--full` 可回退旧版提交面，不建议无人值守使用）。

## T3 Code 配置

`gemini-web-acp setup --t3-dir ~/.t3 --apply` 会自动无损写入并备份 `~/.t3/userdata/settings.json`。手动配置可在 `providers` 下加入：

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

让其他 MCP 应用接入本机工具：按上面的[接入场景](#接入场景)选择 `mcp-bridge`（全工具）、原生网关（HTTP）或 `host-mcp`（只读）。

## 守护进程托管模式

守护进程默认监听 `127.0.0.1:18769`，单实例互斥。`gemini-web-acp status` 中的 `hostingMode` 字段区分三种托管形态：

### 1. `acp-autospawn`（默认，零配置）

T3 Code 等 ACP 宿主首次连接时自动按需拉起后台守护进程，日志写入 `runtime-data/daemon.log`。无需预配任何常驻服务。

### 2. `cli-foreground` / `cli-detached`（手动启停）

```bash
gemini-web-acp daemon            # 前台运行（调试用）
gemini-web-acp restart-daemon    # 优雅排空旧实例并重启；检测到 launchd 时自动委托 kickstart -k，绝不抢端口
gemini-web-acp stop-daemon       # 干净退出
```

### 3. `launchd`（macOS 开机常驻 + 崩溃自愈）

将以下模板保存为 `~/Library/LaunchAgents/com.local.gemini-web-acp.daemon.plist`（替换 `/Users/example/.local/share/gemini-web-acp` 与 Node 24 路径为本机实际路径）：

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
launchctl bootout gui/$UID/com.local.gemini-web-acp.daemon     # 彻底停用并卸载托管
```

`SuccessfulExit: false` 的语义：正常 `stop-daemon`（退出码 0）不会触发重拉；仅崩溃（非零退出）时按 20s 节流自动自愈。

## 运行时配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_WEB_ACP_PORT` | `18769` | Web 守护进程 HTTP/SSE 与 `/ws/extension` 监听端口 |
| `GEMINI_WEB_ACP_TOOL_TRANSPORT` | `auto` | 工具传输模式：`auto`（自动切换）/ `loopback` / `native` / `none` |
| `GEMINI_WEB_ACP_NATIVE_MCP_PORT` | `18770` | 物理隔离的 OAuth 2.1 Streamable HTTP `/mcp` 网关端口 |
| `GEMINI_WEB_ACP_NATIVE_CHIP` | `Gemini Web Acp Native Mcp` | `native` 模式下首轮自动激活的 Cloud MCP `@` 应用名 |
| `GEMINI_WEB_ACP_GATEWAY_STANDBY_MUTATIONS` | 空（关闭） | 设为 `yolo` 时无活跃 ACP turn 也放行工作区内改写类工具调用（仅 Funnel 关闭时生效；等于放开提示注入执行面，仅建议纯本机使用） |
| `GEMINI_WEB_ACP_STANDBY_GRANTS_FILE` | `<state>/native-mcp-standby-grants.json` | 网关待命授权存储：turn 内 "Allow for session" 批准的精确命令指纹落盘（0600，7 天 TTL），turn 外精确命中即放行（Funnel 开启时同样有效——公网调用方就是 Gemini 服务器本身） |
| `GEMINI_WEB_ACP_PUBLIC_MCP_URL` | 空（自动读 Funnel） | 自定义公网 HTTPS `/mcp` 端点（Cloudflare Tunnel 等反代） |
| `GEMINI_WEB_ACP_DIR` | `<install>/runtime-data` | SQLite 台账、令牌与受管浏览器 Profile 存储根目录 |
| `GEMINI_WEB_ACP_MAX_REACT_STEPS` | `16` | 单轮最大本地工具往返步数（`0` 表示不限步数；触顶自动执行无工具最终汇总步） |
| `GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_STEPS` | `10` | 触发五段式压缩换页的步数阈值（`0` 表示仅按字符阈值换页） |
| `GEMINI_WEB_ACP_PROACTIVE_ROLLOVER_CHARS` | `90000` | 触发五段式压缩换页的累计字符阈值 |
| `GEMINI_WEB_ACP_MAX_CONTEXT_ROLLOVERS` | `3` | 单轮任务内最大自动换页接力次数 |
| `GEMINI_WEB_ACP_LAUNCHD_LABEL` | `com.local.gemini-web-acp.daemon` | `status` / `restart-daemon` 识别的 LaunchAgent 标签 |
| `GEMINI_WEB_ACP_JSON_POLICY` | `safe-tail` | JSON 修复策略：`safe-tail` / `strict` / `readonly-relaxed` |
| `GEMINI_WEB_ACP_JSON_REPAIR_CATEGORIES` | 随策略派生 | 细粒度修复白名单（逗号分隔，或 `none`） |
| `GEMINI_WEB_ACP_JSON_MAX_HINTS` | `2` | 单步附带精确语法报错提示要求 AI 自修的最大次数（0–5） |
| `GEMINI_WEB_ACP_TURN_PHASE_IDLE_MS` | `15000` | 回复停流后判定「仍在等本地工具」的静默阈值；`0` 关闭看门狗 |

## 安全护栏

| 护栏 | 默认行为 | 回退开关 |
|---|---|---|
| `host-mcp` 无人值守边界 | 默认只读观测（5 工具）；未挂载审批通道时写工具一律 Fail-Closed | `GEMINI_WEB_ACP_HOST_MCP_MODE=full` 恢复 9 工具 |
| 跨 Agent 编排人工确认 | `--yolo` 下带 `openWorldHint: true` 的工具仍强制弹 `session/request_permission` | `GEMINI_WEB_ACP_OPEN_WORLD_HITL=0` |
| 配额熔断 | 收到真实 `ERR_QUOTA_LIMIT` 时熔断 60s（或按 `resetAt`），秒级 `429` 止损 | `GEMINI_WEB_ACP_QUOTA_COOLDOWN_MS=0` 关闭 |
| `allow-always` 细粒度范围 | 仅按安全子命令（如 `cmd:git:status`）与根目录内纯 `edit` 缓存；永不缓存 `delete` 与解释器命令 | `GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=0` |
| Google 原生确认卡 | 默认唤出页签由用户真实点击，绝不静默代点安全弹窗 | `GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1` 恢复宿主代点 |
| JSON 分级修复 | 仅自动修复不改写语义的尾部噪声；字符串内部破坏一律报错提示 AI 重发 | `GEMINI_WEB_ACP_JSON_POLICY=strict` 关闭全部自动修复 |

**使用建议**：

- 仅使用备用测试账号登录受管浏览器 Profile，避免影响主力 Google 账号。
- 保持默认 HITL 人工确认护栏（日常避免使用 `--yolo` 全自动放行）。
- 不要在守护进程环境变量中存放生产密钥；Tailscale Funnel 仅在明确需要远程接入时开启。

## 架构概览

单核 Node 24 进程（`src/daemon.mjs`）通过 `/ws/extension` 持久 WebSocket 驱动 MV3 扩展（`extension/`），扩展在受管独立 Chromium Profile 的多个 Gemini Web 页签里完成提交、流式提取与图片粘贴；宿主（T3 Code 等）经标准 ACP v1 stdio（`src/acp.mjs`）接入，本地工具调用按 `/transport` 路由到回环 WebCodex / 内置工具集（`src/webcodex.mjs` / `src/builtin-tools.mjs`）或物理隔离端口上的原生 Cloud MCP 网关（`src/native-mcp-gateway.mjs`）。

五个上游血统：`Krittof/gemini-web-bridge-cli`（MIT，浏览器底座）、`yyjeqhc/webcodex`（Apache-2.0，工具引擎）、ZeroG / `MCP-SuperAssistant-G`（纯状态机不变量，零 GPL 拷入）、OpenCode 五段式压缩与 gemini-cli 保留比例（MIT / Apache-2.0）、官方 ACP v1 规范。模块级出处矩阵、明确延后项与已删除项账本见 [`DESIGN.md`](DESIGN.md)。

关键不变量：

- **零 `MAIN` world 注入**——页面原型 100% 原生，后台存活靠 Chromium 启动参数与 `ISOLATED` world IPC 心跳。
- **分层超时**——`toolCall (120s) < wsRpc (133s) < turnTotal (600s)`。
- **零信任回环**——非 `chrome-extension://` Origin 的请求一律 `403`；凭据 `0600`，OAuth 状态只落盘 SHA-256 哈希。

## 平台支持矩阵

| 平台 | 状态 | 说明 |
|---|---|---|
| **macOS** | ✅ 完整支持 | 无抢焦后台并发；`launchd` 常驻 |
| **Linux** | 🧪 实验性 | CI 全量通过；自动探测 PATH 中的 Chromium 系浏览器，或用 `GEMINI_WEB_ACP_BROWSER_BIN` 指定 |
| **Windows** | ❌ 未适配 | `src/browser.mjs` 进程归属校验依赖 Unix `ps`，CI 未覆盖 |

## 支持面声明

按验证强度分级（与 [`docs/compatibility-evidence-correction-2026-12-13.md`](docs/compatibility-evidence-correction-2026-12-13.md) 的证据标准一致）：

- **已实机验证**：受管独立 Profile 与 `/ws/extension` 握手；中文周期表模型菜单探测与真实切换；官方用量限额直达探测；真实 ACP stdio 双轮会话旅程（URL 迁移 + SQLite 回写 + 跨轮召回）；`launchd` 常驻；T3 Code 协议代际协商与多模型探测。
- **契约 / 替身验证**（提供 `--real` 旅程供真机复核）：英文与小数配额分支；多页签轮换与 MV3 冷唤醒恢复；`/compact`、`session/fork`、`elicitation/create`、图片粘贴回传、原生确认卡人工接管；断连取消与图形界面多步工具回合。
- **明确不声称**：不提取日常浏览器 Cookie / Keychain 登录态；不支持音频提示块；不支持轮次后 Task/Plan 与 Chat 模式强切与历史 `cursorId` 云端截断；绝不提供绕过宿主授权静默代点原生安全弹窗的自动点击器。

## 项目结构

```text
extension/          Chrome MV3 扩展（100% ISOLATED world）：WS 长连接、页签轮换、流式提取、图片粘贴
src/
  acp.mjs           标准 ACP v1 服务端（生命周期 / fork / compact / 权限回调）
  daemon.mjs        常驻协调核（多会话并发 Fiber、HITL 护栏、配额熔断）
  harness.mjs       ReAct 循环、并发批处理、五段式换页与权限映射
  webcodex.mjs      WebCodex 自动发现/拉起与工具信封恢复
  builtin-tools.mjs 内置零依赖 4 工具回退集
  store.mjs         node:sqlite 会话状态库
  native-mcp-gateway.mjs  OAuth 2.1 PKCE 原生 MCP 网关（18770）
  ...               其余模块见 DESIGN.md 出处矩阵
scripts/            install.sh / hygiene 门禁 / release 打包器 / 端到端旅程
test/               node:test 零依赖测试套件 + 契约测试
docs/               兼容性证据勘误与宿主编排线级契约
```

## 贡献 / 安全 / 许可证

- **贡献**：欢迎 PR。提交前请启用仓库钩子并通过全部门禁，流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)；AI 协作者规约见 [`AGENTS.md`](AGENTS.md)。
  ```bash
  git config --local core.hooksPath .githooks
  node scripts/check-open-source-hygiene.mjs --check-author
  npm test
  ```
- **安全**：发现漏洞请勿公开开 issue，优先私下联系仓库所有者。运行时凭证只存在于本机 `runtime-data/`（`0600`），不经任何远端中转。
- **许可证**：[`MIT`](LICENSE)。上游组件归属见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- **更新日志**：[`CHANGELOG.md`](CHANGELOG.md)。
