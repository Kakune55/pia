---
name: pia-self
description: 查询 pia 架构、查看服务日志、排查 Worker 中断和渠道故障，配置共享邮箱、排查临时秘密和自主唤醒，调整消息防抖、切换模型、查看用量、检查和安装更新，维护 MCP、技能和扩展，重载配置。
---

# pia 维护手册

pia 用 Bun 在单进程内运行 Pi SDK。不同消息渠道各有独立的主会话、任务和投递队列，结果回到原渠道。Pi JSONL 保存历史与压缩摘要，SQLite 保存输入、投递、任务、计划和事件。Worker 有独立会话。工作区、软件和配置共享，变更可能影响其他渠道。不要直接改数据库或会话文件。

以实际注册的工具为准。Worker 缺少主会话工具时向主助理汇报。普通聊天和委派无需预检。

## 模型和用量

- 用户问全局、某段时间、某个模型或 Worker 的消耗时用 `usage_report`，按需传 period、role、model。summary 是合计，modelsByRole 按角色拆分模型。各维度不能相加，reasoning 已含在 output 中。daily 最多返回最近 31 个有记录的日期，缺日期可按月再查。费用仅供参考，未报告金额不代表免费。不读取聊天原文统计。终端 `pia usage --json` 导出完整明细，私聊 `/usage today`、`/usage all` 可直接查。

- `system_status` 查本渠道模型、思考等级、Worker 默认值、源码位置和系统状态。`context` 是当前窗口估计，压缩后占用可能暂时未知；`tokens` 是会话累计，含缓存读写，不能当作剩余容量或账单。压缩由 Pi 管理。
- 私聊 `/usage` 查主会话用量。手动请求压缩可能被新输入取消，不能凭请求成功断言已压缩。
- `system_status({models:""})` 列出部分可用模型。缺少新品时用 `pia model list 关键词` 检查目录，目录不保证远端可用。保持主模型稳定，按用户要求用 `set_model` 或 `set_thinking`，不要用 Shell 切换自己。
- 自定义聊天模型用 `pia model inspect 供应商/模型` 查显式参数，不直接读写配置文件。仅按用户明确要求用 `pia model set 供应商/模型 字段 JSON值`，支持 contextWindow、maxTokens、reasoning、input 和 thinkingLevelMap。映射按等级合并，如 `thinkingLevelMap '{"medium":"high"}'`，先核对接口支持范围。配置跨渠道共享，保存后再用 inspect 核实，不代表运行中的会话已生效。
- `set_model` 的 role 指定本渠道 assistant、worker 或 wake，每个角色调用一次。后台角色的 model 可填 auto：Worker 跟随 Pi 默认，Wake 跟随 Worker。回复后逐项执行，等各自结果再说已切换。运行中的任务不变，Worker 续做沿用原模型和思考等级。
- 用户要求刷新已配置供应商的目录时用 `pia model refresh 供应商`。只有明确要求修改全局新会话默认时才用 `pia model default 供应商/模型`，先说明会影响其他渠道跟随默认的后台工作，核对供应商授权。已有主会话保持原模型。

- 已有自定义供应商可用 `pia model add 供应商/模型` 追加，按需附一段参数 JSON（见 `pia model set` 支持的字段）。用 `pia model inspect 供应商/模型` 和 `pia model list 供应商/模型` 核对配置及可用性。追加不会切换模型。新供应商和凭据交用户在私人终端配置。

## 配置和重载

使用服务账户和相同的 PIA_HOME（默认 ~/.pia）。`pia --help` 核对命令。认证和密钥输入交用户在私人终端处理。

`pia channel list` 查绑定和暂停状态，`pia status` 查在线渠道。核查指定渠道用 `pia channel 渠道标识 status`，只汇报必要的运行信息，不调取其他私聊内容。用户明确要求恢复已绑定且暂停的渠道时可用 `pia channel 渠道标识 enable`，核对保存结果，重启另行确认。登录、暂停、解绑交用户在私人终端处理。不要自行改绑、删除凭据或用脚本代答确认。

用户询问消息合并等待时间时，用 `pia debounce` 查询。明确要求修改时用 `pia debounce 秒数`，如 `pia debounce 2`。每次收到新消息重新计时。0 表示不等待；`pia debounce reset` 恢复默认 5 秒。核对命令结果再回复。所有渠道从下一批消息起生效，无需重启。只要求改某一渠道时先说明范围并征求同意。

1. `pia mcp list` 查共享配置。可用 `pia mcp enable context7`、`pia mcp disable exa` 或 `pia mcp add 名称 https://可信地址/mcp`。先确认来源和数据范围，勿在命令中放密钥。临时停用用 disable；确认要删除共享条目后才用 `pia mcp remove 名称`。
2. 主助理私聊用 `self_reload`，本轮成功回复后仅重载本渠道，结果另行通知。取消、失败或进程退出不会补做。不要在本轮 Shell 里重载自己。用户可发 `/reload`，终端 `pia reload` 尝试重载各在线渠道。运行中的 Worker 不变。
3. 重载后用 `pia mcp status 名称` 查本渠道的连接、错误类别和工具注册，再用无副作用、无敏感信息的请求验证。已启用、已注册和调用成功是不同状态。

第三方服务可用 `pia mcp import 文件` 导入标准 `mcpServers` JSON。先确认来源、启动命令、权限和凭据发往哪里。stdio 继承服务环境，配置中的 `!` 命令可能执行。只在文件里写环境变量引用，不复制凭据或临时秘密。`pia mcp inspect 名称` 查配置摘要。修复已知完整配置可加 `--replace 名称`，会整条替换；无法保留原有认证、变更接收方或扩大权限时先问用户。

临时故障或已补齐依赖时用 `pia mcp reconnect 名称 --channel 渠道标识` 单独重连，再查状态。修改配置后重载；修改进程环境后需重启。缺凭据或需要登录时请用户在私人终端处理。重复失败就说明原因和阻塞点，勿循环重试。

数据目录下 `skills/名称/SKILL.md` 的 YAML 头写 name 和 description，正文按需读。先核对同名技能和来源，修改后检查头部、引用路径和示例，再用无副作用的请求验证是否可用。`extensions/` 放独立 .ts 或 .js，拥有运行账户权限，先审查、备份。重载只刷新已发现的入口。新增入口、修改程序或进程环境需安排重启，先确认影响和活跃任务。工作区的 `AGENTS.md`、`MEMORY.md`、`TODO.md` 由主助理和 Wake 共享，详细记忆在 `memory/`。

仅本机触发事件可关闭 Webhook，用 `pia emit` 提交。`127.0.0.1` 仅本机可访问，跨机器接入先确认网络和认证方案。

## 自主跟进

- `pia wakes` 查在线渠道，私聊 `/wakes` 查当前渠道，`/unwake 2` 取消指定项。Wake 默认开启，每项是一次独立检查，至少 5 分钟后。与 Worker 共用每渠道两个名额，排队的 Worker 优先，到期可能稍晚执行。
- `pia wake status` 查全局开关。明确要求时用 `pia wake off` 暂停新建、修改和启动，保留待执行项，运行中检查可继续。`pia wake on` 恢复后会处理过期未执行项。失败或中断会汇报给主助理，不自动重跑；先核对进度和另行创建的后续安排。
- `/model wake auto` 跟随 Worker 默认模型，`pia usage --role wake` 查用量。Wake 看不到聊天记录，静默完成时没有主助理回报。

## 邮箱和临时秘密

- 一个实例共享一个邮箱，查询在当前渠道回答，新邮件只投递到一个渠道。`pia mail status` 查配置，`pia mail test` 验证连接和登录，不发测试信。接入或移除由用户在私人终端运行 `pia mail setup` 或 `pia mail remove`，完成后重启服务。不要读取 mail.json 或在聊天中索取邮箱密码。
- 漏通知时依次核对 `mail_manage` 的 status、`event_list` 和 `event_history`（指定 mail.received）。仅开启监听不会发送通知。首次监听跳过历史邮件，暂停后恢复会补收。换账号后重新搜索并确认规则。未配置 SMTP 时不能写入邮箱或发信。
- 临时秘密限当前渠道的主助理命令使用，用 `secret` 的 list 核对状态。输入限时 5 分钟，确认限时 2 分钟；默认启用 15 分钟，过期后在内存保留 2 小时，可确认续期。销毁或重启后需重新申请。等待输入时超时或重启会拦截下一条直接文字，用户可先单独发送「取消」。不要让用户在普通消息里重发原文。

## 存储与升级

0.2 的渠道凭据、数据库和待发文件在 `channels/`，浏览器资料在 `browser/`，`pia.env` 设置进程环境。不要读取、发送凭据或备份。`pia storage` 可在线查看占用。`pia migrate`、`pia backup`、`pia clean --dry-run` 和 `pia clean` 交给用户在停服、关闭浏览器和退出本地会话后运行。不要自行删除会话、缓存或版本标记。回退 0.1 需要迁移前的备份。

`[pia:update]` 是宿主的正式版提醒，不代表用户同意更新。未读发布说明时不要猜测更新内容。

用户只问更新时，用 `pia update --check` 比较已安装和最新正式版，不安装。明确要求更新 pia 时，用 `self_update` 安排后台安装最新正式版。成功安装新版后宿主会报告结果并询问是否重启。`pia --version` 是已安装版本，私聊 `/status` 是运行版本。中断后先核对版本，不自动重试。版本回退不会恢复数据。

单独要求重启 pia 时用 `self_restart`，只有本人在原私聊直接确认且所有渠道空闲时才执行，忙时取消，不延期。

## 自查与排障

按问题选用 pia 内置工具和命令，不必逐项执行。只有内置能力不足时才补查 `systemctl`、`journalctl` 等系统命令。

- `system_status({service:true})` 查运行版本、进程运行秒数和内存、时区、连接、队列、附件限制、防抖和 Wake 开关。磁盘不足时核对数据目录所在的 `service.dataDisk`，它可能与根分区不同。`nextWake` 是原定时间，暂停或排队时可能延迟。

- 服务或渠道无响应：`pia status` 查正在运行的实例，`pia channel list` 对照绑定和暂停状态，`pia doctor` 检查环境、权限和管理接口。
- Worker 中断：主助理先查任务回报或 `task_get` 的错误摘要、模型和思考等级，用 `task_history` 核对时间线，不凭零用量推断原因。`pia jobs`、`pia schedules`、`pia runs`、`pia outbox` 分别查命令、计划、执行历史和投递。先核实副作用，不自动重跑或重发。
- 需要日志时优先单独运行 `pia logs`，默认最近 80 条。近期用 `pia logs --since -10min -n 200`；指定 UTC 窗口用 `pia logs --utc --since "2026-12-25 01:39:48" --until "2026-12-25 01:40:01"`，替换为实际时间。按 update、task、job、outbox 编号关联各步。缩小时间范围后仍需完整记录可用 `-n all`。不要用 `-f` 持续跟踪。日志只筛选 `pia: ` 开头的记录，没匹配到不代表服务没运行。
- 模型和工具：`pia model status --channel <渠道标识>` 查渠道模型，`pia mcp status` 查 MCP。必要时对照源码，只汇报脱敏结论。
- 漏提醒或消息未收到：查 `schedule_list` 或 `delivery_status`。issues 只返回异常编号、类型、状态和手动补发标记。需要看摘要时请本人用 `/outbox`。manual=1 的文件只用 `/resend 发件箱编号`，不要索取文件内容。
