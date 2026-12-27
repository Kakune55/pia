# 联网搜索与 MCP

主助理和 Worker 共用 `$PIA_HOME/mcp.json`（默认 `~/.pia/mcp.json`）。首次启动或管理 MCP 时，pia 只在文件不存在时写入预设。已有文件会保留，移除的条目不会随升级恢复。想关闭全部服务，可以保留 `{"mcpServers":{}}`，或在启动时设置 `PIA_NO_MCP=1`。

| 服务 | 默认 | 用途 |
| --- | --- | --- |
| [Exa](https://docs.exa.ai/reference/exa-mcp) | 开启 | 搜索公开网页、提取网页正文。预设地址只请求 `web_search_exa` 和 `web_fetch_exa`。 |
| [Tavily](https://docs.tavily.com/documentation/mcp) | 关闭 | 通过官方 HTTP MCP 搜索和提取网页。 |
| [Brave Search](https://github.com/brave/brave-search-mcp-server) | 关闭 | 本地启动官方 MCP，仅启用 `brave_web_search`。 |
| [Context7](https://context7.com/) | 关闭 | 查询软件库文档和代码示例。 |
| [agent-browser](https://agent-browser.dev/) | 关闭 | 本地无头 Chrome，按需发现交互工具，附带浏览器 Skill。 |

运行 `pia setup` 或 `pia mcp`，用空格勾选任意数量的搜索服务，也可以全部关闭。启用一个不会停用其他服务。同名自定义端点在其他 MCP 中单独管理。

主助理和 Worker 通常先使用一个服务。遇到限流、超时、结果不足或需要交叉核实时，模型可能把查询发给其他已启用的服务。可以告诉 pia「平时优先用 Tavily，限流时再用 Exa」，并让它记住。由模型按偏好选择，不保证自动重试。

[Exa API Key](https://dashboard.exa.ai/api-keys) 可留空，使用免费限额。填写后通过 `EXA_API_KEY` 引用密钥，按账户套餐计费和限流。仍只启用搜索与网页提取。

选择 [Tavily](https://app.tavily.com/) 或 [Brave Search](https://api-dashboard.search.brave.com/) 后，按提示隐藏输入 API Key，最后回车保存。密钥以明文写入权限 600 的 `$PIA_HOME/pia.env`，变量分别为 `TAVILY_API_KEY` 和 `BRAVE_API_KEY`。切换或关闭后保留密钥；再次选择时回车复用，也可输入新密钥替换。进程环境优先。新增或更换密钥后请重启常驻服务和终端会话。请留意各服务的额度和计费。

已有对应环境变量时，也可运行 `pia mcp enable tavily`、`pia mcp enable brave` 或 `pia mcp enable exa` 分别启用。首次启用 Brave 时用 Bun 在 `$PIA_HOME/tools/brave/` 安装官方服务 2.2.0，需要联网。备份不包含其依赖，恢复后重新运行 `pia mcp enable brave` 补装。

在 `pia setup` 勾选 agent-browser，或运行 `pia mcp enable agent-browser`。旧配置没有该条目也可选择，未选时不会补写。启用时用 Bun 安装 agent-browser 0.45.1 并下载 Chrome（约 200 MB），需要联网。使用已有同名自定义服务时保留原配置，不自动安装。重载后主助理和 Worker 可使用配套 Skill，同名用户 Skill 优先。

程序和 Chrome 位于 `$PIA_HOME/tools/agent-browser/`，`browser/config.json` 和 `browser/profile/` 保存配置与登录资料。各渠道和 Worker 共享登录状态，请避免同时操作。停用并重载后不再加载内置 Skill 和 MCP，保留下载和登录资料。Linux 精简系统可能需要管理员安装 Chrome 依赖；在 pia 数据目录下运行 `HOME="$PWD/tools/agent-browser" bun tools/agent-browser/node_modules/agent-browser/bin/agent-browser.js install --with-deps` 会调用系统包管理器。

启动会话时 Pi 连接启用的服务，获取工具列表。调用工具时，查询词、网址或其他参数会发送给对应服务。不要在查询中包含私聊原文、内部地址或凭据。仅添加信任的服务，本地 stdio 配置会以运行账户的权限启动程序。

## 管理

交互终端直接运行 `pia mcp`，空格切换多选项，回车保存，Esc 取消。`pia mcp --help` 查看完整命令。

```sh
pia mcp list                 # 只看文件配置
pia mcp status               # 各在线渠道主助理的实际连接和工具注册情况
pia mcp status docs          # 只查一个服务
pia mcp inspect docs         # 查看配置摘要，省略 URL、参数、环境变量值和请求头值
pia mcp reconnect docs --channel telegram  # 只有一个在线渠道时可省略 --channel telegram
pia mcp import services.json
pia mcp import fixed.json --replace docs
pia mcp disable exa
pia mcp enable context7
pia mcp add                  # 交互添加 HTTP 服务
pia mcp add docs https://example.com/mcp
pia mcp remove docs
```

源码运行将 `pia` 换成 `bun run pia`。**改完后运行 `pia reload`，无需重启服务。** 它逐个重载在线渠道的主会话，忙碌的渠道会提示稍后重试。私聊发送 `/reload` 只重载当前渠道，按消息顺序执行。本地终端也可以输入 `/reload`。

主助理也可在私聊中调用 `self_reload`。当前回复成功进入发送队列后，仅重载本渠道，结果另行通知。取消、失败或进程中断不会补做。

重载会保留对话和当前模型，通过 Pi 重新读取设置、加载已发现的扩展并重新连接 MCP。现有 Worker 保持原配置，新 Worker 读取新配置。新增扩展入口、更新 pia 代码或修改进程环境变量仍需重启。

禁用的服务不会连接。`status` 通过 Pi 的 `/mcp` 读取主会话状态，归纳常见错误，省略原始错误输出。它不会主动请求远端。临时断线或补齐依赖后可单独 `reconnect`，再查状态并试一次只读调用。重连沿用已加载的配置。需要登录时可在本地 pia 终端输入 `/mcp`。

`import` 接受下方格式的 `mcpServers` JSON，也支持 stdio，例如 `{"mcpServers":{"demo":{"command":"uvx","args":["example-mcp"],"exposure":"deferred"}}}`。整批校验后保存，导入时不启动程序。同名或工具命名冲突会拒绝导入。`--replace docs` 要求文件中只有已存在的 `docs`，会替换整个条目，包括认证设置。

只导入可信配置。stdio 程序继承服务环境，Pi 的部分配置值支持执行 `!命令`，`auth.provider` 可将供应商凭据发送给指定地址。核对来源和接收方，文件中用 `${变量名}` 引用密钥。

## 手动配置

沿用 [Pi MCP 配置](https://pi.dev/schemas/mcp.schema.json)，使用严格 JSON。下面是带可选密钥的条目示例。把需要的 `headers` 合并到已有条目，并确保相应环境变量对服务可见。无需认证时请省略 `headers`。

```json
{
  "mcpServers": {
    "exa": {
      "url": "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa",
      "enabled": true,
      "exposure": "direct",
      "headers": { "x-api-key": "${EXA_API_KEY}" }
    },
    "context7": {
      "url": "https://mcp.context7.com/mcp",
      "enabled": false,
      "exposure": "deferred",
      "headers": { "CONTEXT7_API_KEY": "${CONTEXT7_API_KEY}" }
    }
  }
}
```

Exa 直连 IPv4 可尝试免密钥使用，有免费限额；代理、IPv6 或超过限额时可能需要认证。使用自己的密钥前请核对计费。不要把密钥放入命令行或 URL。保护好 `mcp.json`、`mcp-auth.json` 和 `mcp.log`。

`direct` 直接向模型提供工具；首轮最多等连接 1.2 秒，之后连接成功的工具可在后续请求使用。`deferred` 由模型通过 `tool_search` 按需发现，适合工具多的服务。命令行添加默认用 `deferred`。手写条目省略 `exposure` 时沿用 Pi 的 `codemode` 默认值。
