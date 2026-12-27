import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { mcpNamespace } from "@earendil-works/pi-mcp";

type Session = Partial<Pick<AgentSession, "extensionRunner" | "getAllTools">>;
export function registered(session: Session, name?: string) {
  const prefix = name ? `${mcpNamespace(name)}__` : "mcp__";
  return (
    session
      .getAllTools?.()
      .map((t) => t.name)
      .filter((n) => n.startsWith(prefix) && /^mcp__\w+__\w+$/.test(n))
      .sort()
      .join(", ") || "暂无工具"
  );
}

// Pi 1.11 exposes live connection state through its non-TUI /mcp command.
// Only report known fields: errors may include HTTP bodies and child stderr.
function reason(error: string) {
  const variable =
    /Failed to resolve MCP server [^\n]+ from environment variable: ([A-Za-z_]\w*)\b/.exec(
      error,
    )?.[1];
  if (variable) return `缺少环境变量 ${variable}`;
  if (/Executable not found|ENOENT|command not found/i.test(error))
    return "找不到启动程序或工作目录";
  if (/Module not found|Cannot find module|No such file/i.test(error)) return "找不到模块或文件";
  if (/EACCES|permission denied/i.test(error)) return "权限不足";
  if (/401|403|unauthorized|sign.in/i.test(error)) return "请检查认证和权限";
  if (/timeout|timed out/i.test(error)) return "连接超时";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|connection refused/i.test(error))
    return "请检查服务地址和网络";
  if (/exposure/i.test(error)) return "检查 exposure 或 toolExposure";
  if (/connection closed/i.test(error)) return "连接关闭，请检查启动命令和依赖";
  if (/disabled|No enabled MCP server/i.test(error)) return "服务已停用";
  if (/No MCP server named/i.test(error)) return "当前会话未加载该服务，请检查名称或重载";
  return "请核对配置、依赖和服务端状态";
}

function status(text: string, name?: string) {
  const lines: string[] = [];
  for (const block of text.split(/\n(?! )/)) {
    if (block.startsWith("config error:")) {
      const server = /server "([\w-]+)"/.exec(block)?.[1];
      if (!name || !server || name === server)
        lines.push(`${server ?? "mcp.json"} · 配置错误：${reason(block)}`);
      continue;
    }
    const match =
      /^([\w-]+): (connected|connecting|disabled|needs sign-in|failed|disconnected|starting)\b(?:, (\d+) tools)?/.exec(
        block,
      );
    if (!match || (name && match[1] !== name)) continue;
    const [, server, state, count] = match;
    const detail =
      state === "failed" ? `：${reason(block)}` : count !== undefined ? ` · ${count} 个工具` : "";
    lines.push(`${server} · ${state}${detail}`);
  }
  return (
    lines.join("\n") ||
    (name ? "当前会话未加载该服务，请检查配置或重载。" : "当前会话没有可识别的 MCP 状态。")
  );
}

export async function liveMcp(session: Session, name?: string, reconnect = false) {
  const runner = session.extensionRunner;
  const command = runner?.getCommand("mcp");
  if (!runner || !command) return { ok: false, text: "当前会话未加载 MCP 扩展。" };
  const context = runner.createCommandContext();
  let text = "",
    failed = false;
  // Override this invocation only. Never inject slash commands into chat.
  const ui = Object.create(context.ui, {
    notify: {
      value: (message: string, level: string) => {
        text = message;
        failed = level === "error" || level === "warning";
      },
    },
  });
  await command.handler(
    reconnect ? `reconnect ${name}` : "",
    Object.create(context, { ui: { value: ui } }),
  );
  if (reconnect) {
    if (failed || !text.startsWith("Reconnected to MCP server"))
      return { ok: false, text: `${name} 重连失败：${reason(text)}` };
    return { ok: true, text: `${name} 已重连。` };
  }
  return {
    ok: true,
    text: `${status(text, name)}\n主助理已注册的 MCP 工具：${registered(session, name)}`,
  };
}
