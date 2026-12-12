# gemini-web-acp

**零 macOS 辅助功能 TCC 掉签、零 Tailnet 依赖、零第三方 npm 包：受管隔离浏览器多页签并发 + `127.0.0.1` WebCodex 本地 MCP 回环引擎 + 标准 ACP v1（T3 Code / Orca / Zed）**。

对齐 `~/Desktop/gemini-mac-gui-acp` 的 Node 24 单核架构，用 **受管独立 Chromium Profile + `/ws/extension` 持久 WebSocket + `/app/<conversationId>` URL 精确路由** 彻底替代单窗口抢焦点的 macOS Accessibility GUI 操控。

## 四源正交融合边界（100% 宽松 MIT / Apache-2.0 协议）

1. **`Krittof/gemini-web-bridge-cli`（MIT）—— 独立浏览器与 DOM / 自动点允许底座**：
   - 独立 `--user-data-dir` 浏览器 Profile（绝不碰日常 Chrome）+ `browser.mjs` 三重 PGID 归属校验与 macOS `System Events visible=false` 静默隐藏。
   - `/ws/extension` RFC 6455 持久长连接（替代 ZeroG 的 `350ms` HTTP 轮询）。
   - `extension/auto-allow.js`：`document.hidden` 时用 `Promise.resolve().then(...)` 微任务绕过后台定时器节流，语言无关定位 `remy-confirmation-card-v2` 最右允许按钮。
   - `extension/content.js`：兼容 Gemini 4 元素周期表模型菜单（自动切 `List view`）、流式未闭合代码块扣留防闪烁与手动轮次增量同步（`/sync`）。
2. **`yyjeqhc/webcodex`（Apache-2.0）—— 唯一本地文件/终端/测试工具后端（零 Tailnet 默认直连）**：
   - **默认 `loopback` 模式（零公网暴露、无需 Tailnet、不挑账号地区与界面语言）**：`daemon.mjs` 在本机 `127.0.0.1` 通过 `X-WebCodex-MCP-Surface: cli` 直连本地 WebCodex（8 至 9 个带 `expected_read_revision` 乐观锁与 `observe_jobs` 的原子工具），自动执行多步 ReAct 回填，剥离原始 ```` ```mcp-call ```` 代码块并向 T3 Code 实时推送原生 ACP `tool_call` / `tool_call_update` 卡片。
   - **可选 `native` 模式（Google 云端原生 Custom App）**：当你确实需要跨端云原生 Function Calling 时，不走不稳定的 Tailnet，直接用 WebCodex 官方内置的 **Cloudflare Named Tunnel（`webcodex environment configure-tunnel --oauth-dcr true`）** 或自有域名 VPS HTTPS 反代，在会话内输入 `/transport native` 即可自动注入 `@WebCodex` Chip 并由 `auto-allow.js` 自动点允许。
3. **ZeroG + `MCP-SuperAssistant-G` 核心状态机不变量（零 GPL 代码拷入）**：
   - `sessionTabs` 多页签并发池：仅对「粘贴并点发送（约 1.5 至 2.5 秒）」加短互斥锁，`submitted` 后立即释放让多个会话页签后台并发生成，并每 `2200ms` 在并发生成中的受管页签间轮换 `active: true` 破除 Chromium 后台降频。
   - 首轮 `/app` 跳 `/app/<id>` URL 迁移实时回写 SQLite（`TAB_URL_MIGRATED`），跨线程 `A -> B -> A` 直接按 URL 精确寻址。
   - 分层超时不变量：`toolCall (120s) < wsRpc (133s) < turnTotal (600s)`。

## 目录结构

```text
upstreams.lock.json          锁定 Krittof / WebCodex / T3 Code / Orca 版本与设计契约
package.json                 Node >=24.0.0，零外部 npm 依赖，内置 node:sqlite 与 node:test
extension/                   Chrome MV3 扩展
  manifest.json
  background.js              /ws/extension 长连接 + 短发送锁 + sessionTabs 2200ms 轮换保活
  auto-allow.js              后台微任务免节流自动点击原生 MCP 授权卡片
  content.js                 Gemini 4 模型菜单 + @Chip 注入 + 流式增量提取 + 手动轮次同步
src/
  constants.mjs              常量、18769 端口、超时层级与路径解析
  ws-hub.mjs                 零依赖 Node 24 RFC 6455 WebSocket 服务端 (/ws/extension)
  store.mjs                  node:sqlite 多会话并发状态库 (sessionId <-> conversation_url)
  webcodex.mjs               127.0.0.1 WebCodex MCP 客户端 (cli 投影) 与工具块解析/剥离器
  browser.mjs                受管独立 Chromium 启动、三重 PGID 校验与 macOS 静默隐藏
  daemon.mjs                 常驻协调核（多会话并发 Fiber + Loopback ReAct 循环 + HTTP/SSE）
  acp.mjs                    标准 ACP v1 服务端（T3 Code / Orca 开箱即用）
  host-mcp.mjs               8 工具宿主侧 stdio MCP（Claude Code / Codex 后台调度）
  cli.mjs                    多态 CLI 入口（daemon / launch-browser / setup / acp / status）
test/
  ws-multitab.test.mjs
  contracts/
    t3code-contract.test.mjs
    orca-contract.test.mjs
```

## 快速启动

```bash
# 1. 运行全量离线契约与多页签并发测试
npm test

# 2. 启动常驻守护进程（默认监听 127.0.0.1:18769，避开 GUI 版 18768）
node --no-warnings src/cli.mjs daemon

# 3. 首次拉起受管独立浏览器登录一次 Google 账号（加 --show 显示窗口登录，日常无需 --show 自动静默隐藏）
node --no-warnings src/cli.mjs launch-browser --show

# 4. 注册到 T3 Code（保留已有 gemini-mac-gui-acp 并自动备份 settings.json）
node --no-warnings src/cli.mjs setup --t3-dir ~/.t3 --apply
```
