#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { serve } from "./serve";
import { localSession, openRuntime } from "./session";

const args = Bun.argv.slice(2);
const home = resolve(process.env.PIA_HOME || join(homedir(), ".pia"));
// Pi's TUI also uses process-wide paths for config, credentials and logs.
process.env.PI_CODING_AGENT_DIR = home;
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
} else if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
  delete process.env.PIA_TELEGRAM_TOKEN;
  const manager = localSession(home);
  process.chdir(manager.getCwd());
  const runtime = await openRuntime({ home, role: "assistant", manager });
  try {
    await new InteractiveMode(runtime).run();
  } finally {
    await runtime.dispose();
  }
} else {
  console.log("Usage: bun run pia [serve]  (local TUI or Telegram; data: $PIA_HOME or ~/.pia)");
  process.exitCode = args[0] === "--help" ? 0 : 1;
}
