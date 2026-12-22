#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { serve } from "./serve";
import { localSession, openRuntime, prepareHome } from "./session";

const args = Bun.argv.slice(2);
const home = resolve(process.env.PIA_HOME || join(homedir(), ".pia"));
// Pi's TUI also uses process-wide paths for config, credentials and logs.
process.env.PI_CODING_AGENT_DIR = home;
if (args[0] !== "serve") {
  delete process.env.PIA_TELEGRAM_TOKEN;
  delete process.env.PIA_TELEGRAM_PROXY;
}
if (args.length === 1 && args[0] === "serve") {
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
    'Usage: pia [serve | -p "prompt"]  (local TUI, Telegram or one shot; data: $PIA_HOME or ~/.pia)',
  );
  process.exitCode = args[0] === "--help" ? 0 : 1;
}
