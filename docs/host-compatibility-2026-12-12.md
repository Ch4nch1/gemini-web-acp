# 宿主兼容性验证记录（2026-12-12）

本文件记录对 T3 Code、Orca、Chrome 三条外部边界的实机验证结果。
每条结论都附验证方式。没有复现证据的项归入「未验证」。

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

## 二、阻断项

### B1. 品牌版 Chrome 忽略 `--load-extension`

Chrome 日志原文：

```
WARNING:chrome/browser/extensions/extension_service.cc:427]
--load-extension is not allowed in Google Chrome, ignoring.
```

实测品牌版 Chrome 158 下 profile 内扩展数为 0，`/ws/extension` 不会收到连接。
同一份扩展在 Chrome for Testing 158 下正常加载并连接。

旧版 `src/browser.mjs` 的候选列表第一位就是品牌版 Chrome，因此在这台机器上必然失败，
且失败方式为静默（进程启动、页面打开、扩展未加载）。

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

真实 Google 账号登录后的以下行为没有验证：

- Gemini 页面选择器命中率。
- `auto-allow.js` 对原生授权卡片的点击。
- 2200ms 多页签轮换在真实 DOM 下的表现。
- macOS 隐藏窗口（`osascript`）的实际效果。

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
