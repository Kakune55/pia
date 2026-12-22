# pia · Pi Assistant

基于 Pi SDK 的个人助理。目标是让主助理在后台工作进行时依然可以和你交谈。

当前原型支持 Pi 原生 TUI 和 Telegram 文字私聊。每个入口独立延续自己的对话。Telegram 服务支持后台委派和任务跟进。本地 TUI 用于对话和配置，暂未接入任务管理。

## 本地运行

使用 Bun 1.5.0，在交互式终端中运行：

```sh
bun install --frozen-lockfile
bun run pia
bun run pia -p "用一句话介绍自己"
```

首次使用可通过 Pi 的 `/login` 和 `/model` 配置模型，或使用供应商支持的环境变量。`/quit` 退出。默认工作目录是 `~/.pia/workspace`，本地会话保存在 `~/.pia/sessions/local`，启动时继续该目录最近的会话。用 `PIA_HOME` 指定独立的数据目录。原型阶段请勿同时用两个进程操作同一份会话。

`-p` 使用新的内存会话，适合通过 SSH 验证模型，读写文件和执行命令仍会影响真实环境。

主助理启动时读取工作目录中可选的 `AGENTS.md`（个人约定）和 `MEMORY.md`（重要记忆）。目前关闭了自动发现项目扩展、Skills、提示模板和主题。不要把令牌放在模型上下文文件里。

**权限：** TUI 和 Telegram 都能使用 Pi 的文件和 Shell 工具，具有运行账户的系统权限。工作目录不限制工具访问，提示词中的确认约定也没有强制拦截能力。请使用合适的普通用户或隔离环境运行。

## Telegram 私聊

先在 TUI 里确认模型可用，再通过 [BotFather](https://t.me/BotFather) 创建专用 Bot。使用 Long Polling，无需公网端口。请确保该 Bot 没有启用 Webhook，也没有其他程序在轮询。

在启动环境中设置两个变量（本地开发可用 Bun 自动读取的 `.env`，请限制文件权限）：

```dotenv
PIA_TELEGRAM_TOKEN=<BotFather 提供的令牌>
PIA_TELEGRAM_OWNER=<你本人的 Telegram 数字用户 ID>
# 可选，仅 Telegram 使用，模型和工具不受影响
# PIA_TELEGRAM_PROXY=http://host:port
```

`PIA_TELEGRAM_OWNER` 是个人 ID，不能填写用户名或 Bot ID。只接受该用户本人在对应私人对话中发来的消息。首次启动会把 Bot 与用户绑定到本地数据库；如果需要改绑，请使用新的 `PIA_HOME`，避免混用旧用户的记忆和待发消息。

```sh
bun run pia serve
```

向 Bot 发送 `/start` 测试连接，再发送文字。连续消息按顺序合并，通常在停止输入 5 秒后处理，最长聚合 8 秒，每批最多 16 条。上一轮还没结束时，新一批会排队。支持纯文本回复和引用消息编号，暂不解析附件。

- `/status`：查询当前处理状态，无需调用模型。
- `/stop` 或 `/cancel`：停止主会话当前执行，清空待处理输入。独立的后台任务继续运行。
- `/tasks`：直接列出最多 30 个任务，优先显示运行、等待和排队中的任务。
- `/cancel 3`：取消编号 3 的任务。已发生的文件修改或外部操作不会回滚。
- 服务终端显示更新编号、会话 ID、调用的工具名和投递状态。按 Ctrl+C 停止服务。

SQLite 收件箱将轮询进度与收到的消息一起提交。重启后继续处理排队消息、发送待投递回复；执行中断时提示用户核对，避免自动重复执行。Telegram 限流会按提示等待后再发；发送结果不明时保留记录并停止重发该条，避免重复通知。当前没有自动恢复中断任务或人工补发界面。

### 试一次后台委派

例如向 Bot 发送「请在后台整理工作目录里最近修改过的文档，列出文件名和每份文档的主题，只读，不修改文件」。等待期间可以继续聊天，或补充「只看 Markdown」。主助理可以通过任务编号转达要求；Worker 可以发回中间发现，或暂停等你回答。结果由主助理汇报。

当前每个 Telegram 实例最多同时运行两个 Worker，其余排队。每个任务使用独立 Pi 会话，共享机器和文件系统。Worker 不能通过任务工具递归委派。任务状态和待汇报事件与 Telegram 收件箱共用 SQLite，详细会话放在 `sessions/workers/`。

重启后，排队任务自动继续，等待中的任务保留原问题。正在运行的任务标为 `interrupted`，请先核实已执行的操作，再要求主助理继续。已取消的任务不能恢复。`/tasks`、`/cancel 编号` 由宿主处理，不依赖模型判断；自然语言委派、补充和汇报效果取决于模型。

## 专用 LXC 部署（Debian / systemd）

以下安装方式复用容器内 root 的 Bun 和 `~/.pia`，不创建新账户。**仅适用于愿意把整个容器交给 Agent 使用的环境**。避免挂载宿主敏感目录、容器管理套接字或共享凭据。普通账户也可以直接按上面的方式运行 `bun run pia serve`。

在固定源码目录（例如 `/opt/pia`）中运行：

```sh
sh deploy/install.sh
pia                     # 首次配置模型，或直接配置 ~/.pia 下的 Pi 模型与认证文件
pia -p "回复 pia 就绪"
```

将上面的 Telegram 环境变量写入 `/root/.pia/telegram.env` 并设为 `600`。安装后的 `pia` 不自动加载当前目录的 `.env`；服务由 systemd 读取该文件。手动运行 `pia serve` 时需要自行导出变量。

```sh
systemctl enable --now pia
systemctl status pia
journalctl -u pia -f
```

更新时在同一目录重新运行安装脚本，再执行 `systemctl restart pia`。脚本只更新生产依赖、入口和服务定义，保留已有认证、会话和数据库。复制容器快照时避免两个实例同时轮询同一 Bot。

## 开发与验证

```sh
bun run check
bun test
```

离线测试使用 Pi 自带的脚本化模型运行真实 SDK，覆盖角色提示词、资源隔离、并发会话、运行中插入指令、结果唤醒、工具调用、恢复与分叉。Telegram 测试使用模拟 HTTP 响应和临时 SQLite，覆盖身份校验、聚合、中断和重启。测试不需要 API Key 或 Bot 令牌，也不评估真实模型的委派判断。

### 可选：真实模型冒烟测试

仅在明确授权的 OpenAI 兼容端点上运行。通过环境变量 `PIA_TEST_KEY` 提供测试密钥，模型需支持工具调用和图片输入：

```sh
bun scripts/live.ts <baseURL> <modelId>
bun scripts/live.ts <baseURL> <modelId> --tasks
```

脚本使用临时数据目录，默认验证 Pi 读取合成文件、重开会话后回忆随机值、识别双色图片。`--tasks` 单独验证主助理委派、Worker 读取随机样本、主助理汇报；Telegram 收发在本地模拟。两种测试都禁用 Shell 和文件写入，且只准读取指定样本。此测试会向指定端点发送请求，默认 `bun test` 不会运行它。脚本中的 256K 是模型配置值，测试不覆盖长上下文极限。

参阅 [设计理念](DESIGN.md)、[架构](ARCHITECTURE.md) 和 [技术备忘](TECHNICAL_NOTES.md)。
