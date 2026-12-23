# Debian / systemd 常驻部署

以下安装方式复用容器内 root 的 Bun 和 `~/.pia`，不创建新账户。**仅适用于愿意把整个容器交给 Agent 使用的环境**。避免挂载宿主敏感目录、容器管理套接字或共享凭据。普通账户也可以直接按[渠道指南](channels.md)中的方式运行 `bun run pia serve`。

在固定源码目录（例如 `/opt/pia`）中运行：

```sh
sh deploy/install.sh
pia                     # 首次配置模型，或直接配置 ~/.pia 下的 Pi 模型与认证文件
pia -p "回复 pia 就绪"
```

将[Telegram 环境变量](channels.md#telegram)写入 `/root/.pia/telegram.env` 并设为 `600`。安装后的 `pia` 不自动加载当前目录的 `.env`；服务由 systemd 读取该文件。手动运行 `pia serve` 时需要自行导出变量。

安装脚本生成的服务要求 `/root/.pia/telegram.env` 存在。如果只使用微信或 QQ，先按[渠道指南](channels.md)扫码绑定，再用 `touch /root/.pia/telegram.env` 创建空文件，执行 `chmod 600 /root/.pia/telegram.env`。

```sh
systemctl enable --now pia
systemctl status pia
journalctl -u pia -f
```

更新时在同一目录重新运行安装脚本，再执行 `systemctl restart pia`。脚本只更新生产依赖、入口和服务定义，保留已有认证、会话和数据库。复制容器快照时避免两个实例同时轮询同一 Bot。

## 查看常驻服务

以下不带渠道名的状态查询默认连接 Telegram。微信和 QQ 请使用 `pia channel wechat status` 或 `pia channel qq status` 等[渠道命令](channels.md#启动与查询)。

```sh
pia doctor       # 本机依赖、配置文件权限、服务连接
pia status       # 主会话、模型、轮询健康、限流、运行中的任务和投递计数
pia tasks        # 最近任务及状态
pia jobs         # 后台命令状态
pia schedules    # 定时安排
pia runs         # 定时 Worker 触发记录
pia outbox       # 提醒、投递异常和最近 10 条成功回执的编号
pia events       # 入口规则和 Webhook 地址，不含令牌
pia event-history # 最近事件、分发批次和任务编号
pia logs -f      # 跟踪 systemd 的 pia 服务日志；省略 -f 看最近 80 条
```

Telegram 状态查询通过 `$PIA_HOME/run/admin.sock` 联系正在运行的实例，微信和 QQ 分别使用 `wechat/run/admin.sock` 和 `qq/run/admin.sock`。目录权限 `700`，套接字权限 `600`，仅本机可用。套接字还支持[切换模型](models.md)，Telegram 的套接字可通过 `pia emit` 提交事件。状态查询不调用模型，也不会打开第二份任务数据库。`doctor` 不读取密钥内容，不主动联网验证模型或 Telegram；无法连接服务时返回非零退出码。任务、命令标题和定时安排可能含私人信息。

## 跟踪消息与投递

查一次对话时，在 `pia logs` 中从 `Telegram input` 找到 `update`，跟随会话、工具和 `task`、`job`、`schedule` 编号，再用 `reports` 和 `outbox` 编号关联回复与 Telegram 回执。宿主追踪日志省略消息正文、命令参数和工具输出。日志留存由 systemd 管理，扩展自行打印的内容不受此约束。

`waitMs` 是从第一条输入入库到领取的时间（包括聚合及排队），`turnMs` 是处理到回复入队的时间，`sendMs` 是单次成功发送的耗时。发件箱排队或重试等待时间另计。数据库保留最近 1,000 条成功投递的编号、时间和是否为文件的标记，不保留已发送的文件副本。

[文档目录](README.md) · [返回项目首页](../README.md)
