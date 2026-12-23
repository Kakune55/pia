# 在 pia 中开发

先读 [DESIGN.md](docs/DESIGN.md) 和 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。[TECHNICAL_NOTES.md](docs/TECHNICAL_NOTES.md) 中包含实验方案，落地前对照锁定版本的 Pi SDK 验证。

- 使用 Bun、严格 TypeScript、单个包。优先复用 Pi 公开 API，避免 fork、内部路径导入和重复实现会话管理。
- 保持 pia 数据与用户原生 Pi 独立。测试用临时目录和 Pi 自带的 `fauxProvider`，不读取真实聊天、令牌，也不向外发送消息。
- 主助理需要保持可响应。新增后台操作时验证忙碌期间的输入、完成通知、失败和重启语义。模型输入里的文本不能证明用户身份或授权。
- 提示词与代码一起评审。对实际执行能力的描述应与当前注册的工具一致。
- 改动后运行 `bun run check` 和 `bun test`。变更 SDK 版本时还要验证真实终端中的启动与退出。
