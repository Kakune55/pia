import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { channelNames } from "./channel";
import { helperStatus } from "./dependencies";
import { type Events, eventLimit, eventName } from "./events";
import type { Inbox } from "./inbox";
import { liveMcp, registered } from "./mcp-runtime";
import type { ModelResult } from "./models";
import { modern, paths, pending } from "./paths";
import { processStatus } from "./resources";
import type { TaskManager } from "./tasks";
import type { Terminal } from "./terminal";

export const queries = [
  "status",
  "mcp-tools",
  "tasks",
  "jobs",
  "schedules",
  "wakes",
  "runs",
  "outbox",
  "events",
  "event-history",
];
type Target = string | { home: string; name: string };
const socket = (target: Target) =>
  typeof target === "string"
    ? paths(target).socket("telegram")
    : paths(target.home).socket(target.name);

// Read through the owning process. Opening Inbox from another process would
// contend with its exclusive lock and run crash recovery.
export function startAdmin(
  home: Target,
  session: Pick<AgentSession, "model" | "sessionId"> &
    Partial<Pick<AgentSession, "getAllTools" | "extensionRunner">>,
  inbox: Inbox,
  tasks: TaskManager,
  terminal: Terminal,
  events?: Events,
) {
  const dir = dirname(socket(home));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw Error("pia run directory must be private");
  const unix = socket(home);
  const old = lstatSync(unix, { throwIfNoEntry: false });
  if (old) {
    if (!old.isSocket()) throw Error("unexpected admin socket path");
    unlinkSync(unix);
  }
  let reconnecting = false;
  const server = Bun.serve({
    unix,
    development: false,
    maxRequestBodySize: eventLimit,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/mcp" && request.method === "POST") {
        const [action, name, ...extra] = (await request.text()).split(" ");
        if (
          (action !== "status" && action !== "reconnect") ||
          extra.length ||
          (name !== undefined && !/^[\w-]+$/.test(name)) ||
          (action === "reconnect" && !name)
        )
          return new Response(null, { status: 400 });
        const reconnect = action === "reconnect";
        if (reconnect && reconnecting)
          return Response.json({ ok: false, text: "当前渠道正在重连 MCP。" });
        server.timeout(request, 60);
        if (reconnect) reconnecting = true;
        try {
          return Response.json(await liveMcp(session, name, reconnect));
        } catch {
          return Response.json({ ok: false, text: "MCP 操作未完成，请核对会话状态。" });
        } finally {
          if (reconnect) reconnecting = false;
        }
      }
      if (path === "/model" && request.method === "POST") {
        const command = await request.text();
        if (!inbox.models || command.length > 512 || /[\r\n]/.test(command))
          return new Response(null, { status: 400 });
        if (command !== "/model status" && inbox.busy())
          return Response.json({ ok: false, text: "主会话正在处理消息，请空闲后再试。" });
        return Response.json(await inbox.models.run(command));
      }
      if (events && path.startsWith("/events/") && request.method === "POST")
        return events.handle(request, true);
      if (request.method !== "GET") return new Response(null, { status: 405 });
      switch (path) {
        case "/restart-check":
          return inbox.restart
            ? Response.json({ pid: process.pid, blocked: inbox.restart.blocked() ?? null })
            : new Response(null, { status: 409 });
        case "/mcp-tools": {
          return new Response(registered(session));
        }
        case "/status": {
          const counts = inbox.queueStatus();
          return new Response(
            [
              `${processStatus()} · PID ${process.pid} · 服务时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
              `${inbox.channel} 主会话 ${session.sessionId} · ${inbox.status()}`,
              inbox.connectionStatus(),
              `模型 ${session.model?.provider}/${session.model?.id}`,
              `运行中 Worker ${counts.workers} · 命令 ${counts.jobs} · 定时安排 ${counts.scheduled}`,
              `排队 Worker ${counts.queuedWorkers} · Wake 运行中 ${counts.wakes} / 等待 ${counts.queuedWakes} · 待分发事件 ${counts.pendingEvents ?? 0}`,
              `待投递 ${counts.pending} · 异常 ${counts.issues}`,
              `Webhook ${events?.endpoint ?? "未监听"}`,
            ].join("\n"),
          );
        }
        case "/tasks":
          return new Response(tasks.summary());
        case "/jobs":
          return new Response(terminal.summary());
        case "/schedules":
          return new Response(inbox.schedules.list());
        case "/wakes":
          return new Response(tasks.wakes.summary());
        case "/runs":
          return new Response(inbox.schedules.runs());
        case "/outbox":
          return new Response(
            [inbox.schedules.history(), inbox.receipts()].filter(Boolean).join("\n"),
          );
        case "/events":
          return Response.json(events?.list() ?? []);
        case "/event-history":
          return Response.json(events?.history() ?? []);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  chmodSync(unix, 0o600);
  return () => server.stop(true);
}

export async function emit(home: string, name: string, body: string, key?: string) {
  if (!eventName.test(name) || Buffer.byteLength(body) > eventLimit)
    throw Error("事件名无效或内容超过 16 KiB。");
  const response = await fetch(`http://localhost/events/${name}`, {
    unix: socket(home),
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error(`事件提交失败（HTTP ${response.status}）。`);
  return response.text();
}

export async function inspect(home: Target, query: string) {
  if (!queries.includes(query)) throw Error("未知查询。");
  const result = await fetch(`http://localhost/${query}`, {
    unix: socket(home),
    signal: AbortSignal.timeout(2500),
    redirect: "error",
  });
  if (!result.ok) throw Error("服务查询失败。");
  const text = (await result.text()).replace(/[\p{Cc}]/gu, (c) => (c === "\n" ? c : ""));
  const installed = process.env.PIA_VERSION;
  const running = query === "status" && /^pia (v\d+\.\d+\.\d+|source) ·/.exec(text)?.[1];
  if (running && installed && installed !== running)
    return `${text}\n已安装 ${installed}，服务仍运行 ${running}。请确认空闲后重启 pia。`;
  return text;
}

export async function requestModel(home: Target, command: string): Promise<ModelResult> {
  const response = await fetch("http://localhost/model", {
    unix: socket(home),
    method: "POST",
    body: command,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error("模型管理不可用");
  return response.json();
}

export async function requestMcp(
  home: Target,
  action: "status" | "reconnect",
  name?: string,
): Promise<ModelResult> {
  const response = await fetch("http://localhost/mcp", {
    unix: socket(home),
    method: "POST",
    body: name ? `${action} ${name}` : action,
    redirect: "error",
    signal: AbortSignal.timeout(action === "status" ? 5000 : 55000),
  });
  if (!response.ok) throw Error("MCP 管理不可用");
  return response.json();
}

export function channels(home: string) {
  return channelNames
    .map((name) => ({ name, root: { home, name } }))
    .filter(({ root }) => lstatSync(socket(root), { throwIfNoEntry: false })?.isSocket());
}

// Every registered channel in the same managed process checks all channels.
// Never infer idleness from a missing socket or an older service's status text.
export async function restartBlock(home: string, pid: number) {
  for (const { root } of channels(home)) {
    try {
      const res = await fetch("http://localhost/restart-check", {
        unix: socket(root),
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) continue;
      const state = await res.json();
      if (state.pid !== pid) continue;
      if (state.blocked === null) return;
      if (typeof state.blocked === "string" && state.blocked) return state.blocked;
    } catch {
      // A paused channel can leave a stale socket.
    }
  }
  return "无法核实后台服务是否空闲，未执行操作。若仍在运行旧版，可在聊天中请 pia 重启，或确认空闲后手动重启。";
}

export async function queryChannels(home: string, query: string): Promise<ModelResult> {
  const targets = channels(home);
  const [first] = targets;
  if (!first) return { ok: false, text: "无法连接 pia 服务，请检查 PIA_HOME 并运行 pia doctor。" };
  const model = query.startsWith("/");
  if (model && query !== "/model status" && query !== "/thinking") {
    if (targets.length !== 1)
      return { ok: false, text: "发现多个渠道，请用 --channel 指定要修改的渠道。" };
    return requestModel(first.root, query);
  }
  const results = await Promise.all(
    targets.map(async ({ name, root }) => {
      try {
        const result = model
          ? await requestModel(root, query)
          : { ok: true, text: await inspect(root, query) };
        return { ok: result.ok, text: `[${name}]\n${result.text}` };
      } catch {
        return { ok: false, text: `[${name}] 查询失败，请运行 pia doctor。` };
      }
    }),
  );
  return { ok: results.every((r) => r.ok), text: results.map((r) => r.text).join("\n\n") };
}

export async function reloadChannels(home: string): Promise<ModelResult> {
  const rows: string[] = [];
  let ok = true;
  for (const { name: channel, root } of channels(home)) {
    try {
      const result = await requestModel(root, "/reload");
      rows.push(`${channel} · ${result.text}`);
      if (!result.ok) ok = false;
    } catch {
      ok = false;
      rows.push(`${channel} · 无法确认重载结果，请用 pia mcp status 核对。`);
    }
  }
  return { ok: ok && rows.length > 0, text: rows.join("\n") || "未连接到常驻服务。" };
}

const marks = { ok: ["✓ 正常", 32], optional: ["○ 可选", 33], warn: ["! 警告", 31] } as const;
export async function doctor(
  home: string,
  color = Boolean(
    process.stdout.isTTY &&
      Bun.enableANSIColors &&
      !process.env.NO_COLOR &&
      process.env.TERM !== "dumb",
  ),
) {
  const lines = [
    `Bun ${Bun.version} · 终端时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `数据目录 ${home}`,
    `目录版本 ${modern(home) ? "0.2" : lstatSync(pending(home), { throwIfNoEntry: false }) ? "迁移未完成，运行 pia migrate" : "旧版或尚未初始化"}`,
    "",
    "系统工具",
  ];
  function row(level: keyof typeof marks, name: string, detail: string) {
    const [label, code] = marks[level];
    const mark = color ? `\x1b[${code}m${label}\x1b[0m` : label;
    lines.push(`${mark}  ${name.padEnd(14)}  ${detail}`);
  }
  for (const { name, path, usage } of [
    { name: "bash", path: Bun.which("bash"), usage: "执行命令" },
    ...helperStatus(),
    { name: "journalctl", path: Bun.which("journalctl"), usage: "查看服务日志" },
  ]) {
    row(path ? "ok" : name === "bash" ? "warn" : "optional", name, path ?? `未安装 · ${usage}`);
  }
  const filesStart = lines.length;
  for (const name of [
    "auth.json",
    "models.json",
    "settings.json",
    ...channelNames.map((name) => relative(home, paths(home).account(name))),
    "pia.env",
    "mcp.json",
    "mcp-auth.json",
  ]) {
    const info = lstatSync(join(home, name), { throwIfNoEntry: false });
    if (!info) continue;
    if (lines.length === filesStart) lines.push("", "配置文件");
    if (!info.isFile()) row("warn", name, "非常规文件");
    else if (info.uid !== process.getuid?.()) row("warn", name, "所有者与当前用户不同");
    else if (info.mode & 0o077) row("warn", name, "建议收紧权限到 600");
    else row("ok", name, "权限正常");
  }
  lines.push("", "常驻服务");
  let connected = false;
  let found = false;
  for (const channel of channelNames) {
    const root = { home, name: channel };
    if (!lstatSync(socket(root), { throwIfNoEntry: false })) continue;
    found = true;
    try {
      const status = await inspect(root, "status");
      row("ok", channel, "管理接口已连接");
      lines.push(status);
      connected = true;
    } catch {
      row("warn", channel, "无法连接，请检查服务状态和 pia logs");
    }
  }
  if (!found) {
    row("warn", "pia", "无法连接常驻服务。请检查服务状态和 PIA_HOME。");
  }
  return { ok: connected, text: lines.join("\n") };
}
