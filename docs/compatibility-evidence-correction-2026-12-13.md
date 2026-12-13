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

## 仍需验证

- 真实登录页面中模型菜单的内容、打开时机与空列表原因。
- 真实模型切换、两会话并发轮换、隐藏窗口，以及 WebCodex 实际工具调用。
- 原生 MCP 授权卡片行为；不得在没有明确授权时自动批准真实权限。
- 由 T3 Code、Orca 各自发起的真实端到端会话。
- `upstreams.lock.json` 中 Orca 的 `spawnFlags` 当前写有 `--experimental-acp`，与此前检查本机 Orca 的 `--approval-mode default` 不一致；需核实字段语义及目标版本后再修改。
