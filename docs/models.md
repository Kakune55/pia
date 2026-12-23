# 模型配置与切换

**给现有对话换模型**：在对应私聊发送 `/model`，复制列表中的完整 ID，再发 `/model 供应商/模型`。收到确认后直接继续聊天，无需重启。切换供应商后，后续请求可能会把已有对话上下文发给新的供应商。

## 在私聊中切换

下面用 `demo/org/large` 举例。请换成自己列表里的 ID，包括供应商前缀和后面的所有斜杠。

| 发送 | 作用 |
| --- | --- |
| `/model` | 查看当前模型、思考等级、Worker 设置和前 20 个可用模型 |
| `/model list large` | 按关键词筛选模型 |
| `/model status` | 只看当前设置 |
| `/model demo/org/large` | 切换当前渠道的主助理，保留历史 |
| `/thinking`、`/thinking high` | 查看当前模型支持的等级，或选择其中一个 |
| `/model worker demo/org/large` | 指定本渠道新启动的后台任务使用的模型 |
| `/model worker auto` | 让新 Worker 恢复使用 Pi 的新会话默认值 |

命令请本人单独发一行。它们由 pia 直接处理，不会送给模型回答。正在生成回复时，切换命令按收件顺序等待，后面的消息也会等切换处理完。请检查切换回执，尤其是要更换供应商时。

Telegram、微信和 QQ 分别保存选择。切换主助理不会改变 Worker；运行中的 Worker 不受影响，续做已有任务时由 Pi 恢复原会话。尚未启动的新任务按启动时的设置选择模型。指定的 Worker 模型不可用时，该次任务会中断并汇报。

## 在终端里管理

从源码运行时，将 `pia` 换成 `bun run pia`。使用与服务相同的系统账户和 `PIA_HOME`。

```sh
pia model list                  # 查看本地已配置认证的模型
pia model list large            # 按关键词筛选
pia model default demo/org/large  # 设置新会话默认模型，已有对话不变

pia model status                # 查看运行中的 Telegram 助理
pia model use demo/org/large    # 切换该助理
pia model thinking              # 查询可选等级
pia model thinking high
pia model use demo/org/large --role worker
pia model use auto --role worker
pia model use demo/org/large --channel qq
pia model status --channel wechat
```

`list` 和 `default` 可以在服务未运行时使用。`status`、`use`、`thinking` 连接运行中的渠道，默认 Telegram，可加 `--channel telegram|wechat|qq`。主会话忙时，终端切换会提示稍后重试。`pia model --help` 查看用法。

## 添加模型

启动 `pia` 进入本地终端界面，用 `/login` 配置内置供应商的账号或 API Key，`/model` 选择本地会话的模型。在模型选择器中按 `Ctrl+S` 保存为新会话默认值。`/quit` 退出。要切换已有私聊，请使用上面的私聊或命令行操作。

自定义 OpenAI 兼容接口可以添加到 `$PIA_HOME/models.json`（默认 `~/.pia/models.json`）。如果文件已存在，把供应商合并进原有 `providers`，同一供应商的其他模型追加到 `models` 数组。

```json
{
  "providers": {
    "demo": {
      "baseUrl": "https://api.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$DEMO_API_KEY",
      "models": [
        { "id": "org/large", "contextWindow": 65536, "input": ["text"] }
      ]
    }
  }
}
```

把地址、模型 ID 和上下文长度改成供应商实际提供的值。建议选支持工具调用的模型；需要读图时，确认模型支持后设 `"input": ["text", "image"]`。密钥只在可信环境中配置，勿发到聊天里。配置文件请设为 `600`。

私聊 `/model` 会重新读取模型配置。列表表示 Pi 发现了可用的配置，不保证接口可达或余额足够。命令行和服务使用不同环境变量、加载不同扩展时，列表可能不同，以目标私聊为准。使用 [systemd](deployment.md) 时，新增环境变量需要写入服务环境并重启，单在 SSH 中 `export` 不会改变运行中的服务。

[文档目录](README.md) · [返回项目首页](../README.md)
