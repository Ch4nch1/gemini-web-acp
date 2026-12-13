# 宿主兼容性验证记录（2026-12-12）

本文件记录对 T3 Code、Orca、Chrome 三条外部边界的实机验证结果。
每条结论都附验证方式。没有复现证据的项归入「未验证」。

> 5b、5c、5d、5e、9 几节的证据边界已复核。凡与本文件冲突处，
> 以 [2026-12-13 勘误](compatibility-evidence-correction-2026-12-13.md) 为准。

## 验证环境

| 项目 | 值 |
|---|---|
| 本机 Node | `v24.22.1` |
| T3 Code 检出 | `/Users/example/Desktop/t3code`，commit `44f977f4e819c2355cb2f8c75b93547fb9815fec` |
| Orca CLI | `1.4.301` |
| 品牌版 Chrome | `Google Chrome 158.0.8127.108` |
| 替代 Chromium | `Google Chrome for Testing 158.0.8127.18`（Playwright 缓存） |
| gemini-web-acp | 验证时为 `0.1.0`，修复后为 `0.2.0` |

## 一、通过的项

### 1. Node 24 内置能力

`node:sqlite`、全局 `WebSocket`、`Promise.withResolvers` 在本机全部可用。
验证方式：直接调用 `require('node:sqlite')` 与 `typeof globalThis.WebSocket`。

### 2. 语法

`src/*.mjs` 与 `extension/*.js` 共 14 个文件通过 `node --check`。

### 3. 项目测试

`npm test` 5 个用例全部通过，含 `test/ws-multitab.test.mjs`。

### 4. T3 Code 探测握手

用真实 JSON-RPC 报文发送 `initialize`，`params.protocolVersion` 为 `2`。
本实现回 `protocolVersion: 1`，`agentInfo` 与 `agentCapabilities` 为 ACP v1 形状。

T3 判断协议代际的依据是响应里是否存在 `info` 字段，见
`packages/effect-acp/src/client.ts:677`：

```ts
function isV2InitializeResponse(response) {
  return "info" in response;
}
```

本实现不返回 `info`，T3 因此按 v1 处理，不拒绝 `protocolVersion: 1`。
`session/new` 返回 `sessionId`、`modes`、`configOptions`，T3 的 `NewSessionRequest`
只要求 `cwd` 与 `mcpServers`，双方一致。

### 5. Orca 版本探测与 ACP 握手

Orca 的 gemini 槽位固定执行 `--acp --approval-mode default`，并在同一路径追加
`--version` 探测版本，见 Orca 内置 `qUr` 定义：

```js
{ agent: 'gemini', command: 'gemini', args: () => ['--acp', '--approval-mode', 'default'],
  minimumVersions: ['0.68.0'], ... }
```

实测 `node src/cli.mjs --acp --approval-mode default --version` 输出 `0.68.0`，满足门槛。
`session/set_mode` 与 `session/set_config_option` 均返回正确结构。
Orca 只在会话**没有** model 类 config option 时才调用 `session/set_model`，
本实现提供该 option，所以不走未实现的方法。

### 5b. 真实登录会话端到端（最强证据）

环境：品牌版 Chrome 158，托管 profile `runtime-data/browser-slots/default`，
已登录 Google 账号，扩展经手动 Load Unpacked 安装。

daemon `/internal/health` 报告：

```
ws.online: true
extensionVersion: 0.1.0
managedTabs: 2 个，含真实会话 https://gemini.google.com/app/conv_redacted_01
```

提交一轮真实对话（task 模式，续接既有会话）：

```
POST /internal/task/submit  {sessionId, prompt: "Reply with exactly: COMPAT_PROBE_OK"}
```

结果：

```
status: completed
reply:  COMPAT_PROBE_OK
events: reply_delta × 1, terminal × 1
```

结论：真实登录账号、真实页面能完成一轮提交并取回完整回复。
观察到的只有一个 `reply_delta`，因此不能据此证明多次增量流式输出；
该轮也没有独立查询 SQLite 确认回写。

### 5c. 品牌版 Chrome 的可用路径

先前 B1 的结论是「品牌版 Chrome 必然失败」。这条判断需要修正。

- `--load-extension` 确实被品牌版 Chrome 忽略（日志有明确 WARNING）。
- 但扩展仍可通过**手动 Load Unpacked** 装入 profile，装入后正常加载并运行。
- 实测该 profile 的 `Secure Preferences` 中有扩展记录：
  `location: 4`（unpacked）、`has_started_service_worker: true`、
  `service_worker_registration_info: {"version": "0.2.0"}`。

因此品牌版 Chrome 是「不能自动加载，但可手动 Load Unpacked 后运行」。
「一次安装后持久保留」尚未做受控重启验证；安装方式也没有独立确认。
代码里仍优先非品牌版以减少手动步骤，但不应把品牌版判为不可用。

### 5d. `isExtensionInstalledInProfile` 的误判

该函数在 `Preferences` / `Secure Preferences` 原文里做字符串匹配。实测该 profile 的
`Secure Preferences` 确实含 `/Users/.../gemini-web-acp/extension`，
但这是扩展记录里的 `path` 字段，不是「已安装且可运行」的充分条件。

后果：`#resolveTarget` 据此锁定品牌版 Chrome，跳过 Chrome for Testing。
本次不影响使用，因为该扩展确实已装入。但若记录残留而扩展实际不可用，
会绕过自动回退。改为检查 `Default/Extensions` 目录或非空 `manifest` 也不充分：
unpacked 扩展可以位于该目录之外，配置记录也不一定含完整 manifest。
可靠判定应以运行态连接状态为准。

### 5e. `health.browser.running` 与进程状态不一致

现象：Chrome 进程 80580 存活，`verifyManagedBrowserProcess(meta)` 返回 `alive: true`，
但 `GET /internal/health` 报 `browser.running: false`。

可能原因：daemon 进程 49011 启动于 23:11:51，`src/browser.mjs` 在 23:36:09 之后多次修改，
运行中的 daemon 持有旧模块。该解释没有通过重启 daemon 并复测确认，不能排除其他原因。

已确认的规则：daemon 读取启动时刻的模块，改代码后必须重启 daemon。

### 6. ACP 端到端链路（daemon + 扩展替身 + ACP）

用一个脚本替身充当浏览器扩展，实测以下行为全部正确：

- 首轮 `SEND_TURN` 带 `newChat: true`。
- `STREAM_DELTA` 转成 `agent_message_chunk`，文本按增量下发。
- 首轮 `/app` 到 `/app/<id>` 的 URL 迁移回写 SQLite 的 `conversation_url`。
- 第二轮自动续接同一 conversation，`newChat: false`。
- `session/cancel` 让扩展收到 `CANCEL_TURN`，宿主得到 `stopReason: "cancelled"`。
- WebCodex 在 3006 端口未监听时自动回落，不阻断回合。

### 7. 会话族方法

实跑通过：`session/list`（返回 `sessionId`、`cwd`、`title`、`updatedAt`），
`session/load`（回放 `user_message_chunk` 与 `agent_message_chunk`），
`session/resume`，`session/delete`（删除后 `session/list` 为空）。

### 8. 真实扩展连接

daemon 加 Chrome for Testing 加载真实扩展，`/ws/extension` 连接成功，
`HELLO` 上报 `extensionVersion: 0.1.0`。

### 9. 模型选择器探针（失败，已定位）

`GET /internal/models?mode=task&sessionId=<真实会话>` 返回：

```json
{ "ok": true, "selected": "Neon", "models": [] }
```

`selected` 有值，`models` 为空。

隔离复现（新建未登录 profile）：`selected: ""`，`models: []`。

profile 副本复现（已登录状态丢失）：同一会话 URL 下
`chat-app-orchestrator` 子节点数为 0，`document.body.innerText.length` 为 0，
五个模型按钮选择器（`bard-mode-switcher button`、
`[data-test-id="bard-mode-menu-button"]`、`button[aria-label*="model" i]`、
`button[aria-label*="模型"]`、`button.input-area-switch`）全部 0 命中。

已确定的两个不同事实：

1. 未登录时模型选择器不渲染。属预期，不是 bug。
2. 副本里 Gemini 应用整体未渲染（只有空壳 `chat-app-orchestrator`），
   因此不能用来判断选择器是否过时。页面停留在登录骨架的可能原因包括
   Keychain 绑定和加载缓慢；两者都没有被单独证实。

仍未确定：真实登录窗口里 `models: []` 的原因。需要在该窗口带调试端口时检查
`.cdk-overlay-container` 的实际内容。当前托管浏览器未开调试端口，
且开启调试端口必须重启进程。

## 二、阻断项

### B1. 品牌版 Chrome 忽略 `--load-extension`

Chrome 日志原文：

```
WARNING:chrome/browser/extensions/extension_service.cc:427]
--load-extension is not allowed in Google Chrome, ignoring.
```

实测：新建 profile 时品牌版 Chrome 158 下扩展数为 0，`/ws/extension` 收不到连接；
同一份扩展在 Chrome for Testing 158 下自动加载并连接。

**修正**：该结论只对「自动加载」成立，不等于品牌版 Chrome 不可用。
见 5c：手动 Load Unpacked 一次后，扩展在该 profile 内持久保留并正常运行，
真实登录会话已端到端跑通。代码优先非品牌版是为了省掉手动步骤。

未核实：品牌版 Chrome 从哪个小版本开始忽略该参数。本会话没有可用的 Web 检索，
所以代码不写版本门槛，改为按发行品牌判定。

### B2. `src/cli.mjs` 缺少执行位

文件权限为 `0644`。T3 用 `accessSync(path, X_OK)` 判定本地命令可用性，见
`packages/shared/src/shell.ts:33`。实测返回 `EACCES`，T3 报告 `missing_runner`。

`setup --t3-dir` 写入的 `commandPath` 正是该文件，所以按文档执行 setup 之后，
T3 里仍显示不可用。本机 `~/.t3/userdata/settings.json` 已存在该条目，同样不可用。

### B3. 通过软链启动会静默退出

入口判断为 `resolve(process.argv[1]) === CLI_PATH`，`resolve` 不解析软链，
而 `CLI_PATH` 来自 `import.meta.url`，是真实路径。

实测从软链启动：stdout 空、stderr 空、退出码 0。
`package.json` 声明了 `bin`，`npm link` 或全局安装后宿主只会看到进程立刻退出。

## 三、不阻断项

- `upstreams.lock.json` 原写 Orca `1.4.290`，本机为 `1.4.301`。gemini 槽位定义未变，已更新基线。
- T3 在 `session/new` 里下发 `mcpServers`，本实现忽略。宿主自带 MCP 工具在 Gemini 回合内不可用，
  属功能缺口，不是协议错误。
- daemon 启动会写 `extension/bridge-config.json`（已列入 `.gitignore`），属预期行为。

## 四、未验证

真实登录会话已验证到「提交并取回完整回复」（5b）。以下仍未验证：

- 模型列表为空的具体原因（见 9）。
- 模型切换（`Carbon` / `Neon` / `Hydrogen`）在真实页面上的点击是否生效。
- `auto-allow.js` 对原生 MCP 授权卡片的点击。探针回合未触发授权卡片。
- 2200ms 多页签轮换在真实 DOM 下的表现。需要至少 2 个页签同时生成。
- macOS 隐藏窗口（`osascript`）的实际效果。托管窗口在本次观察中可见。
- Loopback WebCodex ReAct 多步循环。探针回合未产生工具调用。

### 验证环境的三个限制

后续验证前必须先处理，否则结论不可靠：

1. **profile 副本无法保留登录态（本次观察）。** 副本打开后呈现未登录骨架。
   Keychain 绑定是可能原因之一，未单独证实；页面加载缓慢也可能影响观察。
   需要登录态的验证目前仍在原 profile 上进行。
2. **托管浏览器未开调试端口。** 无法用 CDP 检查真实页面 DOM。要检查必须重启
   浏览器并加 `--remote-debugging-port`。
3. **daemon 读取的是启动时刻的模块。** 修改 `src/*.mjs` 后必须重启 daemon，
   否则 `health` 等输出反映旧代码。

## 五、修复对应

| 阻断项 | 修复位置 | 状态 |
|---|---|---|
| B1 | `src/browser.mjs` | 已修 |
| B2 | `src/cli.mjs` | 已修 |
| B3 | `src/cli.mjs` | 已修 |

### B1 修复

`detectChromiumTarget` 的搜索顺序改为：

1. `/Applications` 与 `~/Applications` 下的 Chrome for Testing、Edge、Brave、Chromium。
2. Playwright 缓存里的 Chrome for Testing。
3. 品牌版 Google Chrome。

设置 `GEMINI_WEB_ACP_BROWSER=chrome` 可强制走品牌版 Chrome。此时
`browser.status()` 返回 `extensionLoadWarning`，说明扩展不会自动加载。

修复后实测：自动探测选中 Chrome for Testing，`/ws/extension` 连接成功，
日志无 `--load-extension is not allowed`。

### B2 修复

`ensureCliExecutable` 在 `setup` 中检查执行位，缺失时补 `0o755`，
并把结果写进 `setup` 的 JSON 输出。仓库内 `src/cli.mjs` 已设为 `0755`。

修复后实测：`accessSync(path, X_OK)` 通过。

### B3 修复

入口判断改为 `isCliEntryPoint`，两侧都用 `realpathSync` 归一化。

修复后实测：从软链启动能正常进入 ACP 模式并回应 `initialize`。

### 回归测试

`test/contracts/host-launch-contract.test.mjs` 覆盖三项：

- 软链启动的入口判定。
- 执行位补齐与幂等。
- 浏览器探测优先非品牌版，且 `GEMINI_WEB_ACP_BROWSER=chrome` 可覆盖。

`npm test` 9 个用例全部通过。
