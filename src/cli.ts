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
import { channelLabels, isChannelName } from "./channel";
import {
  channelMenu,
  channelQueries,
  channelStates,
  channelUsage,
  manageChannel,
} from "./channel-management";
import { backup, enterLayout, layoutLock, migrate } from "./layout";
import { initMcp, McpInstallError, mcpChoices, mcpCLI, mcpUsage } from "./mcp";
import { catalog, modelIds, modelUsage } from "./models";
import { pending } from "./paths";
import { storage, version } from "./resources";
import { serve } from "./serve";
import { localSession, openRuntime, prepareHome } from "./session";
import { applyProxy, debounceCommand, debounceHelp, wakeCommand, wakeHelp } from "./settings";
import { usageCommand, usageHelp } from "./usage";
import { saveSessionUsage } from "./usage-index";

const args = Bun.argv.slice(2);
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const home = process.env.PI_CODING_AGENT_DIR as string;
const action = args[0] ?? "";
const local = args.length === 0 && interactive;
const serving = action === "serve" && args.length === 1;
const prompt = action === "-p" && args.length === 2 && args[1]?.trim() ? args[1] : undefined;
const sessionCommand = local || serving || !!prompt;
const setupCommand =
  action === "setup" && (args.length === 1 || (args.length === 2 && args[1] === "--install"));
const maintenance = ["backup", "clean", "migrate"].includes(action);
const maintenanceHelp = "pia backup | clean [--dry-run] | migrate（请先停服并退出本地会话）";
let setupLock: ReturnType<typeof enterLayout> | undefined;
function acquire(init: boolean) {
  const lock = init ? enterLayout(home) : layoutLock(home, false);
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
  if (setupCommand && interactive) setupLock = acquire(true);
  else if (
    sessionCommand ||
    (action === "mail" && args[1] !== "--help") ||
    ((action === "debounce" || action === "wake") && args[1] !== "--help") ||
    (action === "mcp" &&
      (!args[1] || ["add", "import", "enable", "disable", "remove"].includes(args[1])))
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
if (sessionCommand || action === "model" || action === "mcp") applyProxy(home);
if (!serving) {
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
  if (args[0] === "inspect" || args[0] === "set") {
    const [action, id, field = "", raw = ""] = args;
    if (args.length !== (action === "inspect" ? 2 : 4) || !id || /\s/.test(id)) return usage;
    const { modelFields } = await import("./model-wizard");
    return modelFields(home, id, action === "set" ? [field, raw] : undefined);
  }
  if (args.length === 1 && args[0] === "add") {
    prepareHome(home);
    const { addModel } = await import("./model-wizard");
    return addModel(home);
  }
  if (args[0] === "add" && args[1] && args.length <= 3) {
    const { appendModel } = await import("./model-wizard");
    return appendModel(home, args[1], args[2]);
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
    (role !== undefined && (action !== "use" || !["assistant", "worker", "wake"].includes(role)))
  )
    return usage;
  if (channel !== undefined && !isChannelName(channel)) return usage;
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
  let command: string;
  const background = role === "worker" || role === "wake";
  if (action === "use" && id && (id.includes("/") || (background && id === "auto")))
    command = `/model ${background ? `${role} ` : ""}${id}`;
  else if (action === "status" && !id) command = "/model status";
  else if (action === "thinking") command = id ? `/thinking ${id}` : "/thinking";
  else return usage;
  return channel ? requestModel({ home, name: channel }, command) : queryChannels(home, command);
}

const logsUsage = "pia logs [-n 条数|all] [--since 时间] [--until 时间] [--utc] [-f]";
async function logsCLI(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(`${logsUsage}
  -n, --lines    最近匹配的条数，默认 80，all 不限条数
  --since        起始时间，如 today、-10min 或 "2026-12-25 09:30:00"
  --until        截止时间，不能与 -f 同用
  --utc          按 UTC 解析无时区的时间并显示日志
  -f, --follow   持续跟踪，Ctrl+C 退出
示例：pia logs --since -10min -n 200
      pia logs --utc --since "2026-12-25 01:39:48" --until "2026-12-25 01:40:01"`);
    return 0;
  }
  const options: string[] = [];
  try {
    // parseArgs treats a separate negative relative time as another option.
    const normalized: string[] = [];
    for (const arg of args) {
      const prev = normalized.at(-1);
      if ((prev === "--since" || prev === "--until") && /^-\d/.test(arg))
        normalized[normalized.length - 1] = `${prev}=${arg}`;
      else normalized.push(arg);
    }
    const {
      values: { lines = "80", since, until, utc, follow },
    } = parseArgs({
      args: normalized,
      options: {
        lines: { type: "string", short: "n" },
        since: { type: "string" },
        until: { type: "string" },
        utc: { type: "boolean" },
        follow: { type: "boolean", short: "f" },
      },
    });
    if (lines !== "all" && (!/^\d+$/.test(lines) || !Number.isSafeInteger(Number(lines))))
      throw Error();
    if (follow && until !== undefined) throw Error();
    options.push("-n", lines);
    for (const [name, value] of Object.entries({ since, until })) {
      if (value === undefined) continue;
      if (!value.trim() || /[\p{Cc}]|^-(?!\d)/u.test(value)) throw Error();
      options.push(`--${name}=${value}`);
    }
    if (utc) options.push("--utc");
    if (follow) options.push("-f");
  } catch {
    console.error(`用法：${logsUsage}。示例见 pia logs --help。`);
    return 1;
  }
  const journal = Bun.which("journalctl");
  if (!journal) {
    console.error("pia logs 需要 systemd journalctl。");
    return 1;
  }
  return Bun.spawn(
    [
      journal,
      ...(process.env.PIA_SERVICE_SCOPE === "user" ? ["--user"] : []),
      "-u",
      "pia",
      "--no-pager",
      "--output=short-iso",
      "-g",
      "^pia: ",
      ...options,
    ],
    {
      stdout: "inherit",
      stderr: "inherit",
      env: options.includes("--utc") ? { ...process.env, TZ: "UTC" } : process.env,
    },
  ).exited;
}

async function channelCLI() {
  const name = args[1] && isChannelName(args[1]) ? args[1] : undefined;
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
}

function report(result: { ok: boolean; text: string }) {
  if (!result.ok) {
    console.error(result.text);
    process.exitCode = 1;
  } else if (result.text) console.log(result.text);
}

if (sessionCommand && process.env.PIA_NO_MCP !== "1") {
  prepareHome(home);
  try {
    initMcp(home);
  } catch {
    console.warn("pia: 无法初始化 MCP，继续启动。");
  }
}
if (action === "--version") {
  console.log(`pia ${version}`);
} else if (action === "wake" || action === "debounce") {
  try {
    console.log((action === "wake" ? wakeCommand : debounceCommand)(home, args.slice(1)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : debounceHelp);
    process.exitCode = 1;
  }
} else if (action === "usage") {
  report(await usageCommand(home, args.slice(1)));
} else if (args.length === 1 && action === "storage") {
  try {
    console.log(await storage(home));
  } catch {
    console.error("无法统计 pia 数据目录，请检查 PIA_HOME 和读取权限。");
    process.exitCode = 1;
  }
} else if (action === "update") {
  console.error("请使用新版安装入口运行 pia update。源码目录请使用 Git 更新。");
  process.exitCode = 1;
} else if (action === "completion") {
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
} else if (action === "__complete") {
  // Only opaque, shell-safe identifiers leave the process. Never print diagnostics on Tab.
  try {
    const kind = args[1];
    const names =
      kind === "models"
        ? await modelIds(home)
        : kind === "custom-models"
          ? (await import("./model-wizard")).customModelIds(home)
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
  action === "--confirm-uninstall" &&
  args.length === 2 &&
  args[1] &&
  process.env.PIA_SERVICE_SCOPE
) {
  const { confirmUninstall } = await import("./setup");
  process.exitCode = await confirmUninstall(args[1]);
} else if (action === "uninstall") {
  console.error("请通过安装后的 pia uninstall 卸载。旧版入口需先用原账户更新安装脚本。");
  process.exitCode = 1;
} else if (setupCommand) {
  const { setup } = await import("./setup");
  process.exitCode = await setup(home, args[1] === "--install", setupLock);
} else if (action === "mcp" && args.length === 1 && interactive) {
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
} else if (action === "mcp") {
  prepareHome(home);
  report(await mcpCLI(home, args.slice(1)));
} else if (action === "reload" && args.length === 1) {
  report(await reloadChannels(home));
} else if (action === "model") {
  try {
    report(await modelCLI(args.slice(1)));
  } catch {
    console.error(
      "无法确认模型设置。请检查模型配置、渠道服务和 PIA_HOME，用 pia model status 核对。",
    );
    process.exitCode = 1;
  }
} else if (action === "mail") {
  try {
    const result = await (await import("./mail-cli")).mailCLI(home, args.slice(1));
    if (result === "changed") await (await import("./setup")).offerMailRestart(home);
  } catch {
    console.error("邮箱操作失败，请检查 mail.json 权限（600）、服务器、TLS 和授权码。");
    process.exitCode = 1;
  }
} else if (action === "channel") {
  await channelCLI();
} else if (action === "emit" && args[1] && args[2] && args.length <= 4) {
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
} else if (args.length === 1 && queries.includes(action)) {
  try {
    if (channelQueries.includes(action)) report(await queryChannels(home, action));
    else console.log(await inspect(home, action));
  } catch {
    console.error("无法连接 pia 服务，请检查 PIA_HOME 并运行 pia doctor。");
    process.exitCode = 1;
  }
} else if (args.length === 1 && action === "doctor") {
  const result = await doctor(home);
  console.log(result.text);
  if (!result.ok) process.exitCode = 1;
} else if (action === "logs") {
  process.exitCode = await logsCLI(args.slice(1));
} else if (serving) {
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
} else if (prompt) {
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
    await session.prompt(prompt, { expandPromptTemplates: false });
    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop")
      throw Error("Model turn did not finish.");
    console.log(session.getLastAssistantText() ?? "");
  } catch (error) {
    console.error("pia:", error instanceof Error ? error.message : "Prompt failed");
    process.exitCode = 1;
  } finally {
    try {
      saveSessionUsage(home, runtime.session.sessionManager.getEntries(), "cli");
    } catch {
      console.warn("pia: 无法保存本次用量。");
    }
    await runtime.dispose();
  }
} else if (local) {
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
  pia mail setup | status | test | remove
  ${debounceHelp}
  ${wakeHelp}

模型与工具
${modelUsage}
${mcpUsage}

运行与查询
  pia serve | reload | doctor
  ${logsUsage}
  pia ${queries.join(" | ")}
  pia emit NAME JSON [KEY]
  ${usageHelp}

数据与维护
  pia storage
  ${maintenanceHelp}
  pia --version | update [--check | vX.Y.Z] | uninstall`,
  );
  process.exitCode = action === "--help" ? 0 : 1;
}
