# pia 文档

第一次使用？从[快速开始](../README.md#快速开始)配置模型，再选择一个聊天渠道。

## 使用指南

| 想做什么 | 从这里开始 |
| --- | --- |
| 连接模型供应商、切换当前对话或后台任务的模型 | [模型配置与切换](models.md) |
| 管理 Exa、Tavily、Brave Search，查询技术文档，添加 MCP 服务 | [联网搜索与 MCP](mcp.md) |
| 设置工作目录、修改长期记忆、添加技能 | [本地配置与扩展](setup.md) · [运行权限](setup.md#运行权限) |
| 让 pia 在手机上回复我 | [Telegram](channels.md#telegram) · [微信](channels.md#微信) · [QQ](channels.md#qq) |
| 查收、回复邮件和设置新邮件通知 | [共享邮箱](mail.md) |
| 交代后台工作、补充要求、找回以前的结果 | [私聊命令与后台任务](tasks.md) |
| 设置提醒、定期整理资料、接收外部事件 | [提醒与自动化](automation.md) · [Webhook](automation.md#外部事件) |
| 在服务器上长期运行、更新或查看日志 | [Debian / systemd 常驻部署](deployment.md) |

## 常见问题

- **没收到回复怎么办？** 先[检查渠道连接](channels.md#启动与查询)，再用 `/outbox` 查看[投递异常](channels.md#消息投递与重试)。回执丢失时消息可能已经发出，补发前先核对。
- **为什么发了 `/stop` 任务还在运行？** 它只停止主对话。用 `/tasks` 找到任务编号，再发 `/cancel 编号`。独立运行的[后台命令](tasks.md#异步终端)用 `/jobs` 和 `/kill 编号` 管理。
- **怎样修改提醒？** 在创建提醒的私聊里说「把喝水提醒改到每个工作日上午十点」，再用 `/schedules` 核对[时间和时区](automation.md#提醒和定期检查)。

## 开发与设计

- [开发与验证](development.md)：离线测试、重启恢复、压力测试和可选的真实模型验证。
- [设计理念](DESIGN.md)：pia 的使用体验和设计取舍。
- [路线图](DESIGN.md#路线图)：待评估的功能方向。
- [架构草案](ARCHITECTURE.md)：会话、任务、消息路由与恢复策略。
- [技术备忘](TECHNICAL_NOTES.md)：早期实验和候选方案。实际命令和配置请参考上面的使用指南。
