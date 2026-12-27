# 模型配置与切换

**给现有对话换模型**：可以直接说「把当前对话切到 Kimi K3.2 Flash」。主助理通过 `set_model` 安排本轮成功回复入队后切换，并另行通知结果。取消、失败或重启不会补做。也可以发送 `/model`，复制列表中的完整 ID，再发 `/model 供应商/模型`。收到确认后直接继续聊天，无需重启。切换供应商后，后续请求可能会把已有对话上下文发给新的供应商。

## 助理按需查询和调整

也可以说「把新 Worker 切到 demo/org/large，Wake 恢复跟随 Worker」。`set_model` 的 `role` 默认是 `assistant`，也支持 `worker` 和 `wake`。同一轮可设置多个角色，同一角色以最后一次有效申请为准，回复入队后逐项执行并通知结果。`auto` 仅用于后台角色：Worker 恢复跟随 Pi 默认，Wake 恢复跟随 Worker。不改变正在运行和续做的任务。

主助理通过 `system_status` 查看当前上下文估计、会话累计 Token 和缓存读写。压缩后占用可能暂时未知。可选 `models` 参数按关键词查询本地模型目录，空串返回前 20 个。`set_thinking` 仅调整当前渠道，从下一次模型请求开始持续生效。

`task_create` 可选 `model`（完整 ID）和 `thinking`，省略时沿用原默认行为。任务启动后保留选择，续做不跟随新默认值；指定的模型或等级不可用会中断。`task_get` 显示运行中用量或最近一次结束时的快照。内置 `pia-self` 技能按需提供维护说明。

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
| `/model wake demo/org/large` | 为本渠道接下来启动的 Wake 单独选择模型 |
| `/model wake auto` | 恢复跟随本渠道的新 Worker 默认模型 |

命令请本人单独发一行。它们由 pia 直接处理，不会送给模型回答。正在生成回复时，切换命令按收件顺序等待，后面的消息也会等切换处理完。请检查切换回执，尤其是要更换供应商时。

Telegram、微信和 QQ 分别保存选择。切换主助理不会改变 Worker；运行中的 Worker 不受影响，续做已有任务时由 Pi 恢复原会话。尚未启动的新任务按启动时的设置选择模型。指定的 Worker 模型不可用时，该次任务会中断并汇报。

模型请求失败时，Worker 的中断回报和 `task_get` 会提供本地归类的错误摘要，例如 `HTTP 400` 和 `reasoning_effort`。不会把供应商原始错误转发到聊天。用量为零不能证明任务没有执行过操作，续做前应先核对进度。

## 在终端里管理

从源码运行时，将 `pia` 换成 `bun run pia`。使用与服务相同的系统账户和 `PIA_HOME`。

直接输入 `pia model` 打开菜单。在线时可切换主助理、设置新 Worker、调整思考等级或查看渠道设置；未启动服务也能管理默认模型、添加供应商和刷新目录。只有一个在线渠道时自动选中，多个时先选渠道。模型列表可输入供应商、ID 或显示名搜索，方向键移动、回车确认、Esc 取消。

也可以直接进入某一步：`pia model use`、`pia model use --role worker`、`pia model default`、`pia model refresh`。完整参数命令仍直接执行。输入或输出重定向时不会打开菜单，`pia model --help` 始终显示用法。

```sh
pia model add                   # 交互式添加供应商或追加模型
pia model add demo/org/large '{"contextWindow":128000,"reasoning":true}'
pia model list                  # 查看本地已配置认证的模型
pia model list large            # 按关键词筛选
pia model inspect demo/org/large  # 查看自定义聊天模型的显式参数
pia model set demo/org/large thinkingLevelMap '{"medium":"high"}'
pia model set demo/org/large contextWindow 128000
pia model default demo/org/large  # 设置新会话默认模型，已有对话不变

pia model status                # 查看在线渠道的设置
pia model use demo/org/large    # 切换该助理
pia model thinking              # 查询可选等级
pia model thinking high
pia model use demo/org/large --role worker
pia model use auto --role worker
pia model use demo/org/large --role wake
pia model use demo/org/large --channel qq
pia model status --channel wechat
```

带模型 ID 的 `add` 只向已设置 `baseUrl` 和 `api` 的自定义供应商追加模型，沿用原有凭据，不切换模型。参数 JSON 可省略，支持 `contextWindow`、`maxTokens`、`reasoning`、`input` 和 `thinkingLevelMap`。保存时由 Pi 离线检查配置；用 `inspect` 核对参数，用 `list` 核对已配置认证的目录。供应商是否实际提供该模型仍需调用验证。

`list` 按 ID 和显示名搜索，例如 `pia model list "K2.8 Preview"`。切换使用完整 ID。`list`、`refresh` 和 `default` 无需启动服务。`status` 和不带等级的 `thinking` 分渠道显示。只有一个渠道时自动选中；多个渠道时切换模型或思考等级须加 `--channel telegram|wechat|qq`。主会话忙时请稍后重试。

添加内置供应商、终端 `pia model list` 或私聊 `/model`、`/model list` 时，pia 自动向 pi.dev 检查已配置供应商的公开目录。Pi 在 pia 数据目录的 `models-store.json` 缓存结果，4 小时内复用；网络超时或失败时使用本地目录。设置 `PI_OFFLINE=1` 可禁用联网更新。查看状态和按 Tab 补全不联网更新目录。

新品刚发布时可用 `pia model refresh kimi-coding` 跳过缓存检查。部分供应商（如 OpenRouter）的个性化目录只在手动刷新时使用凭据查询。更新不会切换当前模型。列表只显示 Pi 判定已配置的模型，实际权限取决于套餐。

## 添加模型

在私人终端运行 `pia model add`（源码运行用 `bun run pia model add`）。用方向键选择、回车确认，供应商列表可以直接输入关键词搜索。无需先启动聊天服务。

| 接入方式 | 操作 |
| --- | --- |
| 订阅 / 账号登录 | 选择 Pi 支持的供应商，按提示在浏览器完成授权。通过 SSH 使用 Codex 时搜 `openai-codex`，选择 `Device code login (headless)`，在自己的浏览器打开提示的网址并输入设备码。 |
| 供应商 API Key | 搜索内置供应商，在隐藏输入框粘贴密钥。已有凭据时会先确认是否替换。 |
| 自定义 OpenAI 兼容接口 | 新增供应商，或选择已有的兼容接口追加模型。新建时填写供应商 ID、基础地址（例如 `https://api.example.com/v1`）、协议和密钥。仅本机 HTTP 服务可留空密钥。 |

自定义接口可以授权向导请求一次 `GET <基础地址>/models`。先核对目标地址，确认后才会将密钥发给该接口。列表里输入关键词搜索，按 **Tab** 多选，再按回车确认。跳过请求、没有匹配项或接口不支持列表查询时，可以手填模型 ID，多个用逗号分隔。请只选聊天模型；向导不会向模型发送测试对话。

同一批添加的模型使用相同的上下文长度、图片输入和推理设置。能力不同时，请分批添加。向导通过 Pi 保存凭据到 `auth.json`，自定义模型信息写入 `models.json`。两份文件和授权链接、设备码都请妥善保管。登录完成或确认保存自定义配置后，再选择是否更改新会话默认值。跳过这一步会保留刚添加的配置。

## 查看和修改自定义模型参数

`inspect` 和 `set` 只处理 `models.json` 中 `providers` 下 `models` 数组里唯一匹配的聊天模型。使用完整 ID，模型名中可以有 `/`。`inspect` 输出 JSON，仅列出下列字段中显式配置的值，不包含密钥、请求头、接口地址或 Pi 默认值。

`set` 每次接收一个字段和一个 JSON 值：

- `contextWindow`、`maxTokens`：正整数，分别表示上下文窗口和最大输出 Token 数。
- `reasoning`：`true` 或 `false`。`input`：例如 `'["text","image"]'` 或 `'["text"]'`，整体替换。
- `thinkingLevelMap`：按等级合并，未指定的等级保持原样。映射目标为供应商的等级名（1–64 个英文字母、数字、下划线、点或短横线），`null` 表示隐藏该等级。

保存前通过 Pi 离线校验，不请求供应商。设置由所有渠道共享，不切换模型、不自动重载。修改后可用 `inspect` 复核；已启动的会话需要重新加载模型配置，运行中的 Worker 不会被中断。

## 其他配置方式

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

思考等级由 Pi 根据模型配置处理。如果自定义接口拒绝某些 `reasoning_effort` 值，可选择接口支持的等级，或在该供应商的对应模型条目中配置 Pi 原生的 `thinkingLevelMap`。例如 `"thinkingLevelMap": {"minimal": "low", "medium": "low"}` 会让该模型以 `low` 发送这两个等级，保留会话中的选择。具体映射请以供应商文档为准。

私聊 `/model` 会重新读取模型配置。列表表示 Pi 发现了可用的配置，不保证接口可达或余额足够。命令行和服务使用不同环境变量、加载不同扩展时，列表可能不同，以目标私聊为准。使用 [systemd](deployment.md) 时，新增环境变量需要写入服务环境并重启，单在 SSH 中 `export` 不会改变运行中的服务。

[文档目录](README.md) · [返回项目首页](../README.md)
