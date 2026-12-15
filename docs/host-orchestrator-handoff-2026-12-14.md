# 宿主编排器极薄管道契约与并行交接说明（2026-12-14）

本文档沉淀 `gemini-web-acp` 在 `feat/thin-host-pipes` 分支落地的三条极薄宿主管道（Host Stdio MCP、多模态图片输入与截图回传、ACP v1 真实权限审批）的线级契约、与 T3 Code / Orca 的职责切分、并行分支交接注意事项及反假绿验证矩阵。

## 一、架构边界：极薄搬运工 vs. 宿主编排器

`gemini-web-acp` 严格定位于 **Gemini Web + 本机 WebCodex MCP** 与 **ACP 宿主编排器（T3 Code / Orca）** 之间的零胶水协议搬运工，不重复造宿主已具备的编排轮子：

| 能力域 | 归属方 | 具体承载机制 |
|---|---|---|
| 多页签保活、DOM 解析与 `127.0.0.1` ReAct 循环 | `gemini-web-acp` | MV3 `gwa-keepalive` + `ISOLATED` world `GWA_TICK_TURN` + 10s WS 闪断对账 + 底部锚定 8 位 `nonce`（CommonMark 行首围栏与因果纠错恢复）+ `10步/90K` 五段式压缩换页 |
| 宿主侧 MCP 工具桥接（Pipe 1） | `gemini-web-acp` -> 宿主 | `src/mcp-stdio.mjs` 按会话内存态拉起宿主传入的 stdio `mcpServers`，保留 MCP `2025-06-18` `ToolAnnotations`（`openWorldHint: true` 即使在 `--yolo` 下也强制 HITL）并按 `<server>__<tool>` 注入同一 ReAct 循环 |
| 子 Agent 派生、线程分叉与 Worktree 交接 | T3 Code 原生 | T3 通过 `t3 acp-mcp-bridge` 注入 `delegate_task`、`t3_thread_fork`、`t3_worktree_handoff` 等工具，经 Pipe 1 直接供 Gemini Web 调用 |
| 多模态图片输入与工具截图视觉回传（Pipe 2） | `gemini-web-acp` | `promptCapabilities.image: true` + `extension/content.js` 复用 Krittof `DataTransfer` 粘贴与 `<input type="file">` 兜底；MCP 工具返回的截图自动在下一轮 ReAct 粘贴回页面，零自建 `MediaStore` |
| 写操作审批、软链越界拦截与文件检查点回滚（Pipe 3） | T3 Code / Orca 原生 + 本地护栏 | `session/request_permission` 将真实 `kind`、`locations`、`_meta` 回调给 T3 `clientPolicy.ts` 或 Orca `--approval-mode` 决策，并叠加本地 `realpathSync.native` 根目录包含与按安全子命令细粒度 `allow-always` 缓存 |

## 二、已核实的 ACP v1 与 T3 Code 线级契约

以下契约均直接对齐上游 `pingdotgg/t3code`（commit `44f977f`）与 `Krittof/gemini-web-bridge-cli`（release `1.3.2`）源码，修改相关模块时严禁退化：

### 1. `session/request_permission` 嵌套响应结构

- **上游依据**：`t3code/packages/effect-acp/src/_generated/schema-v1.gen.ts:3105-3135, 4330-4350` 与 `packages/provider-acp/src/server/adapter.ts:5982, 6042`。
- **真实线上负载**：
  - 允许/拒绝：`{ "outcome": { "outcome": "selected", "optionId": "allow-once" | "allow-always" | "reject-once" } }`
  - 取消：`{ "outcome": { "outcome": "cancelled" } }`
- **强约束**：`src/acp.mjs` 的 `parseAcpPermissionDecision` 严格要求 `result.outcome.outcome === 'selected'`，对非规范扁平负载 `{ outcome: 'selected', optionId }` 一律拒绝（fail-closed），防止单测用错误 Mock 制造假绿而真机 100% 拒批。

### 2. 三种必选 `PermissionOption` 类型与会话级缓存

- **上游依据**：`t3code/packages/provider-acp/src/server/adapter.ts:819-829`（`selectPermissionOptionId` 将 T3 UI 的 `"accept"`、`"acceptForSession"`、`"decline"` 分别映射到 `"allow_once"`、`"allow_always"`、`"reject_once"`）。
- **强约束**：`ACP_PERMISSION_OPTIONS` 必须完整下发这 3 个 `kind`；若漏掉 `allow_always`，用户在 T3 点击「Accept for Session」会因找不到 `optionId` 被当作 `cancelled` 拒绝。选中 `allow-always` 后，`src/acp.mjs`（`v0.3.0` 默认 `GEMINI_WEB_ACP_STRICT_PERMISSION_GRANTS=1`）仅按无元字符安全 Shell 子命令（如 `cmd:git:status`、`cmd:npm:test`）或 `realpathSync.native` 根目录内纯 `edit` 细粒度缓存授权，永不缓存 `delete`、`openWorldHint: true` 或解释器/管道命令（设为 `0` 可回退至旧版 `${source}:${toolName}` 粒度）。

### 3. 未折叠软链路径 `locations` 与 `ToolKind` 映射

- **上游依据**：`t3code/packages/provider-acp/src/server/clientPolicy.ts:21-72, 169-203`。
- **强约束**：
  - `resolvePermissionLocationPath` 拼接相对路径时只做 `${cwd}/${trimmed}`，**绝不提前调用 `path.resolve` 做词法 `..` 折叠**。例如 `workspace/link/../secret.txt` 必须保留 `link/..` 交由 T3 宿主侧的 `realpathSync.native` 解析真实软链目标，否则词法折叠会抹掉软链逃逸路径。
  - `describeToolCall` 将 WebCodex `edit_project_files` 映射为 `kind: 'edit' | 'delete' | 'move'` 并附带 `locations: [{ path }]`（使 T3 `auto-accept-edits` 与 `workspaceWrite` 策略生效）；`run_shell` / `stop_job` 映射为 `kind: 'execute'`；只读工具映射为 `kind: 'read' | 'search'` 且不弹审批。

### 4. T3 原生 MCP 工具卡片身份识别

- **上游依据**：`t3code/packages/provider-acp/src/server/runtimeModel.ts:1091, 1120-1160`（`extractMcpToolCallIdentity`）。
- **强约束**：宿主 MCP 工具在 `tool_call` 通知与 `session/request_permission` 中统一输出 `title: "<tool> (<server> MCP Server)"` 与 `_meta: { serverId, toolName }`，让 T3 UI 渲染原生 MCP 服务器徽标与工具名，而非退化为未知命令卡片。

### 5. `session/load` / `session/resume` 内存态 `mcpServers` 重挂载与凭据隔离

- **上游依据**：`t3code/packages/provider-acp/src/server/adapter.ts:6543-6554`。
- **强约束**：
  - 已落盘 SQLite 的历史会话在 `session/load` 或 `session/resume` 后 `session.persisted === true`，首轮 `session/prompt` 不会再走 `createSession`。因此 `acp.mjs` 在每次 `submitTask` 时都会同步携带 `mcpServers: session.mcpServers`，由 `WebTaskCoordinator.submit` -> `SessionMcpRegistry.setServers` 按幂等签名热挂载，保证守护进程重启后恢复历史线程仍能调用 T3 MCP 工具。
  - `mcpServers` 的 `env` 可能携带 `T3_ACP_MCP_AUTHORIZATION` 等短期敏感凭据，只允许保存在 `SessionMcpRegistry` 内存中，严禁写入 SQLite、提示词或日志文件；仅支持绝对路径 `stdio` 传输，遇到实验态 `type: 'acp'` 描述符自动忽略且在会话建立阶段保持零副作用。

### 6. 多模态图片输入与 MCP 截图自动回传契约

- **上游依据**：`t3code/packages/provider-acp/src/server/adapter.ts:6527, 7124-7128` 与 `Krittof/gemini-web-bridge-cli/extension/src/content/bridge-dom.js:924-1000`。
- **强约束**：
  - `initialize` 返回 `agentCapabilities.promptCapabilities.image: true`。
  - `extractPromptPayload` 支持 `ContentBlock::Image`（`{ type: 'image', mimeType, data, uri? }`）与二进制资源块（`{ type: 'resource', resource: { mimeType, blob, uri? } }`），仅接受 `image/png`、`image/jpeg`、`image/webp`、`image/gif`，单轮最多 `4` 张，单张解码后上限 `10 MiB`；纯图片无文本提示自动补齐 `'Analyze the attached image(s).'`；图片字节仅驻留当步 `taskRuntimeOptions` 内存，不落盘 SQLite。
  - 当宿主 MCP 工具（如 T3 的 `preview_snapshot`、`device_screenshot`）在 `tools/call` 结果中返回 `type: 'image'` 或 `resource.blob` 图片块时，`src/mcp-stdio.mjs` -> `src/harness.mjs` -> `src/daemon.mjs` 会自动把最多 4 张截图挂到下一步 ReAct 的 `SEND_TURN.images`。
  - `extension/content.js` 在 `clearEditor` 之后、`insertText` 之前执行 `attachImages`：优先通过 `DataTransfer` + `ClipboardEvent('paste')` 粘贴 `File` 并等待预览节点出现；若未出现预览则回退到 `<input type="file">`，并等待输入框内上传 Spinner 完全消失后再点击发送。若两条路径均未挂载成功则立即报 `ERR_IMAGE_UPLOAD_FAILED`（上传超时报 `ERR_IMAGE_UPLOAD_TIMEOUT`），绝不静默丢图发送。

### 7. 页面原生 `remy-confirmation-card-v2` 确认卡片接管与可选宿主路由

- **机制**：当 Gemini Web 页面弹出可见的 `remy-confirmation-card-v2` 确认卡片且包含非拒绝按钮（由 `DENY_LABEL_RE` 排除 `deny|decline|cancel|reject|拒绝|取消|不允许`）时，`extension/content.js` 绝不自主盲点，而是按指纹去重上报 `APPROVAL_REQUEST`（卡片消失时上报 `APPROVAL_CARD_CLEARED`）。
- **`v0.3.0` 默认人工聚焦确认**：为防止宿主 `full-access` 模式在 1ms 内静默代点 Google 原生安全确认卡，默认不发送合成点击，而是向宿主推送 `in_progress` 通知并通过 `FOCUS_TAB` + `focusManagedWindow` 唤出对应页签交由用户真实点击，卡片消除后自动标记 `completed` 并继续生成。
- **可选宿主审批回退（`GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1`）**：显式开启时，`WebTaskCoordinator` 路由到 `requestToolPermission`（`source: 'native_card'`、`_meta: { kind: 'native_confirmation' }`，**永不跨不同卡片指纹做 `allow-always` 会话级免审缓存**），宿主允许后下发带 `fingerprint` 校验的 `APPROVE_CARD -> GWA_APPROVE_CARD`（仅匹配 `Allow once` 类按钮），拒绝或无法消除卡片时立即报 `ERR_PERMISSION_DENIED` 并下发 `CANCEL_TURN`。

## 三、并行分支（`feat/t3-acp-mcp` 与 `feat/thin-host-pipes`）合入闭环记录

两个从 `38e1988` 分叉的并行分支已完成逐项人工合入与全量契约校验：

1. **完整保留 `feat/t3-acp-mcp` (`c5f343f`) 的全部增量能力**：思考文本 `Gemini 说` 内联说话人标签剥离（`bca96fe`）、`session/load` 立即调用 `backend.updateSession(sessionId, { mcpServers })` 热重挂（`ac29fbc`）、无 WebCodex 项目目录时依然注入宿主 MCP 工具提示词、页面原生 `remy-confirmation-card-v2` 确认卡片宿主审批路由（`a9d1e5b`）、同轮流式文本稳定 `messageId` 与行内反引号不收缩修复（`39348b9`）、以及思考流改写按 `replace` 分段不切碎英文单词（`c5f343f`）。
2. **完整保留 `feat/thin-host-pipes` (`9a28365`) 的三条极薄管道与反假绿加固**：`matchesManagedBrowserProcessInfo` 纯谓词无条件反例单测、严格嵌套 `RequestPermissionResponse`（扁平负载一律 fail-closed）、`allow_once` / `allow_always` / `reject_once` 三选项、WebCodex `kind` + 未折叠软链 `locations` 映射、`readOnlyHint` 免审、以及 Pipe 2 多模态图片输入与 MCP 截图自动视觉回传（`f566a05`）。
3. **清理重复 API 别名**：按交接清单删除了冗余的 `answerHostToolPermission` / `requestHostToolPermission`，统一收敛至单一的 `answerToolPermission` / `requestToolPermission`。

## 四、反假绿验证矩阵

为杜绝因沙箱环境限制使用 `t.skip` 掩盖业务判断缺陷，核心判定逻辑均已抽离为无副作用纯函数，在任何环境都无条件执行正反例断言；受操作系统内核限制的探针仅跳过探针本身，并在宿主机终端执行实机回归：

| 验证项 | 沙箱内无条件单测覆盖 | 宿主机终端必跑验证 |
|---|---|---|
| 托管浏览器进程归属校验 | `matchesManagedBrowserProcessInfo` 覆盖路径含空格、`/default` vs `/default-other` 前缀碰撞、`--type=renderer` 子进程排除、`pgid`/`pid`/`executable` 不匹配反例 | 在非沙箱终端跑 `npm test`，确认 `/bin/ps` 真实进程表探针不再 skip |
| ACP v1 嵌套权限审批、软链透传与原生卡片路由 | `parseAcpPermissionDecision` 嵌套正例 + 扁平假绿反例、`allow-always` 会话缓存（排除 `native_card`）、`describeToolCall` `link/..` 未折叠路径断言、`APPROVE_CARD` 仅在允许后点击 + 纯拒绝按钮防误触 | 在 T3 Code 中触发一次文件编辑与「Accept for Session」验证真实审批交互 |
| 宿主 Stdio MCP 挂载与恢复 | `test/mcp-stdio.test.mjs` + `test/acp-host-mcp.test.mjs` 真实子进程 JSON-RPC 握手、`readOnlyHint` 免审、密钥脱敏、`session/load` 重挂载、无 WebCodex 项目时独立注入 | 在 T3 Code 线程内调用 `t3_project_list`、`t3_worktree_status` 或 `delegate_task` |
| 多模态图片输入与 MCP 截图回传 | `extractPromptPayload` 正反例、端到端 `preview_snapshot` 截图二次回传断言、`content.js` `DataTransfer` 粘贴 + `<input type="file">` 兜底 + Spinner 等待 + `ERR_IMAGE_UPLOAD_FAILED` 熔断 | `launchctl kickstart` 重启守护进程并刷新 Chrome 158 扩展后，在 T3 Code 发送带截图提问，确认 Gemini Web 输入框出现缩略图且回复准确描述图片内容 |

宿主机非沙箱全绿回归与 `launchd` 托管重启命令（零跳过、零失败）：

```bash
cd <repo-root>
npm test
launchctl kickstart -k gui/$UID/com.local.gemini-web-acp.daemon
```
