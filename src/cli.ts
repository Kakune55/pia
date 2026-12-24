#!/usr/bin/env bun
import "./startup";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  doctor,
  emit,
  inspect,
  queries,
  queryChannels,
  reloadChannels,
  requestModel,
} from "./admin";
import {
  channelLabels,
  channelMenu,
  channelQueries,
  channelStates,
  channelUsage,
  manageChannel,
} from "./channel-management";
import { backup, enterLayout, layoutLock, migrate } from "./layout";
import { initMcp, McpInstallError, mcpChoices, mcpCLI, mcpUsage } from "./mcp";
import { catalog, modelIds, modelUsage } from "./models";
import { channelNames, pending } from "./paths";

import { applyProxy, storage } from "./resources";
import { serve } from "./serve";
import { localSession, openRuntime, prepareHome } from "./session";
import { debounceCommand, debounceHelp } from "./settings";
import { usageCommand, usageHelp } from "./usage";
import { savePrintUsage } from "./usage-index";

const args = Bun.argv.slice(2);
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const home = process.env.PI_CODING_AGENT_DIR as string;
const action = args[0] ?? "";
const maintenance = ["backup", "clean", "migrate"].includes(action);
const maintenanceHelp = "pia backup | clean [--dry-run] | migrate（请先停服并退出本地会话）";
let activeLock: ReturnType<typeof enterLayout> | undefined;
function acquire(init: boolean) {
  const lock = init ? enterLayout(home) : layoutLock(home, false);
  activeLock = lock;
  process.once("exit", () => lock.close());
  return lock;
}
try {
  if (maintenance) {
    if (
      args.length !== 1 &&
      !(action === "clean" && args.length === 2 && args[1] === "--dry-run")
    ) {
      console.log(maintenanceHelp);
      process.exit(args.length === 2 && args[1] === "--help" ? 0 : 1);
    }
    if (!existsSync(home) && action !== "migrate") throw Error("找不到 pia 数据目录。");
    const lock = enterLayout(home, true);
    try {
      if (action === "backup") console.log(`备份完成（包含凭据，请保密）：${backup(home)}`);
      else if (action === "clean")
        await (await import("./clean")).clean(home, args[1] === "--dry-run");
      else {
        migrate(home);
        console.log("pia 数据目录已就绪 · 0.2");
      }
    } finally {
      lock.close();
    }
    process.exit(0);
  }
  if (
    (!action && interactive) ||
    (action === "serve" && args.length === 1) ||
    (action === "debounce" && args[1] !== "--help") ||
    (action === "setup" && (args.length === 1 || args[1] === "--install") && interactive) ||
    (action === "-p" && args.length === 2 && args[1]?.trim()) ||
    (action === "mcp" && (!args[1] || ["add", "enable", "disable", "remove"].includes(args[1])))
  ) {
    acquire(true);
  } else if (["usage", "model", "mcp"].includes(action) && args[1] !== "--help") {
    if (existsSync(pending(home))) throw Error("目录迁移未完成，请运行 pia migrate。");
    acquire(false);
  }
} catch (error) {
  console.error("pia:", error instanceof Error ? error.message : "目录维护失败。");
  process.exit(1);
}
if (!args.length || ["serve", "-p", "model", "channel", "mcp"].includes(args[0] ?? ""))
  applyProxy(home);
if (args[0] !== "serve") {
  delete process.env.PIA_TELEGRAM_TOKEN;
  delete process.env.PIA_TELEGRAM_PROXY;
}
async function modelCLI(args: string[]) {
  const usage = { ok: false, text: modelUsage };
  if (interactive && !args.length) {
    prepareHome(home);
    return (await import("./menus")).modelMenu(home);
  }
  if (!args.length || args[0] === "--help") return { ok: true, text: modelUsage };
  if (args.length === 1 && args[0] === "add") {
    prepareHome(home);
    const { addModel } = await import("./model-wizard");
    return addModel(home);
  }
  let parsed: { values: { role?: string; channel?: string }; positionals: string[] };
  try {
    parsed = parseArgs({
      args,
      options: { role: { type: "string" }, channel: { type: "string" } },
      allowPositionals: true,
    });
  } catch {
    return usage;
  }
  const {
    values: { role, channel },
    positionals: [action, id, ...extra],
  } = parsed;
  if (
    extra.length ||
    (id !== undefined && (!id.trim() || (action !== "list" && /\s/.test(id)))) ||
    (role !== undefined && (action !== "use" || !["assistant", "worker"].includes(role)))
  )
    return usage;
  if (channel !== undefined && !["qq", "wechat", "telegram"].includes(channel)) return usage;
  if (
    interactive &&
    !id &&
    (action === "use" || ((action === "default" || action === "refresh") && channel === undefined))
  ) {
    prepareHome(home);
    return (await import("./menus")).modelMenu(home, action, role, channel);
  }
  if (action === "refresh" && !id) return usage;
  if (action === "list" || action === "default" || action === "refresh") {
    if (channel !== undefined || (action === "default" && !id)) return usage;
    prepareHome(home);
    return catalog(home, action, id);
  }
  const name = channel;
  let command: string;
  if (action === "use" && id && (id.includes("/") || (role === "worker" && id === "auto")))
    command = `/model ${role === "worker" ? "worker " : ""}${id}`;
  else if (action === "status" && !id) command = "/model status";
  else if (action === "thinking") command = id ? `/thinking ${id}` : "/thinking";
  else return usage;
  if (!name) return queryChannels(home, command);
  return requestModel({ home, name }, command);
}
if (
  process.env.PIA_NO_MCP !== "1" &&
  ((!args.length && process.stdin.isTTY && process.stdout.isTTY) ||
    (args.length === 1 && args[0] === "serve") ||
    (args.length === 2 && args[0] === "-p"))
) {
  prepareHome(home);
  try {
    initMcp(home);
  } catch {
    console.warn("pia: 无法初始化 MCP，继续启动。");
  }
}
if (args[0] === "--version") {
  const version = Bun.file(join(import.meta.dir, "../VERSION"));
  const release = (await version.exists()) ? (await version.text()).trim() : "source";
  console.log(`pia ${process.env.PIA_VERSION ?? release}`);
} else if (action === "debounce") {
  try {
    console.log(debounceCommand(home, args.slice(1)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : debounceHelp);
    process.exitCode = 1;
  }
} else if (args[0] === "usage") {
  const result = await usageCommand(home, args.slice(1));
  if (result.ok) console.log(result.text);
  else {
    console.error(result.text);
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === "storage") {
  try {
    console.log(await storage(home));
  } catch {
    console.error("无法统计 pia 数据目录，请检查 PIA_HOME 和读取权限。");
    process.exitCode = 1;
  }
} else if (args[0] === "update") {
  console.error("请使用新版安装入口运行 pia update。源码目录请使用 Git 更新。");
  process.exitCode = 1;
} else if (args[0] === "completion") {
  const shell = args[1];
  if (args.length === 2 && (shell === "bash" || shell === "zsh" || shell === "fish")) {
    process.stdout.write(
      await Bun.file(
        join(import.meta.dir, "completions", shell === "fish" ? "pia.fish" : "pia.sh"),
      ).text(),
    );
  } else {
    console.error("用法：pia completion bash|zsh|fish");
    process.exitCode = 1;
  }
} else if (args[0] === "__complete") {
  // Only opaque, shell-safe identifiers leave the process. Never print diagnostics on Tab.
  try {
    const kind = args[1];
    const names =
      kind === "models"
        ? await modelIds(home)
        : kind === "enable" || kind === "disable" || kind === "remove"
          ? mcpChoices(home)
              .options.filter((item) =>
                kind === "remove" ? !item.virtual : item.enabled === (kind === "disable"),
              )
              .map((item) => item.value)
          : [];
    for (const name of names) if (/^[a-zA-Z0-9_][a-zA-Z0-9_./:@+-]*$/.test(name)) console.log(name);
  } catch {
    process.exitCode = 1;
  }
} else if (
  args[0] === "--confirm-uninstall" &&
  args.length === 2 &&
  args[1] &&
  process.env.PIA_SERVICE_SCOPE
) {
  const { confirmUninstall } = await import("./setup");
  process.exitCode = await confirmUninstall(args[1]);
} else if (args[0] === "uninstall") {
  console.error("请通过安装后的 pia uninstall 卸载。旧版入口需先用原账户更新安装脚本。");
  process.exitCode = 1;
} else if (
  args[0] === "setup" &&
  (args.length === 1 || (args.length === 2 && args[1] === "--install"))
) {
  const { setup } = await import("./setup");
  if (!activeLock) {
    console.error("请在私人交互终端运行 pia setup。");
    process.exitCode = 1;
  } else process.exitCode = await setup(home, args[1] === "--install", activeLock);
} else if (args[0] === "mcp" && args.length === 1 && interactive) {
  prepareHome(home);
  try {
    await (await import("./setup")).mcp(home, true);
  } catch (error) {
    console.error(
      error instanceof McpInstallError
        ? error.message
        : "无法管理 MCP，请检查 mcp.json 和目录权限。",
    );
    process.exitCode = 1;
  }
} else if (args[0] === "mcp" || (args[0] === "reload" && args.length === 1)) {
  if (args[0] === "mcp") prepareHome(home);
  const result =
    args[0] === "reload" ? await reloadChannels(home) : await mcpCLI(home, args.slice(1));
  if (result.ok) console.log(result.text);
  else {
    console.error(result.text);
    process.exitCode = 1;
  }
} else if (args[0] === "model") {
  try {
    const result = await modelCLI(args.slice(1));
    if (result.ok) {
      if (result.text) console.log(result.text);
    } else {
      console.error(result.text);
      process.exitCode = 1;
    }
  } catch {
    console.error(
      "无法确认模型设置。请检查模型配置、渠道服务和 PIA_HOME，用 pia model status 核对。",
    );
    process.exitCode = 1;
  }
} else if (args[0] === "channel") {
  const name = channelNames.find((n) => n === args[1]);
  const action = args[2] ?? "";
  try {
    if (args.length === 2 && args[1] === "list") {
      for (const item of channelStates(home))
        console.log(`${item.name} · ${item.label} · ${item.state}`);
    } else if (interactive && (args.length === 1 || (args.length === 2 && name))) {
      const lock = acquire(true);
      prepareHome(home);
      await channelMenu(home, lock, name);
    } else if (
      name &&
      args.length === 3 &&
      ["login", "enable", "disable", "unbind"].includes(action)
    ) {
      const lock = acquire(true);
      prepareHome(home);
      const result = await manageChannel(home, lock, name, action);
      if (result) console.log(result);
    } else if (
      name &&
      args.length === 3 &&
      (name === "telegram" ? queries : channelQueries).includes(action)
    ) {
      try {
        console.log(await inspect({ home, name }, action));
      } catch {
        console.error(`${channelLabels[name]}渠道未连接。请检查 pia logs 和渠道配置。`);
        process.exitCode = 1;
      }
    } else {
      console.log(channelUsage);
      if (args.length !== 1 && !(args.length === 2 && args[1] === "--help")) process.exitCode = 1;
    }
  } catch (error) {
    if (typeof error !== "symbol") {
      console.error(
        action === "login" || !(error instanceof Error)
          ? "渠道操作未完成，请核对账号和配置。"
          : error.message,
      );
      process.exitCode = 1;
    }
  }
} else if (args[0] === "emit" && args[1] && args[2] && args.length <= 4) {
  try {
    console.log(await emit(home, args[1], args[2], args[3]));
  } catch (error) {
    console.error(
      "pia:",
      error instanceof Error && error.message.startsWith("事件")
        ? error.message
        : "无法确认事件是否已接收。请检查 pia event-history。",
    );
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] && queries.includes(args[0])) {
  try {
    if (channelQueries.includes(args[0])) {
      const result = await queryChannels(home, args[0]);
      if (result.ok) console.log(result.text);
      else {
        console.error(result.text);
        process.exitCode = 1;
      }
    } else console.log(await inspect(home, args[0]));
  } catch {
    console.error("无法连接 pia 服务，请检查 PIA_HOME 并运行 pia doctor。");
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === "doctor") {
  const report = await doctor(home);
  console.log(report.text);
  if (!report.ok) process.exitCode = 1;
} else if (args[0] === "logs" && (args.length === 1 || (args.length === 2 && args[1] === "-f"))) {
  const journal = Bun.which("journalctl");
  if (!journal) {
    console.error("pia logs 需要 systemd journalctl。");
    process.exitCode = 1;
  } else {
    const child = Bun.spawn(
      [
        journal,
        ...(process.env.PIA_SERVICE_SCOPE === "user" ? ["--user"] : []),
        "-u",
        "pia",
        "--no-pager",
        "-n",
        "80",
        "-g",
        "^pia: ",
        ...args.slice(1),
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    process.exitCode = await child.exited;
  }
} else if (args.length === 1 && args[0] === "serve") {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  try {
    await serve(home, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error("pia:", error instanceof Error ? error.message : "Service failed");
      process.exitCode = 1;
    }
  }
} else if (args[0] === "-p" && args.length === 2 && args[1]?.trim()) {
  const { cwd } = prepareHome(home);
  process.chdir(cwd);
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: SessionManager.inMemory(cwd),
  });
  try {
    const { session } = runtime;
    await session.bindExtensions({});
    if (!session.model) throw Error("No model available. Configure /login and /model in the TUI.");
    await session.prompt(args[1], { expandPromptTemplates: false });
    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop")
      throw Error("Model turn did not finish.");
    console.log(session.getLastAssistantText() ?? "");
  } catch (error) {
    console.error("pia:", error instanceof Error ? error.message : "Prompt failed");
    process.exitCode = 1;
  } finally {
    try {
      savePrintUsage(home, runtime.session.sessionManager.getEntries());
    } catch {
      console.warn("pia: 无法保存本次用量。");
    }
    await runtime.dispose();
  }
} else if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
  const manager = localSession(home);
  process.chdir(manager.getCwd());
  const runtime = await openRuntime({ home, role: "assistant", manager });
  try {
    await new InteractiveMode(runtime).run();
  } finally {
    await runtime.dispose();
  }
} else {
  console.log(
    `pia · 个人助理   数据目录：$PIA_HOME 或 ~/.pia

开始使用
  pia                            # 继续本地对话
  pia -p "问题"                  # 一次性会话
  pia setup                      # 初始化或打开管理面板
  pia completion bash|zsh|fish

聊天渠道
${channelUsage}
  ${debounceHelp}

模型与工具
${modelUsage}
${mcpUsage}

运行与查询
  pia serve | reload | doctor | logs [-f]
  pia ${queries.join(" | ")}
  pia emit NAME JSON [KEY]
  ${usageHelp}

数据与维护
  pia storage
  ${maintenanceHelp}
  pia --version | update [--check | vX.Y.Z] | uninstall`,
  );
  process.exitCode = args[0] === "--help" ? 0 : 1;
}
