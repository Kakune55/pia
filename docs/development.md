# 开发与验证

在仓库根目录执行 `bun install --frozen-lockfile` 安装开发依赖。完整测试需要 Bash、Zsh 和 Fish 来验证命令补全。开发约定见 [AGENTS.md](../AGENTS.md)。

## 离线检查

```sh
bun run check
bun test
```

离线测试使用 Pi 自带的脚本化模型运行真实 SDK，覆盖角色提示词、资源隔离、并发会话、运行中插入指令、结果唤醒、工具调用、恢复与分叉。Telegram 测试使用模拟 HTTP 响应和临时 SQLite，覆盖身份校验、聚合、中断和重启。微信使用模拟 HTTP 请求，QQ 使用本机模拟网关测试 WebSocket 续连和收发。测试不需要 API Key 或 Bot 令牌，也不评估真实模型的委派判断。

`bun test test/setup.test.ts -t 'serve resumes'` 在同一个子进程中启动三个模拟渠道，通过管理套接字核对各自恢复的 Pi 会话 ID，退出后检查数据库绑定、游标和事件表。

`bun test test/crash.test.ts` 在临时目录创建独立子进程，在文件写入、Worker 结果提交和模拟 Telegram 发送三个时点分别强制退出，重开数据库两次核对。`PIA_LONG_TEST=1 bun test test/terminal.test.ts -t 'Telegram Bash returns'` 用 120 秒的真实命令验证中途聊天、部分输出与完成通知。

`bun scripts/soak.ts` 离线运行 10 轮，沿用同一 Pi 会话，每轮重开 SQLite，投入 320 条模拟消息并重放一遍，再模拟一次 Telegram 限流。逐批核对模型输入、回复顺序、队列和数据库完整性。它跳过聚合等待，使用脚本化回复，不衡量真实模型的语义质量或响应速度。

## 可选：真实模型冒烟测试

仅在明确授权的 OpenAI 兼容端点上运行。通过环境变量 `PIA_TEST_KEY` 提供测试密钥，模型需支持工具调用和图片输入：

```sh
bun scripts/live.ts <baseURL> <modelId>
bun scripts/live.ts <baseURL> <modelId> --tasks
```

脚本使用临时数据目录，默认验证 Pi 读取合成文件、重开会话后回忆随机值、识别双色图片。`--tasks` 单独验证主助理委派、Worker 读取随机样本、主助理汇报；Telegram 收发在本地模拟。两种测试都禁用 Shell 和文件写入，且只准读取指定样本。此测试会向指定端点发送请求，默认 `bun test` 不会运行它。脚本中的 256K 是模型配置值，测试不覆盖长上下文极限。

[文档目录](README.md) · [返回项目首页](../README.md)
