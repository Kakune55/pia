# 连接聊天渠道

先在[本地终端](setup.md)配置模型。请用同一系统账户和 `PIA_HOME` 绑定自己的账号。多个渠道可以同时运行，分别保留对话、任务和提醒，共享工作区、长期记忆和系统权限。

## 启动与查询

从源码运行时，把下文命令开头的 `pia` 换成 `bun run pia`。扫码完成后运行 `bun run pia serve`，保持前台进程运行，在另一终端查询状态。新增绑定后在空闲时按 Ctrl+C 停止并重新启动。

如果使用 [systemd 常驻部署](deployment.md)，首次启动请按部署指南启用服务。新增绑定后先确认各渠道没有活跃任务，再执行 `systemctl restart pia`（用户服务用 `systemctl --user restart pia`）。

用 `pia channel --help` 查看用法。`pia status` 按渠道显示服务状态，`tasks`、`jobs`、`schedules`、`runs` 和 `outbox` 同样按渠道汇总。只查一个渠道时用 `pia channel <telegram|wechat|qq> status` 或换成上述查询命令。Telegram 使用下文的环境变量配置，微信和 QQ 使用扫码登录。

## 管理绑定

在 `pia setup` 选择「聊天渠道」，或直接运行 `pia channel`。选择渠道后能查看运行状态、任务、定时安排和发件箱，也能管理绑定。`pia channel list` 显示本地配置，实时连接情况用 `pia status` 查看。

```sh
pia channel list
pia channel qq             # 直接打开 QQ 菜单
pia channel qq disable     # 暂停，保留绑定和历史
pia channel qq enable      # 恢复
pia channel qq login       # 首次绑定或用原账号重新登录
pia channel qq unbind      # 停服后在终端确认解除绑定
```

可将 `qq` 换成 `wechat` 或 `telegram`。暂停和恢复写入 `settings.json` 的 `pia.disabledChannels`，例如 `["qq"]`。**重启服务后生效**。暂停期间不连接该渠道，也不处理它的任务和提醒；恢复后仍可处理积压消息。全部暂停时 `pia serve` 正常退出，恢复后需重新启动。

重新登录保留原绑定身份，Telegram 只更新同一 Bot 的 Token。使用环境变量绑定 Telegram 时，先在来源处移除环境变量才能管理本地凭据。登录和解绑都需要私人交互终端。

**解除绑定**前请停服、退出其他会话并关闭受管浏览器。确认后先创建含凭据的离线备份，再将该渠道的主会话、数据库、定时任务和发件箱移到 `channels/archive/` 下，并移除本地登录文件。新绑定从空会话开始；归档的主会话不再计入全局用量。解绑不能撤销平台端令牌，必要时请在平台端另行撤销。归档与备份均含私人数据，须妥善保管。

解绑不清理共享工作区、记忆、附件或 Worker 文件。**更换实际使用者必须使用新的 `PIA_HOME`**，不要把原数据目录交给其他人。

## 连续消息合并（防抖）

空闲时，pia 默认在最后一条消息到达 **5 秒**后开始处理；每收到一条新消息就重新计时，每批最多 16 条。各渠道独立合并，共用一套时间设置。修改从下一批起生效，不需要重启。正在处理的对话仍按原来的规则接收补充消息，`/stop` 等即时指令不等待。

- 聊天：告诉 pia「把消息合并等待改成 2 秒」或「恢复默认防抖时间」。
- 终端：`pia debounce` 查询，`pia debounce 2` 修改，`pia debounce 0` 取消等待，`pia debounce reset` 恢复默认。
- 配置文件：在 `~/.pia/settings.json` 的 `pia` 对象里设置 `messageDebounce`，单位为秒。已有 `pia` 时合并字段：

```json
{
  "pia": { "messageDebounce": 2 }
}
```

`pia.messageDebounce` 可设为 0 到 60 秒，支持小数。设为 0 时不额外等待，同一批已收到的消息仍可能一起处理。

## Telegram

先在 TUI 里确认模型可用，再通过 [BotFather](https://t.me/BotFather) 创建专用 Bot。使用 Long Polling，无需公网端口。请确保该 Bot 没有启用 Webhook，也没有其他程序在轮询。

运行 `pia setup`，选择添加聊天渠道，在 Telegram 上按空格选中后回车。隐藏输入 Bot Token，按提示在 3 分钟内用本人账号私聊 Bot 发送完整的 `/start 配对码`。不要转发或分享配对码。回到终端确认账号 ID 和授权后，向导将令牌、账号 ID 和起始位置写入 `~/.pia/channels/telegram/telegram.env`（权限 `600`）。配对会确认此前的更新，请使用新建的专用 Bot。已有配置文件或同一个 Bot 的聊天数据库时不会覆盖或改绑。

也可手动在 `~/.pia/channels/telegram/telegram.env` 或启动环境中设置以下变量。已设置环境变量 `PIA_TELEGRAM_TOKEN` 时使用启动环境，否则 `pia serve` 读取文件。文件应归当前运行账户所有，权限设为 `600`。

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

向 Bot 发送 `/start` 测试连接，再发送文字或带说明的截图、文件。回复消息时，优先传入你选中的引用片段，否则引用原文、说明或文件名，最多 1500 个字符。模型回复中的标题、强调、代码块和 HTTP(S) 链接转换为 Telegram 原生格式，格式被拒绝时回退到纯文本。

## 图片和文件

三个渠道均支持私聊收发图片和普通文件。微信和 QQ 的语音消息直接使用平台附带的转写文本，不下载语音。没有转写、收到 Telegram 语音或不支持的视频消息时，会提示重发。斜杠命令和重启确认请用文字发送。

微信、QQ 的附件链接可能过期，请妥善保管含下载凭据的渠道数据库。QQ 发送普通文件需要平台授权。

Telegram 默认把不超过 10 MiB 的 JPEG、PNG 作为照片发送，平台可能压缩图片。需要保留原图或文件名时，请说「按文件发送」。超出照片限制的图片会按文件发送。

默认每批接收最多 20 MiB，分块下载到工作目录的 `uploads/` 下，使用随机目录和消息编号命名，不会自动清理。视觉模型先看 JPEG、PNG、WebP 预览，默认长边最多 1280 像素，按原文件大小累计最多 8 MiB。关闭 Pi 图片自动缩放时直接提供预算内的原图。

主助理和 Worker 使用视觉模型时，可按需用 `view_image` 看本地全图或局部，例如「看右下角的报错」。裁剪坐标以原图左上角为原点，单位是像素。工具读取不超过 20 MiB、1600 万像素的普通图片；大图可能按模型限制缩放。预览和 `view_image` 图片只传给当前轮模型，历史保留文件路径和文字记录。既有历史不改写，其他工具如 `read` 返回的图片仍可能保存在历史中。删除原件后可能无法再次查看。请避免发送敏感信息。

其余文件由模型按需使用工具读取，能否解析具体格式取决于已安装的工具。任一附件下载失败时整批请求不交给模型；请连同说明一起重发。`/stop` 可中断下载。

可以说「把结果整理成 CSV 发给我」。主助理的 `send_file` 可直接交付绝对路径或相对工作目录的路径（如 `./结果.csv`），裸文件名仍从 `exports/` 取。只向绑定私聊发送非空普通文件，默认最多 20 MiB，拒绝文件符号链接、硬链接和 pia 凭据配置。Telegram 按原文件发送，微信和 QQ 将 JPEG、PNG、WebP 作为图片发送，平台可能压缩。发件箱在入队时保存副本，发送成功后删除副本，保留原件。`/resend` 使用入队时的内容。

`send_file` 的副本存放在 `channels/<渠道>/outbox/` 下。每次发送前校验 SHA-256；副本损坏或丢失时需从原件重新发起发送。微信上传时还会暂存一份密文。旧版排队的文件和自动生成的 Webhook 凭据仍可从 SQLite 发送。停服备份时请同时保留数据库和 `outbox/`，回退至旧版本前先处理完待发文件。

### 可选附件设置

在 `~/.pia/settings.json`（或 `$PIA_HOME/settings.json`）的 `pia` 对象里合并 `attachments`，保留其他配置并重启服务。所有渠道共用，省略时使用这些默认值：

```json
{
  "pia": {
    "attachments": {
      "maxReceiveMiB": 20,
      "maxSendMiB": 20,
      "previewMaxEdge": 1280,
      "visionBudgetMiB": 8,
      "minFreeMiB": 256
    }
  }
}
```

收发限制各为 1–100 MiB 的整数，收按批、发按单文件；Telegram 最多收 20、发 50 MiB，其他平台也可能另有限制。预览长边 256–4096 像素。视觉预算 1–32 MiB，自动预览和本轮主动查看分别计算。`minFreeMiB` 为预留空间（0–1048576 MiB）：下载、复制发送快照或暂存微信密文时检查目标磁盘；不足时停止该操作。它不限制终端命令、其他程序或并发写入。`pia storage` 可按类别查看占用。

## 上下文和用量

`/usage today`、`/usage 7d`、`/usage all` 查询[全局用量](deployment.md#存储与用量)，包括其他渠道和 Worker。

私聊 `/usage` 直接显示主会话上下文占用估计、累计 Token（含缓存）和按模型标价估算的费用。没有价格数据时不推算账单。`/status` 还显示版本、运行时间及整个 pia 进程的 RSS。

Pi 自动压缩照常工作。长阶段结束后，主助理和 Worker 可通过 `compact_context` 指定应保留的重点，只压缩自己的会话。主助理在成功回复入队后空闲时执行，新输入优先；Worker 先提交结果或等待问题。摘要可能额外调用模型一次或两次。取消、失败或重启后不补做，不重放任务。压缩后上下文占用可能暂时未知，历史文件不会因此缩小。

## 微信

> 实验性功能，仅支持私聊。

参考腾讯发布的 [OpenClaw 微信插件](https://github.com/Tencent/openclaw-weixin) 2.4.10 实现 iLink HTTPS 长轮询。pia 直接连接微信服务，无需安装 OpenClaw 或开放公网端口。独立客户端的兼容性、登录有效期和主动消息限制以微信实际行为为准。

在运行服务的同一账户、同一 `PIA_HOME` 下使用交互终端。微信和 QQ 均可直接在终端显示登录二维码，无需额外安装系统工具。

```sh
pia channel wechat login
# 用自己的微信扫码；如需验证码，只在该终端输入。确认本人操作后输入 YES。
# 启动或重启服务后，在另一终端检查：
pia channel wechat status
```

绑定后先从微信发一条文字消息，以建立回复上下文。只处理扫码账号的私聊。`channels/wechat/` 内的 `wechat.json`（600）和 `wechat.sqlite` 含凭据和会话令牌，备份也须保密。授权的账号可以操作本机工具，勿分享二维码。登录失效后重新扫码；不允许原地换绑其他账号。

微信可用 `pia channel wechat tasks`、`jobs`、`schedules`、`runs`、`outbox` 查询（各命令都加 `pia channel wechat` 前缀）。Webhook 保留在 Telegram 渠道。微信会话过期可能导致提醒或后台回复无法送达；仅有成功状态而没有消息编号时记作未确认。

## QQ

> 实验性功能，仅支持私聊。

使用[腾讯官方 QQ Bot](https://bot.q.qq.com/wiki/agent-qqbot/) 扫码连接器和 Node.js SDK，以 WebSocket 收消息，无需公网端口。使用运行服务的账户和同一 `PIA_HOME`，在私人终端运行：

```sh
pia channel qq login
# 用本人手机 QQ 扫码，按提示选择或创建机器人。
# 如终端显示一次性口令，用本人 QQ 私聊发给机器人。确认本人操作后输入 YES。
# 启动或重启服务后，在另一终端检查：
pia channel qq status
```

看到 `QQ WebSocket：connected` 后私聊机器人发送 `/start`，再试「一分钟后提醒我喝水」。只处理绑定账号的私聊，忽略群聊和其他人。请勿分享二维码或口令。凭据存于 `channels/qq/qq.json`（600），同目录的 `qq.sqlite` 绑定机器人和用户身份，不支持原地换绑。QQ 有独立会话、任务和提醒，与其他渠道共用工作区和记忆。可用 `pia channel qq tasks`、`pia channel qq schedules` 和 `pia channel qq outbox` 检查。

普通回复在有效期内关联原消息。后台汇报、提醒以及超出回复窗口或条数的内容走主动发送，受 QQ 权限、用户设置与限流影响。未确认送达时先查 `/outbox`。SDK 会尝试断线续连；服务离线期间的消息能否补齐取决于 QQ 网关。

## 消息投递与重试

三个渠道在处理私聊消息时会尝试保持“正在输入”，最终回复生成后再发送。显示效果受平台和网络影响。随时发送 `/status` 可查看处理阶段、已用时间和运行中的后台任务或命令，`/stop` 停止当前回复并清空待处理消息，不取消后台任务。跨日对话会在新一轮输入中标记主会话里可见的上次用户消息时间，按服务时区判断。

微信和 QQ 将 Markdown 链接展开为可见网址，表格按行显示。QQ 优先使用平台随消息提供的引用原文，只有引用编号时尝试从当前进程最近 200 条收发消息中查找。引用最多保留 1500 个字符，只作为背景资料。

SQLite 收件箱将轮询进度与收到的消息一起提交。重启后继续处理排队消息、发送待投递回复；执行中断时提示用户核对，避免自动重复执行。Telegram 限流会按提示等待后再发。普通回复发送结果不明时保留记录，等待手动补发。

模型服务限流与 Telegram 发送限流分开处理。模型返回限流、认证或连接错误时，主助理会提示核对已执行的步骤，不向聊天转发原始错误。追问文件是否送达时，主助理可按发送时的发件箱编号查询回执；过期或缺少记录时无法确认。

到点提醒遇到网络错误或 Telegram 5xx 时，在失败后分别等待 5 秒、30 秒，最多自动重试两次。重试期间其他回复仍可发送。如果原消息已送达但回执丢失，可能收到重复提醒。Telegram 明确限流（429）时暂停整个私聊的发送，重启后继续遵守剩余等待时间。服务退出时中断的发送和缺失回执的普通消息保留供手动核对。主助理可查询最近的提醒投递状态；Telegram 确认接收不代表用户已读。历史版本未关联提醒编号的异常消息可用 `/outbox` 查看。

[文档目录](README.md) · [返回项目首页](../README.md)
