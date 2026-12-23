# 连接聊天渠道

先在[本地终端](setup.md)配置模型。请用同一系统账户和 `PIA_HOME` 绑定自己的账号。多个渠道可以同时运行，分别保留对话、任务和提醒，共享工作区、长期记忆和系统权限。

## 启动与查询

从源码运行时，把下文命令开头的 `pia` 换成 `bun run pia`。扫码完成后运行 `bun run pia serve`，保持前台进程运行，在另一终端查询状态。新增绑定后在空闲时按 Ctrl+C 停止并重新启动。

如果使用 [systemd 常驻部署](deployment.md)，首次启动请按部署指南启用服务。新增绑定后先确认各渠道没有活跃任务，再执行 `systemctl restart pia`（用户服务用 `systemctl --user restart pia`）。

用 `pia channel --help` 查看用法。`pia channel <telegram|wechat|qq> status` 查询对应渠道，也可将 `status` 换为 `tasks`、`jobs`、`schedules`、`runs` 或 `outbox`。`pia status` 等原有查询仍指向 Telegram。Telegram 使用下文的环境变量配置，微信和 QQ 使用扫码登录。

## Telegram

先在 TUI 里确认模型可用，再通过 [BotFather](https://t.me/BotFather) 创建专用 Bot。使用 Long Polling，无需公网端口。请确保该 Bot 没有启用 Webhook，也没有其他程序在轮询。

运行 `pia setup`，选择添加聊天渠道，在 Telegram 上按空格选中后回车。隐藏输入 Bot Token，按提示在 3 分钟内用本人账号私聊 Bot 发送完整的 `/start 配对码`。不要转发或分享配对码。回到终端确认账号 ID 和授权后，向导将令牌、账号 ID 和起始位置写入 `~/.pia/telegram.env`（权限 `600`）。配对会确认此前的更新，请使用新建的专用 Bot。已有配置文件或同一个 Bot 的聊天数据库时不会覆盖或改绑。

也可手动在 `~/.pia/telegram.env` 或启动环境中设置以下变量。已设置环境变量 `PIA_TELEGRAM_TOKEN` 时使用启动环境，否则 `pia serve` 读取文件。文件应归当前运行账户所有，权限设为 `600`。

```dotenv
PIA_TELEGRAM_TOKEN=<BotFather 提供的令牌>
PIA_TELEGRAM_OWNER=<你本人的 Telegram 数字用户 ID>
# 可选，默认使用进程本地时区
# TZ=Asia/Shanghai
# 可选，仅 Telegram 使用，模型和工具不受影响
# PIA_TELEGRAM_PROXY=http://host:port
```

`PIA_TELEGRAM_OWNER` 是个人 ID，不能填写用户名或 Bot ID。只接受该用户本人在对应私人对话中发来的消息。首次启动会把 Bot 与用户绑定到本地数据库；如果需要改绑，请使用新的 `PIA_HOME`，避免混用旧用户的记忆和待发消息。

```sh
bun run pia serve
```

向 Bot 发送 `/start` 测试连接，再发送文字或带说明的截图、文件。空闲时连续消息按顺序合并，通常在停止输入 5 秒后处理，最长聚合 8 秒，每批最多 16 条。回复消息时，优先传入你选中的引用片段，否则引用原文、说明或文件名，最多 1500 个字符。模型回复中的标题、强调、代码块和 HTTP(S) 链接转换为 Telegram 原生格式，格式被拒绝时回退到纯文本。

### 图片和文件

每批附件最多 20 MiB，下载后保存在工作目录的 `uploads/` 下，使用随机目录和消息编号命名，不会自动清理。视觉模型会直接接收该批次中累计不超过 8 MiB 的 JPEG、PNG、WebP 图片，图片可能留在 Pi 会话历史中。其余文件由模型按需使用工具读取，能否解析具体格式取决于已安装的工具。请避免发送敏感信息。任一附件下载失败时整批请求不交给模型；请连同说明一起重发。`/stop` 可中断下载。

可以说「把结果整理成 CSV 发给我」。主助理的 `send_file` 可直接交付绝对路径或相对工作目录的路径（如 `./结果.csv`），裸文件名仍从 `exports/` 取。只向绑定私聊发送非空普通文件，最多 20 MiB，拒绝文件符号链接、硬链接和 pia 凭据配置。图片也作为原文件发送，只附文件名。发件箱在入队时保存副本，发送成功后删除副本，保留原件。`/resend` 使用入队时的内容。

## 微信

> 实验性功能，仅支持文字私聊。

参考腾讯发布的 [OpenClaw 微信插件](https://github.com/Tencent/openclaw-weixin) 2.4.10 实现 iLink HTTPS 长轮询。pia 直接连接微信服务，无需安装 OpenClaw 或开放公网端口。独立客户端的兼容性、登录有效期和主动消息限制以微信实际行为为准。

在运行服务的同一账户、同一 `PIA_HOME` 下使用交互终端。微信和 QQ 均可直接在终端显示登录二维码，无需额外安装系统工具。

```sh
pia channel wechat login
# 用自己的微信扫码；如需验证码，只在该终端输入。确认本人操作后输入 YES。
# 启动或重启服务后，在另一终端检查：
pia channel wechat status
```

绑定后先从微信发一条文字消息，以建立回复上下文。只处理扫码账号发来的私聊文字，暂不支持微信图片、语音、文件和群聊。凭据保存在 `wechat.json`（600），`wechat.sqlite` 含会话令牌，备份也须保密。授权的账号可以操作本机工具，勿分享二维码。登录失效后重新扫码；不允许原地换绑其他账号。

微信可用 `pia channel wechat tasks`、`jobs`、`schedules`、`runs`、`outbox` 查询（各命令都加 `pia channel wechat` 前缀）。Webhook 保留在 Telegram 渠道。微信会话过期可能导致提醒或后台回复无法送达；仅有成功状态而没有消息编号时记作未确认。

## QQ

> 实验性功能，仅支持文字私聊。

使用[腾讯官方 QQ Bot](https://bot.q.qq.com/wiki/agent-qqbot/) 扫码连接器和 Node.js SDK，以 WebSocket 收消息，无需公网端口。使用运行服务的账户和同一 `PIA_HOME`，在私人终端运行：

```sh
pia channel qq login
# 用本人手机 QQ 扫码，按提示选择或创建机器人。
# 如终端显示一次性口令，用本人 QQ 私聊发给机器人。确认本人操作后输入 YES。
# 启动或重启服务后，在另一终端检查：
pia channel qq status
```

看到 `QQ WebSocket：connected` 后私聊机器人发送 `/start`，再试「一分钟后提醒我喝水」。只处理绑定账号的私聊文字，忽略群聊和其他人。请勿分享二维码或口令。凭据存于 `qq.json`（600），数据库 `qq.sqlite` 绑定机器人和用户身份，不支持原地换绑。QQ 有独立会话、任务和提醒，与其他渠道共用工作区和记忆。可用 `pia channel qq tasks`、`pia channel qq schedules` 和 `pia channel qq outbox` 检查。

普通回复在有效期内关联原消息。后台汇报、提醒以及超出回复窗口或条数的内容走主动发送，受 QQ 权限、用户设置与限流影响。未确认送达时先查 `/outbox`。SDK 会尝试断线续连；服务离线期间的消息能否补齐取决于 QQ 网关。

## 消息投递与重试

SQLite 收件箱将轮询进度与收到的消息一起提交。重启后继续处理排队消息、发送待投递回复；执行中断时提示用户核对，避免自动重复执行。Telegram 限流会按提示等待后再发。普通回复发送结果不明时保留记录，等待手动补发。

模型服务限流与 Telegram 发送限流分开处理。模型返回限流、认证或连接错误时，主助理会提示核对已执行的步骤，不向聊天转发原始错误。追问文件是否送达时，主助理可按发送时的发件箱编号查询回执；过期或缺少记录时无法确认。

到点提醒遇到网络错误或 Telegram 5xx 时，在失败后分别等待 5 秒、30 秒，最多自动重试两次。重试期间其他回复仍可发送。如果原消息已送达但回执丢失，可能收到重复提醒。Telegram 明确限流（429）时暂停整个私聊的发送，重启后继续遵守剩余等待时间。服务退出时中断的发送和缺失回执的普通消息保留供手动核对。主助理可查询最近的提醒投递状态；Telegram 确认接收不代表用户已读。历史版本未关联提醒编号的异常消息可用 `/outbox` 查看。

[文档目录](README.md) · [返回项目首页](../README.md)
