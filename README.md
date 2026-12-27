<p align="center">
  <img src="docs/pia-logo.svg" width="128" height="128" alt="pia">
</p>

<h1 align="center">pia · Pi Assistant</h1>

**一个运行在你自己机器上的个人 AI 助理。** 在 Telegram、微信或 QQ 里交代任务，pia 在后台处理，做完回到原来的对话告诉你。等结果时，你可以继续聊天、补充要求，或交代下一件事。

[快速开始](#快速开始) · [连接聊天渠道](#连接聊天渠道) · [常驻部署](docs/deployment.md) · [全部文档](docs/README.md)

## 试着这样和 pia 聊

> **你**：帮我在后台整理这周的会议笔记，列出还没做完的事，别改原文件。
>
> **你**：对了，只看 Markdown，每条待办都附上出处。
>
> **你**：明早九点提醒我跟进这些事。

下次打开同一段私聊，可以直接问「上次整理的待办在哪里？」。你也可以让 pia 记住长期偏好，比如「以后周报先列风险，再写进展」。这些记忆保存在本机的 Markdown 文件里，你可以随时查看和编辑。

也可以交代「等这个项目发布稳定版，帮我评估能不能升级」。pia 可以把事项记在共享的 `TODO.md`，有合适的检查时间时安排一次[后台跟进](docs/automation.md)，有进展再回到原来的私聊。用 `/wakes` 查看安排，`pia wake off` 暂停所有渠道的自主跟进。

## 快速开始

> [!WARNING]
> pia 可以用运行账户的权限读写文件、执行系统命令，访问范围不限于工作目录。请只绑定自己的账号，建议在专用容器或权限合适的账户下运行。对话和文件内容可能发送给你选择的模型服务。
> [联网搜索](docs/mcp.md) 默认使用 Exa，API Key 可选。运行 `pia setup` 或 `pia mcp` 可独立启停 Exa、Tavily 和 Brave Search。查询词或网址可能发给多个已启用的服务。

**Linux 一键安装**：

```sh
curl -fsSL https://github.com/kakune55/pia/releases/latest/download/install.sh | sh
```

需要 systemd、curl、tar、sha256sum 和 flock。没有 Bun 时脚本会用 bash 安装 Bun 1.5.0；Debian/Ubuntu 缺少 unzip 时自动通过 apt-get 安装。用当前账户运行，按向导选择安装方式。`pia update --check` 检查版本，`pia update` 安装最新稳定版。[更新与回退](docs/deployment.md#版本更新)。

**从 0.2.4 升级到 0.3.0**：建议先备份，确认各渠道空闲后更新并重启。首次启动会自动扩展渠道数据库。邮箱需单独配置。回退前先取消待执行的 Wake、停用邮件规则并结束临时秘密输入，旧版无法处理这些状态。

**从 0.1 升级**：确认任务空闲，退出本地会话、关闭受管浏览器后重启服务。首次迁移会在 `~/.pia/backups/` 保存旧数据归档，请预留磁盘空间。原有会话、工作区和记忆路径保持不变。[目录、备份和恢复](docs/data.md) · [统一环境变量 `pia.env`](docs/deployment.md#环境变量可选)

从 Git 仓库安装或本地试用时，先准备好 [Bun](https://bun.sh/)（项目使用 1.5.0）和一个可用的模型账号或 API Key。下载仓库后，在项目根目录运行。

**Linux 常驻安装**：运行 `sh deploy/install.sh`，选择当前账户或创建专用 `pia` 用户。向导会引导你配置模型、聊天渠道、MCP 和自启动。之后用 `pia setup` 修改配置，[`pia uninstall` 卸载](docs/deployment.md#卸载)时默认保留数据。详见[安装指南](docs/deployment.md)。

**只在终端试用**：

```sh
bun install --frozen-lockfile
bun run pia model add
bun run pia
```

[模型向导](docs/models.md#添加模型)支持订阅账号登录、API Key 和自定义 OpenAI 兼容接口。按提示连接供应商，选择新会话的默认模型。进入 `pia` 后可以用 `/model` 切换模型，试着发一句「你好」，收到回复后用 `/quit` 退出。

## 连接聊天渠道

本地终端适合配置模型和直接对话。要使用后台任务、定时提醒和主动通知，请选择一个私聊渠道并保持服务运行。三种渠道都无需开放公网端口。

| 渠道 | 支持的消息 | 连接方式 |
| --- | --- | --- |
| [Telegram](docs/channels.md#telegram) | 文字、图片、视频、文件 | 通过 [BotFather](https://t.me/BotFather) 创建机器人，用 `pia setup` 配对 |
| [微信](docs/channels.md#微信)（实验性） | 文字、图片、视频、文件、平台语音转写 | `bun run pia channel wechat login`，用手机微信扫码 |
| [QQ](docs/channels.md#qq)（实验性） | 文字、图片、视频、文件、平台语音转写 | `bun run pia channel qq login`，用手机 QQ 扫码 |

如果没有启用常驻服务，配置好任一渠道后，可在项目根目录前台启动：

```sh
bun run pia serve
```

保持终端打开，私聊发送 `/start`，然后试试「一分钟后提醒我喝水」。如果希望关掉终端后 pia 也能继续工作，见 [Debian 常驻部署](docs/deployment.md)。

多个渠道可以同时使用。**对话、任务和提醒各自独立，工作区和长期记忆共享。** 微信的登录状态和 QQ 的主动消息权限可能影响通知送达，建议先测试再设置重要提醒。

可选：运行 `pia mail setup` 接入一个[共享邮箱](docs/mail.md)，在任一私聊中查信、存草稿、回复或整理邮件。新邮件通知只投递到你选定的渠道。

已有配置时，`pia setup` 打开管理面板。也可以用 `pia model` 搜索和切换模型，`pia mcp` 勾选服务，`pia channel` [管理绑定、暂停或恢复渠道](docs/channels.md#管理绑定)。方向键移动，回车确认，Esc 返回。源码运行时将 `pia` 换成 `bun run pia`。

## 常用私聊命令

| 想做什么 | 发送 |
| --- | --- |
| 查看正在做的事 | `/status`、`/tasks` |
| [切换模型、调整思考等级](docs/models.md) | `/model`、`/thinking` |
| [当前会话和全局用量](docs/deployment.md#存储与用量) | `/usage`、`/usage today`、`/usage all` |
| 查找以前的任务 | `/tasks 周报`、`/task 3` |
| 查看或取消定时安排 | `/schedules`、`/unschedule 2` |
| 停止当前对话中的处理 | `/stop` |
| 取消指定后台任务 | `/cancel 3` |
| 查看更多命令 | `/help` |

`/stop` 会清空待处理的对话消息。已启动的后台任务、命令和定时安排会继续运行。

## 继续了解

- [添加和切换模型](docs/models.md) · [配置记忆和技能](docs/setup.md)
- [后台任务与历史记录](docs/tasks.md)
- [定时检查、周期任务与 Webhook](docs/automation.md)
- [查看服务状态和排查投递问题](docs/deployment.md#查看常驻服务)
- [文档目录与开发指南](docs/README.md)
