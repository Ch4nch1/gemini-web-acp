# 宿主兼容性验证勘误（2026-12-13）

本文件修正 [2026-12-12 验证记录](host-compatibility-2026-12-12.md) 中证据不足的结论。原记录保留供对照；有冲突时，以本文件为准。

## 已观察到的事实及边界

- 一次真实 Gemini 会话经 daemon 和浏览器扩展提交测试提示，返回 `COMPAT_PROBE_OK`，任务状态为 `completed`。观察到一个 `reply_delta` 和一个 `terminal` 事件。这不能证明多次增量流式输出；该次结果也没有独立查询 SQLite 来确认写回。
- 该次真实会话直接调用 daemon，不是由 T3 Code 或 Orca 的界面发起。T3 和 Orca 的验证以源码检查、协议形状请求及替身测试为主，不能视为真实宿主界面端到端通过。
- 品牌版 Chrome 的日志显示 `--load-extension` 被忽略；之后同一托管 profile 的扩展确曾连接并处理真实会话。扩展安装方式没有独立确认，也没有做受控重启来证明手动安装后持久保留。
- 对 `pending_on_installed_event_dispatch_info` 的检查只表明检查时未找到该字段；不能证明它此前不存在，也不能排除 `--disable-extensions-except` 曾产生影响。后来进程不带该参数且扩展可用，但缺少受控对照，不能据此认定因果。
- `isExtensionInstalledInProfile` 的字符串匹配不能证明扩展当前已启用并可运行。原记录建议检查 `Default/Extensions` 和非空 `manifest` 也没有充分依据：unpacked 扩展可以位于该目录之外，配置记录也不一定包含完整 manifest。实际连接状态需另行验证。
- 曾观察到 daemon 报告 `browser.running: false`，而独立检查认为托管 Chrome 进程存活。daemon 持有旧模块是可能解释，但没有通过重启 daemon 并复测来确认；尚不能排除其他原因。
- 真实会话的模型探针返回 `selected: Neon`、`models: []`。原因尚未定位；无法据此断定菜单选择器失效或菜单已成功打开。模型切换仍未实测。
- 隔离 profile 的页面曾呈现空壳或登录提示；观察时间和登录判断不足以证明应用不会渲染。没有证据确认 Keychain 是副本登录状态异常的根因，也不能断言只有原 profile 才能用于登录测试。
- 近期一次 `npm test` 报告 11 个测试通过。这些自动测试不等同于全部真实宿主与浏览器场景通过。

## 模型列表代码观察

`extension/content.js` 先寻找模型按钮，点击后等待 360 毫秒，再从 `.cdk-overlay-container` 收集菜单项并过滤。`listModels()` 即使得到空数组也返回 `ok: true`；调用方 `/models` 显示没有返回模型。以上是当前代码行为，不是空列表根因的证明。模型切换函数在没有匹配项时不会确认切换成功；真实页面的影响尚未验证。

## 测试副作用与当前限制

此前测试启动 daemon 时，即使状态目录是临时目录，也曾重写项目内 `extension/bridge-config.json`；该文件是扩展连接使用的共享配置。不能将这些测试描述为完全不修改项目文件。后续测试应先确认写入目标并隔离配置，避免影响运行中的扩展。

本轮只读检查时，托管 Chrome 进程仍在，18769 端口没有监听。未关闭或重启浏览器，未启动 daemon，也未修改其共享配置。页面加载可能较慢，不应以短等待后的空白页面推断崩溃或未渲染。

## 仍需验证（截至 2026-12-13）

- 真实登录页面中模型菜单的内容、打开时机与空列表原因。
- 真实模型切换、两会话并发轮换、隐藏窗口，以及 WebCodex 实际工具调用。
- 原生 MCP 授权卡片行为；不得在没有明确授权时自动批准真实权限。
- 由 T3 Code、Orca 各自发起的真实端到端会话。
- `upstreams.lock.json` 中 Orca 的 `spawnFlags` 当前写有 `--experimental-acp`，与此前检查本机 Orca 的 `--approval-mode default` 不一致；需核实字段语义及目标版本后再修改。

## 2026-12-14 实机复核补充（v0.3.0）

在托管品牌版 `Google Chrome` 已登录同一独立 Profile、手动刷新 `extension/` 至 `0.3.0` 且 `activeSessionsCount === 0` 的空闲状态下，执行了单次受控实机复核：

### 本轮已实机确认的事项

- **中文 Gemini 4 元素周期表模型菜单探测（解决 2026-12-13 `models: []`）**：
  - `listModels("task")` 实机返回 `ok: true`，解析出 3 个可用模型项：`日常帮助 — 4 Hydrogen`、`更深入的分析 — 4 Neon`、`代码和复杂工作 — 4 Carbon`。
  - `listModels("chat")` 实机在空白落地页切换至 `对话` 模式，返回 `自动 — 根据需求调整回答` 及上述 3 个 Gemini 4 模型项。（注：首次探测时菜单底部的子菜单触发项 `思考等级` 一并出现在 `models` 末尾；已在 `extension/content.js` 的 `NON_MODEL_MENU_CHROME_RE` 增补 `thinking level` / `思考等级` 过滤并补齐单测，待下次刷新扩展后在浏览器侧生效。）
- **真实页面模型切换（`Neon -> Hydrogen`）**：
  - 复核前页面当前模型为 `Neon`；经 ACP `session/set_config_option` 设为 `Hydrogen` 并完成一轮真实生成后，后续探针独立回读页面选择器显示 `selected: "Hydrogen"`。
- **`scripts/journeys/t3-journey.mjs --real` 双轮 ACP stdio 子进程端到端验收通过**：
  - 真实拉起 `src/cli.mjs acp` 子进程完成 `initialize`、`session/new`、`mode=chat`、`model=Hydrogen` 及 `/models` 斜杠命令探测（`modelsProbed: true`）。
  - 第 1 轮在新标签页（`newChat: true`）提交项目参考标签并流式收回 `READY`；独立查询 `/internal/session/:id` 确认 SQLite `turns === 1` 且 `conversation_url` 已从 `/app` 迁移并持久化为 `/app/<conversation-id>`。
  - 第 2 轮复用同一 `conversation_url`（`newChat: false`）准确召回第 1 轮随机生成的 `ACP-<HEX>` 标签（`recalledCode: true`），独立查询 SQLite 确认 `turns === 2` 且 `conversation_url` 未发生漂移（`sameConversationUrl: true`），随后完成 `session/close` 与临时会话页签清理。（注：初版负面祈使英文提示词 `Do not use files or tools. Remember this code...` 在中文 `4 Hydrogen` 下触发了网页前端预设拒答，改为自然会话连通性标签表述后单次无重试通过。）
- **`/internal/quota` 官方 5 小时与每周用量限额实机抓取通过（`2422f7c`）**：
  - 初次探测返回 `found: false` 的根因已定位并修复：(1) 旧实现新建 `active: false` 的 `/app` 后台页签连点三层 CDK 菜单（`主菜单 -> 设置和帮助 -> 用量限额`），受后台页签限流与路由切换时序影响；现改为直达 `https://gemini.google.com/usage`，在空闲受管窗口内执行 `activateTabQuietly` 静默解限流并在关闭临时页签前恢复原 `previousActiveTabId`（零 macOS 焦点抢占，且在池内有会话 `generating: true` 时保持后台不抢占）；(2) 菜单子项 `思考等级` 已在 `NON_MODEL_MENU_CHROME_RE` 过滤，配额百分比正则已兼容小数百分比与 `还剩` 文案。
  - 在 `chrome://extensions` 重载解包扩展后实机调用 `/internal/quota`，单次返回 `ok: true, found: true`，完整解析出 `five_hour`（`status: "ready"`、`used_percent` / `remaining_percent`、`reset_display` 当日时间）与 `weekly`（`status: "ready"`、`used_percent` / `remaining_percent`、`reset_display` 跨周日期时间），探测后临时 `/usage` 页签自动回收且原活动页签保持不变。
- **配置隔离与契约锁定核实**：
  - 测试与替身旅程均已隔离临时状态目录，不再在单测中覆写共享连接配置；`upstreams.lock.json` 中 Orca `1.4.301` 的 `spawnFlags` 已核实并对齐为 `["--acp", "--approval-mode", "default"]`。

### 仍属替身与契约验证、尚未从宿主 GUI 实机跑通的边界

- **宿主图形界面与高阶并发场景**：
  - `t3-journey.mjs --real` 验证的是 `src/cli.mjs acp` 真实 stdio 子进程与 daemon/扩展链路，尚不等同于从 T3 Code 或 Orca 图形界面直接发起的多步本地工具调用回合；两会话 `2200ms` 并发轮换与页面原生 `remy-confirmation-card-v2` 授权卡片实机确认仍属于替身与契约验证范围。

## 2026-12-15 封版补充（`v0.3.0` 零 `MAIN` World 加固与长任务稳定性）

- **零 `MAIN` World 原型篡改与 macOS 遮挡防冻结**：移除 `extension/keep-awake.js` 及所有 `world: "MAIN"` 脚本注入；改由 Chromium 引擎层 `--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling`、`open -g -n` 无抢焦点后台拉起、`ISOLATED` world `GWA_TICK_TURN` 心跳及未聚焦 Quill `<p>` `Block` blot 双微任务同步承载，并在真实 `t3-journey.mjs --real` 下完成双轮验收（`turns: 2`、`sameConversationUrl: true`、`recalledCode: true`）。
- **重任务防截断、五段式换页与中途纠错恢复**：补齐 `computeMonotonicStreamDelta` 奇偶感知去格式尾部锚点与 `TURN_DONE` 权威终态回写（解决流式渲染中途 Google Search 包装 `.md:行号` 导致的丢尾）、宿主 8KB 静态 XML 剥离与同页续轮去重、五段式无损换页压缩、CommonMark §4.5 行首锚定围栏以及左到右因果 `nonce` 纠错恢复，全仓 134 项单测与开源卫生门禁全绿。
