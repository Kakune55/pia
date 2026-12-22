# pia · Pi Assistant

基于 Pi SDK 的个人助理。目标是让主助理在后台工作进行时依然可以和你交谈。

当前原型支持 Pi 原生 TUI 和 Telegram 文字私聊。每个入口独立延续自己的对话。自动委派、异步终端与后台任务恢复还在设计阶段。

## 本地运行

使用 Bun 1.5.0，在交互式终端中运行：

```sh
bun install --frozen-lockfile
bun run pia
```

首次使用可通过 Pi 的 `/login` 和 `/model` 配置模型，或使用供应商支持的环境变量。`/quit` 退出。默认工作目录是 `~/.pia/workspace`，本地会话保存在 `~/.pia/sessions/local`，启动时继续该目录最近的会话。用 `PIA_HOME` 指定独立的数据目录。原型阶段请勿同时用两个进程操作同一份会话。

主助理启动时读取工作目录中可选的 `AGENTS.md`（个人约定）和 `MEMORY.md`（重要记忆）。目前关闭了自动发现项目扩展、Skills、提示模板和主题。不要把令牌放在模型上下文文件里。

**权限：** TUI 和 Telegram 都能使用 Pi 的文件和 Shell 工具，具有运行账户的系统权限。工作目录不限制工具访问，提示词中的确认约定也没有强制拦截能力。请使用合适的普通用户或隔离环境运行。

## Telegram 私聊

先在 TUI 里确认模型可用，再通过 [BotFather](https://t.me/BotFather) 创建专用 Bot。使用 Long Polling，无需公网端口。请确保该 Bot 没有启用 Webhook，也没有其他程序在轮询。

在启动环境中设置两个变量（本地开发可用 Bun 自动读取的 `.env`，请限制文件权限）：

```dotenv
PIA_TELEGRAM_TOKEN=<BotFather 提供的令牌>
PIA_TELEGRAM_OWNER=<你本人的 Telegram 数字用户 ID>
```

`PIA_TELEGRAM_OWNER` 是个人 ID，不能填写用户名或 Bot ID。只接受该用户本人在对应私人对话中发来的消息。首次启动会把 Bot 与用户绑定到本地数据库；如果需要改绑，请使用新的 `PIA_HOME`，避免混用旧用户的记忆和待发消息。

```sh
bun run pia serve
```

向 Bot 发送 `/start` 测试连接，再发送文字。连续消息按顺序合并，通常在停止输入 5 秒后处理，最长聚合 8 秒，每批最多 16 条。上一轮还没结束时，新一批会排队。支持纯文本回复和引用消息编号，暂不解析附件。

- `/status`：查询当前处理状态，无需调用模型。
- `/stop` 或 `/cancel`：立即请求中断当前执行，清空尚未处理的输入。已经发生的文件修改或外部操作不会回滚。
- 服务终端显示更新编号、会话 ID、调用的工具名和投递状态。按 Ctrl+C 停止服务。

SQLite 收件箱将轮询进度与收到的消息一起提交。重启后继续处理排队消息、发送待投递回复；执行中断时提示用户核对，避免自动重复执行。Telegram 限流会按提示等待后再发；发送结果不明时保留记录并停止重发该条，避免重复通知。当前没有自动恢复中断任务或人工补发界面。

## 开发与验证

```sh
bun run check
bun test
```

离线测试使用 Pi 自带的脚本化模型运行真实 SDK，覆盖角色提示词、资源隔离、并发会话、运行中插入指令、结果唤醒、工具调用、恢复与分叉。Telegram 测试使用模拟 HTTP 响应和临时 SQLite，覆盖身份校验、聚合、中断和重启。测试不需要 API Key 或 Bot 令牌，也不评估真实模型的委派判断。

参阅 [设计理念](DESIGN.md)、[架构](ARCHITECTURE.md) 和 [技术备忘](TECHNICAL_NOTES.md)。
