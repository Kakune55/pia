# 本地配置与扩展

## 安装和选择模型

[常驻安装向导](deployment.md)支持当前用户和专用 pia 账户。已安装后可运行 `pia setup`；直接从源码配置可用 `bun run pia setup`。

首次运行按步骤初始化。已有配置时，`pia setup` 打开管理面板，显示默认模型、已启用的渠道、搜索、其他 MCP、防抖时间和代理配置。完成一项后返回面板，可连续修改。方向键移动，回车选择，多选用空格，Esc 返回。选择「继续初始化」可再走一遍向导。

- **模型管理**与 `pia model` 共用菜单，可添加供应商、选择默认模型、调整在线渠道的模型和思考等级。
- **聊天渠道**与 `pia channel` 共用菜单，支持[暂停、恢复、重新登录和解除绑定](channels.md#管理绑定)。
- **联网搜索**和**其他 MCP**独立保存。`pia mcp` 仍可一起配置。
- **数据管理**可查看磁盘占用。备份和清理需要先停服并退出其他会话。受管安装还会显示后台服务入口。
- **环境检查**可补装[辅助工具](deployment.md#辅助工具)。首次初始化也会列出缺少的工具，默认全选，空格切换，确认安装计划后才执行。`pia doctor` 只检查。
- **后台服务**可查看运行状态、重载会话、重启服务或启用自动启动。仅在安装脚本管理的默认数据目录显示。专用账户执行 systemd 操作可能需要管理员权限。

修改渠道绑定、暂停或恢复渠道、修改代理或保存搜索密钥后，向导会在返回管理面板时询问是否立即重启。暂停最后一个渠道时会询问是否停止服务。只改 MCP 开关可直接重载；消息防抖下一批生效。选择「稍后」保留设置，需要时再从「后台服务」操作。

确认重启或停止后会检查各渠道的会话、Worker、后台命令、近期安排和消息投递。忙碌或无法核实状态时取消操作，不会排队重试。v0.2.0 进程不支持向导的检查接口，仍可在聊天中确认重启，也可确认空闲后手动重启。重启成功表示 systemd 已启动新进程，渠道连接情况可用 `pia status` 查看。

只体验本地对话，可使用 Bun 1.5.0，在交互式终端中运行：

```sh
bun install --frozen-lockfile
bun run pia model add
bun run pia
bun run pia -p "用一句话介绍自己"
```

首次使用可通过[模型向导](models.md#添加模型)连接供应商，也可在 Pi 终端界面用 `/login` 和 `/model` 配置模型，或使用供应商支持的环境变量。`/quit` 退出。默认工作目录是 `~/.pia/workspace`，本地会话保存在 `~/.pia/sessions/local`，启动时继续该目录最近的会话。用 `PIA_HOME` 指定独立的数据目录。原型阶段请勿同时用两个进程操作同一份会话。

`-p` 使用新的内存会话，适合通过 SSH 验证模型，读写文件和执行命令仍会影响真实环境。给已有私聊换模型、为后台任务指定模型或添加自定义 API，见[模型配置与切换](models.md)。

## 工作区与记忆

**自定义助理时，通常只需维护 `workspace/AGENTS.md`。** 在这里写称呼、语气、回复格式和工作习惯，下一轮主助理就会读取，无需重启。该文件由各渠道共享，跟随个人数据保留。

维护内置提示词时，`prompts/shared.md` 统一授权、安全和通用工作原则，`assistant.md` 管主助理行为和记忆，`worker.md` 管执行助手。`messaging.md`、`attachments.md` 和 `events.md` 在对应工具可用时加载。参数和调用细节放在工具描述中，pia 维护与排障命令放在按需读取的 `pia-self` Skill。内置文件随程序更新，修改后需重启。

主助理和 [Wake](automation.md#自主跟进) 每轮刷新工作目录中的 `AGENTS.md`（个人约定）、`MEMORY.md`（重要记忆）和 `TODO.md`（未完成事项，自动加载前 12,000 个字符）。可以说「记住我偏好简短的中文回复」或「忘记这条偏好」。主助理按提示词使用文件工具维护 Markdown，较长资料放在 `memory/`，按需用 `rg` 检索。记忆维护取决于模型，修改文件不会删除 Pi 历史。Worker 不自动加载这些文件。不要把令牌放在模型上下文文件里。

`MEMORY.md` 每轮只注入开头 12,000 个字符。主助理可用 `memory_search` 检索完整文件和 `memory/` 下的 Markdown，返回行号和相邻内容。需要安装 ripgrep。关键词按字面匹配，不使用用户输入构造 Shell 命令。缺少 `rg` 时仍可直接读取文件。

## 运行权限

**权限：** TUI 和所有已绑定渠道都能使用 Pi 的文件和 Shell 工具，具有运行账户的系统权限。工作目录不限制工具访问。请使用合适的普通用户或隔离环境运行。

主助理和 Worker 可以在任务范围内安装软件和管理系统，包括重启。`bash` 的常见字面命令仍检查格式化、向设备写入的 `dd` 和递归删除系统或 pia 关键目录。Shell 字面参数和 `read`、`edit`、`write` 会检查是否直接访问 pia 的 `auth.json`、`telegram.env`、`models.json`、`wechat.json`、`qq.json` 等敏感文件。被拦截的操作需用户手动处理。此检查用于减少误操作，可能误判，无法覆盖任意脚本、变量展开、间接访问或其他程序。Shell 仍有账户权限。对外发布、付费等操作依赖对话确认。

## Skills 和 Pi 扩展

pia 不自动发现工作目录中的项目扩展、Skills、提示模板和主题。

将审核过的技能放在 `$PIA_HOME/skills/技能名/SKILL.md`（默认 `~/.pia/skills/`）。例如 `daily-notes/SKILL.md`：

```md
---
name: daily-notes
description: 用户要求汇总当天笔记时使用
---
按日期查找当天笔记，分成已完成、待办和待确认三组。每条附上来源路径。
```

主助理和 Worker 均可创建、修改和移除 Skills 与扩展。Pi 按描述选择技能，使用时才读取正文。Telegram 可直接说「用 daily-notes 整理今天的笔记」。

扩展入口为 `$PIA_HOME/extensions/` 顶层的 `.ts`、`.js` 普通文件，按 Pi SDK 约定默认导出扩展工厂。入口不跟随符号链接，忽略隐藏文件、类型声明和项目内的自动发现目录。变更后在空闲时重启服务或重新启动本地会话。新 Worker 也会加载扩展，已有代码可能被 SDK 缓存。

**扩展与 pia 同进程，在专用 LXC 上拥有 root 权限，可直接访问凭据和网络。** 仅安装可信代码。普通加载错误会记录失败数量。若扩展导致服务卡死或退出，可在服务环境中设置 `PIA_NO_EXTENSIONS=1` 并重启，移除故障文件后再取消设置。这个开关保留 pia 内置工具和 Skills。

[文档目录](README.md) · [返回项目首页](../README.md)
## 共享配置文件

`~/.pia/settings.json` 同时供 Pi SDK 和 pia 使用。Pi 原生字段（默认模型、`httpProxy` 等）保留在顶层，pia 专用设置统一放在 `pia` 对象中。以下是示例，按需合并到现有配置：

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-5.4",
  "pia": {
    "messageDebounce": 5,
    "disabledChannels": [],
    "attachments": { "maxReceiveMiB": 20, "maxSendMiB": 20 },
    "checkForUpdates": true
  }
}
```

升级后首次启动会将旧版顶层的 `messageDebounce.seconds`、`attachments` 和 `checkForUpdates` 一次性迁入 `pia`。已有同名设置时以 `pia` 下的值为准，`attachments` 整组取用。迁移完成后只读取新格式。附件和更新检查设置在重启服务后生效。
