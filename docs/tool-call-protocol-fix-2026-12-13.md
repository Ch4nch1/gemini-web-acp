# 工具调用协议与重启行为修复（2026-12-13）

> **`v0.3.0`（2026-12-15）演进注记**：在本文单键严格信封与优雅 `/internal/shutdown` 基础上，`v0.3.0` 已进一步升级为：**底部重复锚定 8 位短 `nonce`**、**CommonMark §4.5 行首锚定围栏（`scanLineAnchoredFences` / `hasUnclosedFence`）**、**非围栏平衡 JSON 提取（`findBalancedJsonEnd`，完整覆盖多行布尔 `false`/`true`/`null`）**、**从左到右因果纠错折叠（`evaluateLoopbackToolEnvelope`：后序匹配当前 `nonce` 的合法块覆盖前序废弃草稿，后序坏块仍严格 Fail-Closed，独立截断块自动触发重试）**，以及 **`restart-daemon` 自动识别已加载 macOS `launchd` 服务并移交 `launchctl kickstart -k` 零抢端口重启**。完整现行契约见 [`README.md`](../README.md) 与 [`CHANGELOG.md`](../CHANGELOG.md)。

本文件记录对 `b7ce03b` 审查发现的三个问题及其修复。

## 1. 工具调用改为严格信封

旧行为：无标签或 `json` 代码块中的 `{"tool": ...}` 会被当作工具调用执行。网页剥掉 `mcp-call` 标签后，普通 JSON 示例与真实调用无法区分，示例可能被误送 WebCodex 执行。

新行为：

- 工具调用只接受一个对象，且只有 `gwa_mcp_call` 一个键。
- `gwa_mcp_call` 内只有 `nonce` 与 `calls` 两个键。
- `nonce` 由 daemon 在每轮随机生成并放入提示。它用于区分格式，不是安全授权凭证。
- 每个 call 只有 `tool` 与 `arguments` 两个键。
- `arguments` 必须是 JSON 对象；参数语义由 WebCodex 校验，CLI 展示 schema 不用于拒绝输入。
- 单轮最多 8 个调用。
- 只执行带当前 nonce、已知工具名和有效结构的围栏信封。无效信封按文本保留；不会仅因正文提及信封名称而报错。
- 普通 JSON 代码块保持原样显示。

真实 Gemini 已验证：2026-12-14 在更新后的 daemon 与扩展 0.2.0 上，
`read_files` 回合产生 `tool_call` → `completed` 并返回 `gemini-web-acp`。
多次回合的稳定性、以及工具报错后的自动重试仍未验证。

## 2. 流式输出前缀单调

`stripLoopbackToolBlocks` 在 `streaming` 模式下扣留未闭合的代码围栏。已发送的可见前缀不会因后续清洗而缩短。闭合后若是普通代码块则原样保留，若是工具信封则整块移除。

## 3. restart-daemon 不再杀端口进程

旧行为：对占用端口的任意进程发送 `SIGKILL`。

新行为：

- 先读取 `/internal/health`，只有 `service` 等于本包名才视为自有 daemon。
- 端口被其他进程占用时输出错误，退出码 1，不中止该进程。
- 对自有 daemon 只发送 `/internal/shutdown`，等待端口释放，最长 6 秒。
- 超时后输出错误，退出码 1，不发送任何信号。
- 新 daemon 启动后轮询自身健康检查，最长 10 秒。失败时提示读取 `runtime-data/daemon.log`。
- HTTP 查询增加 2 秒超时。

## 验证

离线：`npm test` 34 个用例通过，0 失败。覆盖：

- 端口被非本 daemon 占用时 `stop-daemon` 与 `restart-daemon` 都拒绝中止，退出码 1。
- 错误 nonce、多余键和未知工具均不会执行；参数校验由 WebCodex 负责。
- 普通 JSON 示例不执行、不剥离；正文提及信封名称不报错。
- 流式分块过程中可见文本前缀不缩短。
- 扩展离线、发送中断连、取消、超时、页面报错后等待器都被清理，后续任务可继续。

真机（2026-12-14，daemon 重载、扩展 0.2.0）：

- `read_files` 工具回合完成，返回 `gemini-web-acp`，`end_turn`。
- 生成中 `session/cancel` 返回 `cancelled`，无残留生成页签。
- 两个会话并发生成，经历 2200ms 页签轮换后各自完成，耗时 54.3 秒。
- 生成第 7 秒关闭该会话页签，回合以 `cancelled` 结束，daemon 存活。

未验证：工具参数错误后的 ReAct 自动重试、真实浏览器手动切 tab 的交互。
