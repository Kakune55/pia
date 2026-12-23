#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { doctor, emit, inspect, queries } from "./admin";
import { loginQQ } from "./qq";
import { serve } from "./serve";
import { localSession, openRuntime, prepareHome } from "./session";
import { loginWechat } from "./wechat";

const args = Bun.argv.slice(2);
const home = resolve(process.env.PIA_HOME || join(homedir(), ".pia"));
// Pi's TUI also uses process-wide paths for config, credentials and logs.
process.env.PI_CODING_AGENT_DIR = home;
if (args[0] !== "serve") {
  delete process.env.PIA_TELEGRAM_TOKEN;
  delete process.env.PIA_TELEGRAM_PROXY;
}
const im = args[0] === "qq" || args[0] === "wechat" ? args[0] : undefined;
const label = im === "qq" ? "QQ" : "微信";
if (im && args.length === 2 && args[1] === "login") {
  prepareHome(home);
  try {
    await (im === "qq" ? loginQQ : loginWechat)(home);
  } catch {
    console.error(`${label}登录未完成。请用交互终端重新扫码，并确认是同一账号。`);
    process.exitCode = 1;
  }
} else if (im && args.length === 2 && args[1] && queries.includes(args[1])) {
  try {
    console.log(await inspect(join(home, im), args[1]));
  } catch {
    console.error(`${label}渠道未连接。请检查 pia logs 或重新登录。`);
    process.exitCode = 1;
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
    console.log(await inspect(home, args[0]));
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
      [journal, "-u", "pia", "--no-pager", "-n", "80", "-g", "^pia: ", ...args.slice(1)],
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
    `Usage: pia [serve | qq login | qq status | wechat login | wechat status | -p "prompt" | ${queries.join(" | ")} | emit NAME JSON [KEY] | doctor | logs [-f]]  (data: $PIA_HOME or ~/.pia)`,
  );
  process.exitCode = args[0] === "--help" ? 0 : 1;
}
