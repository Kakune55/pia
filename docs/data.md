# 数据目录与维护

pia 0.2 继续使用 `~/.pia`（可用环境变量 `PIA_HOME` 指定）。请用同一账户和同一路径运行维护命令。专用账户的目录是 `/home/pia/.pia`。

| 路径 | 内容 |
| --- | --- |
| `pia.env` | 可选的[进程环境变量](deployment.md#环境变量可选)，权限 600 |
| `settings.json`、`models.json`、`auth.json`、`models-store.json`、`mcp*.json` | Pi 和 pia 配置、认证与模型目录 |
| `channels/telegram/` | `telegram.env`、按机器人区分的 `telegram-<id>.sqlite` 和 `outbox/` |
| `channels/qq/`、`channels/wechat/` | 同名 `.json`、`.sqlite` 和 `outbox/`，包含绑定、任务、定时安排及投递状态 |
| `sessions/` | 本地、各渠道和 Worker 的 Pi JSONL 会话 |
| `workspace/` | 项目、`AGENTS.md`、`MEMORY.md`、`memory/`、`uploads/` 和 `exports/` |
| `skills/`、`extensions/` | 自定义技能和扩展 |
| `state/` | 目录版本标记、`update-check.json`、单次命令和自主唤醒的用量记录 `usage-cli.jsonl`、`usage-wake.jsonl` |
| `cache/` | 可从会话和用量记录重建的 `usage-index.sqlite` |
| `tools/agent-browser/`、`browser/` | 可选工具程序、依赖及 Chrome；配置与登录资料单独放在 `browser/` |
| `run/` | 本机管理套接字、目录维护锁 |
| `backups/` | 本机备份，含密钥和私人资料，勿上传或分享 |

## 从 0.1 升级

`pia update` 安装程序，不会搬动正在使用的数据。旧进程运行时仍可查询 `pia status`。确认任务空闲后退出本地会话，关闭受管 Chrome 和其他写入数据目录的进程。首次运行 0.2 的 `pia serve` 会自动迁移；也可以单独执行下列步骤。普通用户服务给 `systemctl` 加 `--user`。

```sh
pia storage
systemctl stop pia
pia migrate
systemctl start pia
pia doctor
```

本地对话、`-p`、交互设置、渠道登录和 MCP 配置变更也可能触发迁移。旧版如把 Telegram 以外的变量放在 `telegram.env`，请先将这些变量移入 `pia.env`。服务文件中的自定义修改不会由安装器保留。

存在待移动数据、旧 MCP 配置或待迁移的 pia 设置时，先建立并校验 `backups/before-v0.2-*.tar.gz`，再按原文件名移动渠道数据库及发件箱。浏览器预设更新到新路径。[pia 专属设置](setup.md#共享配置文件)自动迁到 `settings.json` 的 `pia` 对象，完成后记录 `state/settings-v1`。已迁移目录的早期 0.2 版本也会补做这一步。迁移前备份包含旧版浏览器程序，可能较大。预留至少一份数据副本的空间。会话和工作区不搬动；程序不会重写聊天历史、脚本或自定义配置里手填的旧路径。

如果备份失败、目录权限不安全、浏览器还在使用、数据库被占用或目标文件冲突，先解决原因，停服后重新运行 `pia migrate`。迁移中断会保留 `state/migrating`，重试时接着处理余下文件。不要删除版本标记、强制覆盖同名文件或让新旧服务并行写入。

## 备份和恢复

停服、退出本地会话并关闭受管浏览器后运行 `pia backup`。它使用系统 tar，先写临时文件、校验归档可读，再生成权限 600 的 `.tar.gz`。普通备份排除已有备份、运行目录、用量索引、指定浏览器缓存、可重新安装的浏览器程序和依赖。符号链接只保留链接，工作区外的项目须另行备份。

归档**没有加密**。请加密后另存到独立设备。卸载时选择清空数据会一并删除目录内备份。

恢复时保持停服，先把可信备份复制到数据目录以外，保留当前目录，解压到原路径的空目录。下面以当前账户、默认数据目录为例：

```sh
archive="$HOME/pia-recovery.tar.gz"  # 已复制并核实的归档
tar -tzf "$archive" >/dev/null &&
  mv "$HOME/.pia" "$HOME/.pia.saved-$(date +%s)" &&
  mkdir -m 700 "$HOME/.pia" &&
  tar -xzf "$archive" -C "$HOME/.pia"
```

恢复 0.2 普通备份后，之前启用浏览器的用户需运行 `pia mcp enable agent-browser` 补装程序。回退到 0.1 时须恢复**迁移前**的归档，再安装对应的旧版，如 `pia update v0.1.4`。旧版不认识新目录。会话、任务和浏览器配置可能包含绝对路径，保持原账户和原路径。恢复旧快照会回退投递进度，启动服务前核对待发消息、定时安排和已经发生的外部操作，避免重复执行。

## 查看占用与清理

`pia storage` 可在线使用。`pia clean --dry-run` 停服后列出候选数量和占用，`pia clean` 在交互终端中按类别多选并二次确认。没有终端时只预览。

- 缓存：用量索引及 Chrome 默认配置中的 Cache、Code Cache、GPUCache。保留 Cookie 和登录资料。
- 个人文件：按文件修改时间筛选超过 30 天的上传附件、导出文件和已完成 Worker 的会话。跳过仍有定时续做、事件引用或待汇报结果的任务。删除个人文件前自动执行一次备份，未成功则不删。
- 附件引用可能失效。清掉 Worker 会话会保留任务记录，但无法再续做，用量统计也会减少。清理不跟随符号链接，不删主会话、记忆、渠道数据库、发件箱和已有备份。磁盘实际释放量受压缩、硬链接和新增备份影响。
