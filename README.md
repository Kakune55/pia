# pia · Pi Assistant

基于 Pi SDK 的个人助理。目标是让主助理在后台工作进行时依然可以和你交谈。

当前是本地技术原型。可用 Pi 原生 TUI 开始和恢复本地对话。Telegram、自动委派、异步终端与任务恢复还在设计阶段。

## 本地运行

使用 Bun 1.5.0，在交互式终端中运行：

```sh
bun install --frozen-lockfile
bun run pia
```

首次使用可通过 Pi 的 `/login` 和 `/model` 配置模型，或使用供应商支持的环境变量。`/quit` 退出。默认工作目录是 `~/.pia/workspace`，本地会话保存在 `~/.pia/sessions/local`，启动时继续该目录最近的会话。用 `PIA_HOME` 指定独立的数据目录。原型阶段请勿同时用两个进程操作同一份会话。

主助理启动时读取工作目录中可选的 `AGENTS.md`（个人约定）和 `MEMORY.md`（重要记忆）。目前关闭了自动发现项目扩展、Skills、提示模板和主题。不要把令牌放在模型上下文文件里。

**权限：** 当前 TUI 直接使用 Pi 的文件和 Shell 工具，具有运行账户的系统权限。工作目录不限制工具访问，提示词中的确认约定也没有强制拦截能力。请使用合适的普通用户或隔离环境运行。

## 开发与验证

```sh
bun run check
bun test
```

离线测试使用 Pi 自带的脚本化模型运行真实 SDK，覆盖角色提示词、资源隔离、并发会话、运行中插入指令、结果唤醒、工具调用、恢复与分叉。测试不需要 API Key，也不评估真实模型的委派判断。

参阅 [设计理念](DESIGN.md)、[架构](ARCHITECTURE.md) 和 [技术备忘](TECHNICAL_NOTES.md)。
