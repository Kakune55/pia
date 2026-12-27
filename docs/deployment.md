# Debian / systemd 常驻部署

## 安装向导

先安装 [Bun](https://bun.sh/)（项目使用 1.5.0）。在可信、可写、路径不含空格的源码目录中，以自己的账户运行：

```sh
sh deploy/install.sh
```

不要给整个安装命令加 `sudo`，否则当前用户就是 root。向导会按需请求 sudo，无法取得所需权限时终止。安装前请取消自定义 `PIA_HOME`。安装中会下载锁定的依赖。

| 选择 | 服务和命令入口 | 数据目录 |
| --- | --- | --- |
| 当前用户是 root | 系统服务，`/usr/local/bin/pia` | `/root/.pia` |
| 当前用户是普通账户 | `systemctl --user`，`~/.local/bin/pia` | `~/.pia` |
| 专用用户 pia | 创建禁止直接登录的 `pia` 账户，系统服务以 `User=pia` 运行，入口为 `/usr/local/bin/pia` | `/home/pia/.pia` |

当前用户方式直接使用源码目录和当前 Bun，请保留二者。root 方式只建议在专用容器中使用。普通用户方式无需 sudo，需在能连接用户 systemd 的登录会话中运行，确保 `~/.local/bin` 在 PATH 中。默认随用户登录启动；可选的 **linger** 会允许该账户的所有用户服务在开机后、退出登录后继续运行，向导通过 sudo 执行 `loginctl enable-linger`。

专用账户方式需要 root 或 sudo，会把 Bun 和程序复制到 `/home/pia/.local/share/pia`，并以 pia 身份安装生产依赖。管理员运行 `pia` 会切换到专用账户，普通用户需要 `sudo -u pia` 的权限。不会迁移原账户的数据，也不会接管同名账户、其他账户的系统服务或手写的同名入口。切换安装方式前请自行备份并迁移。

## 存储与用量

0.2 起数据按用途分目录。升级、离线备份、回退及清理见[数据目录与维护](data.md)。

`pia usage` 汇总当前 `PIA_HOME` 下主助理和 Worker 的用量。服务未运行也能查询。私聊 `/usage` 仍查当前主会话，`/usage all` 查全局，`/usage today --role worker` 只看今天的 Worker。私聊命令不调用模型。也可以直接问「本月主助理和 Worker 各用了多少 Token？分别用了哪些模型？」。

```sh
pia usage                         # 全部历史
pia usage 7d --role worker        # 含今天的最近 7 个自然日
pia usage month --model kimi-coding/k3.2-flash
pia usage 2026-12 --json          # 完整结构化数据，含逐日明细
```

时间范围：`today`、`yesterday`、`week`（本周一以来）、`month`（本月以来）、`7d`、`30d`、`all`、`YYYY-MM`、`YYYY-MM-DD`。按查询进程本地时区和 Pi 记录时间分组。`--role assistant|worker|wake` 与 `--model 供应商/模型` 可以组合。模型优先采用供应商回报的实际型号。终端文字列最近 31 个有记录的日期，私聊列前 10 个模型及最近 7 个有记录的日期。

`--json` 的 `summary` 是总计，`roles`、`models`、`modelsByRole`、`sources`、`kinds`、`daily` 是按不同维度拆分的同一批数据，不要相互累加。主助理含各私聊、本地终端、单次命令及主会话处理的后台通知。Worker 单列，不推测其所属渠道。压缩、分支摘要和工具用量若缺少型号则归入「未标注模型」。

- `total = input + output + cacheRead + cacheWrite`。`reasoning` 只累计已报告的思考 Token，已含在 `output` 中。`cacheReadPercent` 是缓存读取占全部输入（含缓存读写）的百分比，无输入时为 `null`。
- `records` 是 Pi 用量记录数，可能包含多次调用的合并记录。`costUSD` 汇总 Pi 保存的供应商金额或目录估价，缺少报价时可能为零或不完整，不能作为账单。
- 首次查询从 `sessions/` 中的 Pi JSONL 建立 `cache/usage-index.sqlite`，后续按需增量读取。索引不保存聊天内容；删除会话后下次查询移除对应记录。未完整写入的尾行等下一次查询，损坏行计入 `skipped`。单次 `pia -p` 只追加用量元数据到 `state/usage-cli.jsonl`，升级前未保存的单次请求无法补算。

`pia storage` 按会话、附件、发件箱、记忆等类别统计数据目录中的文件占用和所在磁盘可用空间。只检查文件元数据，跳过符号链接，不删除文件。工作目录中自行创建的项目和依赖也会计入。可在[附件设置](channels.md#可选附件设置)中调整预览尺寸、收发上限和磁盘预留空间。

## 环境变量（可选）

终端命令和常驻服务启动时都会读取 `$PIA_HOME/pia.env`，默认是 `~/.pia/pia.env`。用运行 pia 的账户创建，无需修改 systemd 服务文件：

```sh
mkdir -p ~/.pia
touch ~/.pia/pia.env
chmod 600 ~/.pia/pia.env
```

每行写一个 `KEY=value`。含空格或 `#` 的值可加引号，不执行 Shell 命令或展开 `$变量`。例如：

```dotenv
TZ=Asia/Shanghai
OPENAI_API_KEY="替换为自己的密钥"
```

已有进程环境优先（包括空值），`settings.json` 中的 `httpProxy` 仍优先于代理环境变量。`HOME`、`PIA_HOME`、`PI_CODING_AGENT_DIR` 以及版本、服务范围和重启标记不能在文件里改。Telegram 配对仍使用 `telegram.env`，避免重复配置。

文件必须是运行账户拥有的普通文件，不接受符号链接或组、其他用户可访问的权限。环境变量可能被工具和子进程继承，只放可信配置。修改后新命令立即生效；常驻服务需在空闲时重启，`pia reload` 不会重读环境变量。

## 网络代理（可选）

安装向导在模型登录前询问代理地址，例如 `http://192.168.1.1:7890`，回车跳过。之后在 `pia setup` 选择「网络代理」修改，输入 `off` 清除。运行中的服务需重启。LXC 内的 `127.0.0.1` 指容器自身。

配置保存在 `~/.pia/settings.json` 的 `httpProxy`。pia 为进程设置 `HTTP_PROXY` 和 `HTTPS_PROXY`，主助理和 Worker 共用；聊天渠道、MCP 及子进程也可能使用它，分流由代理服务器负责。未配置时保留原有环境。首次下载安装包发生在向导之前。

## 版本更新

正式版服务默认每天检查一次 GitHub 最新正式版的 `VERSION` 文件。启动约一分钟后检查是否到期，网络失败一小时后静默重试。发现比已安装版本更新的正式版时，仅让最近收到本人消息的在线渠道提醒一次，并附发布链接。检查和提醒均不调用模型，提醒会写入该渠道的会话上下文。已安装但尚未重启的版本不会再次提示安装。检查时间和已安排提醒的版本保存在数据目录的 `state/update-check.json`，重启后继续沿用。

版本提醒本身不能执行工具、安装或重启。要关闭自动检查，在 `settings.json` 的 `pia` 对象里加入 `"checkForUpdates": false` 并重启。源码运行或设置了 `PI_OFFLINE` 时不自动检查。

私聊可说「检查一下 pia 有没有新版」或「把 pia 更新到最新正式版」。前者只检查，后者由主助理用 `self_update` 在成功回复入队后启动后台 `pia update`，可用 `/jobs` 查看，结果回到原渠道。取消或失败的对话不会启动安装，中断的更新不自动重试。系统 root 和当前用户安装支持此功能；专用账户安装需管理员执行更新。`/status` 查看实际运行版本。

安装新版后，或让主助理用 `self_restart` 请求重启时，pia 会单独询问。绑定用户在同一私聊中 2 分钟内直接回复「可以」或「确认重启」即可，不要转发或引用。所有在线渠道都会短暂断开。检查对话、Worker、后台命令、待发消息、事件及 30 秒内的安排，有冲突就取消，需重新发起。确认回执发出后再检查一次；通过后正常关闭，systemd 约 15 秒后重新启动，原渠道报告运行版本。旧版首次升级仍需手动重启一次以加载新版服务配置。前台运行不支持自助重启。

一键安装下载 GitHub Release 的版本化源码包，在本机按锁文件安装依赖，由 Bun 直接执行。无需 Git。安装脚本和包均须信任发布者；SHA-256 校验用于发现下载损坏，无法防止发布账户被攻破。

```sh
pia --version             # 当前入口指向的版本，源码安装显示 source
pia update --check        # 查询最新正式版，不安装
pia update                # 更新至最新正式版
pia update v0.2.0         # 指定已发布版本，跨目录版本回退须先恢复旧数据
```

使用原安装账户。系统安装需要 root（可用 `sudo -H pia update`）。更新跳过配置向导，保留服务账户、开机启动设置和 `~/.pia`。旧版入口没有 update 时，请先用一键安装命令选择原安装方式。手工修改的内置提示词或源码不会自动迁移。

更新不打断当前服务。先检查各渠道 `/status`、`/tasks`、`/jobs`，确认空闲后运行 `systemctl restart pia`（用户服务加 `--user`），再运行 `pia doctor`。未运行的服务无需重启。版本号表示命令入口，重启前服务仍使用旧代码。回退会重新下载指定版本，不回滚数据库；升级前先停服备份数据。

安装账户的 `~/.local/share/pia-releases/` 保留下载解压后的源码，专用账户另有独立的运行副本。卸载保留安装账户的源码目录。清理历史版本前请核对启动入口和运行中服务的工作目录。

## Tab 补全

安装或更新入口时会安装 Bash、Zsh、Fish 补全文件，卸载时清理仍带 pia 安装标记的文件。不会修改 Shell 启动配置。重开终端后试 `pia mo<Tab>`；`pia m` 有 `mcp`、`mcp-tools`、`model` 三个候选，Bash 默认连续按两次 Tab 列出。

普通命令和选项由 Shell 直接补全。`pia model use`、`pia model default` 按需查询本地模型目录，`pia mcp enable`、`disable` 和 `remove` 按配置筛选名称。补全不主动访问模型服务。专用账户需要 sudo 时，动态查询不会提示输入密码；权限不足时仍可使用静态补全。

- Bash 自动加载依赖已启用的 `bash-completion`。Debian 上缺少时可安装同名软件包。
- Zsh 依赖 `compinit`。系统安装写入 `/usr/local/share/zsh/site-functions`；用户安装时需在 `compinit` 前把 `${XDG_DATA_HOME:-$HOME/.local/share}/zsh/site-functions` 加入 `fpath`。
- Fish 从系统 `vendor_completions.d` 或用户 `fish/completions` 目录自动加载。

也可以在当前终端手动加载对应脚本：

```sh
source <(pia completion bash)  # Bash
autoload -Uz compinit && compinit  # Zsh 尚未初始化补全时先执行
source <(pia completion zsh)   # Zsh
pia completion fish | source   # Fish
```

## 初始化和启动

安装后自动进入 `pia setup`，也可以单独运行它补充设置。按提示[配置模型](models.md)、[绑定渠道](channels.md)和[选择 MCP](mcp.md)。多选使用空格切换、回车保存。Esc 返回上一级，在主菜单按 Esc 或在交互提示中按 Ctrl+C 退出。已保存的步骤会保留。已有配置时可只修改其中一项。检查只确认本地模型和绑定配置，不调用模型发送测试消息。

### 辅助工具

初始化或 `pia setup` →「环境检查」会列出缺少的辅助工具。能安装的项目默认全选，空格切换，回车查看计划，确认后才安装。跳过不影响聊天。`pia doctor` 只检查命令路径。

- `rg`（ripgrep）为 `memory_search` 搜索记忆内容；`fd`（fd-find）按文件名或路径查找，兼容 Debian 的 `fdfind`。
- `jq` 筛选 JSON，`git` 管理代码版本，`unzip` 解压 ZIP 附件。
- `uv` 隔离运行 Python 脚本和工具。Linux 下缺少 `uv` 时，确认后用 curl 下载并运行 [Astral 官方安装脚本](https://astral.sh/uv/install.sh)，跟随官方最新版。平台选择、下载源回退和安装包校验由官方脚本负责，需要 `sha256sum`。保留已有命令，不自动升级，不修改 Shell 配置。`uv` 和 `uvx` 对 root 安装到 `/usr/local/bin`，普通用户安装到 `~/.local/bin`，请确保对应目录在 PATH 中。卸载 pia 时保留这些工具。

除 uv 外，向导通过 `apt-get`、`dnf` 或 `apt` 安装系统包。普通用户需要 sudo。专用账户模式下，安装者先确认系统包。普通用户通过 sudo 创建专用账户时，uv 由 pia 账户安装。后续缺少系统包时向导会给出管理员安装命令。

uv 默认从 PyPI 获取 Python 包，不会测速自动选源。如需指定可信镜像，可在 `~/.pia/pia.env` 中设置 `UV_DEFAULT_INDEX=https://镜像域名/simple/`，替换为实际地址并在空闲时重启服务。此设置不改变 uv 本身的下载地址。

### 启用服务

安装向导检测到模型和渠道后会询问是否启用服务。只用微信或 QQ 时无需创建 `channels/telegram/telegram.env`。安装入口不加载当前目录的 `.env`。通用环境变量由运行账户从 `~/.pia/pia.env` 读取。

```sh
# 系统服务（普通管理员按需加 sudo）
systemctl enable --now pia
systemctl status pia

# 普通用户自己的服务
systemctl --user enable --now pia
systemctl --user status pia
```

## 更新

在原源码目录更新代码后运行与原方式相同的命令。以下命令不进入配置向导、不自动重启：

```sh
sh deploy/install.sh --current --no-setup  # 当前账户
sh deploy/install.sh --pia --no-setup      # 专用账户
```

确认各渠道空闲后执行 `systemctl restart pia` 或 `systemctl --user restart pia`。仅修改 MCP 可用 `pia reload`。复制容器快照时避免两个实例同时轮询同一 Bot。

## 卸载

先确认没有运行中的任务，退出前台实例，再在私人终端运行 `pia uninstall`。旧版入口如未提供此命令，先按上面的更新步骤用原安装方式更新入口。系统服务需要管理员权限，用户服务请用原账户操作。

- 直接回车，确认后停止并禁用服务，移除服务文件和 `pia` 命令，保留 `~/.pia`。用原账户重装可继续使用。
- 按空格勾选「删除用户数据」，核对路径后输入 `DELETE`，才会永久删除整个目标账户的 `~/.pia`，包括模型凭据、渠道绑定、聊天、任务、记忆和工作区文件。请先备份。取消或输错不会卸载。

专用安装还会移除复制的应用和 Bun，保留 `pia` 账户及其 UID 记录，供重装时识别。卸载不会删除原始源码、系统软件包或更改账户的 linger 设置。自定义 `PIA_HOME`、目录外的文件和备份不会被清理。

## 查看常驻服务

状态和任务查询按渠道汇总。只查一个渠道可用 `pia channel qq status` 等[渠道命令](channels.md#启动与查询)。Webhook 事件查询仍由 Telegram 提供。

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
pia logs         # 最近 80 条 pia 服务日志
pia logs --since -10min -n 200  # 最近 10 分钟内最多 200 条
pia logs --utc --since "2026-12-25 01:39:48" --until "2026-12-25 01:40:01" -n all
pia logs -f      # 持续跟踪，Ctrl+C 退出
```

状态查询通过 `$PIA_HOME/run/` 下的 `telegram.sock`、`wechat.sock` 和 `qq.sock` 联系正在运行的实例。目录权限 `700`，套接字权限 `600`，仅本机可用。套接字还支持[切换模型](models.md)，Telegram 的套接字可通过 `pia emit` 提交事件。状态查询不调用模型，也不会打开第二份任务数据库。`pia doctor` 分组显示系统工具、配置权限和各渠道的管理接口状态。绿色 `✓` 表示正常，黄色 `○` 表示可选，红色 `!` 表示需要检查。设置 `NO_COLOR=1` 或重定向输出时保留文字标识。诊断不打印密钥，也不联网验证模型或渠道；所有渠道均无法连接时返回非零退出码。任务、命令标题和定时安排可能含私人信息。

## 跟踪消息与投递

`pia logs` 通过 systemd journal 查询 pia 服务中以 `pia: ` 开头的记录，用户服务自动使用 `--user`。`--since`、`--until` 接受 journalctl 支持的时间，默认按本机时区解析和显示，`--utc` 用 UTC。指定时间后仍默认最多 80 条；`-n` 或 `--lines` 可调整，查询完整时间段用 `-n all`。`-f` 或 `--follow` 不能与 `--until` 同用。更多示例见 `pia logs --help`。

查一次对话时，在 `pia logs` 中从渠道的 `input` 找到 `update`，跟随会话、工具和 `task`、`job`、`schedule` 编号，再用 `reports` 和 `outbox` 编号关联回复与平台回执。宿主追踪日志省略消息正文、命令参数和工具输出。日志留存由 systemd 管理，扩展自行打印的内容不受此约束。

`waitMs` 是从第一条输入入库到领取的时间（包括聚合及排队），`turnMs` 是处理到回复入队的时间，`sendMs` 是单次成功发送的耗时。发件箱排队或重试等待时间另计。数据库保留最近 1,000 条成功投递的编号、时间和是否为文件的标记，不保留已发送的文件副本。

[文档目录](README.md) · [返回项目首页](../README.md)
