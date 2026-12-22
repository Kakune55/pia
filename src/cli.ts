#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { localSession, openRuntime } from "./session";

const args = Bun.argv.slice(2);
if (args.length || !process.stdin.isTTY || !process.stdout.isTTY) {
  console.log("Usage: bun run pia  (interactive terminal; data: $PIA_HOME or ~/.pia)");
  process.exit(args[0] === "--help" ? 0 : 1);
}

const home = resolve(process.env.PIA_HOME || join(homedir(), ".pia"));
// Pi's TUI also uses process-wide paths for config, credentials and logs.
process.env.PI_CODING_AGENT_DIR = home;
const manager = localSession(home);
process.chdir(manager.getCwd());
const runtime = await openRuntime({ home, role: "assistant", manager });
try {
  await new InteractiveMode(runtime).run();
} finally {
  await runtime.dispose();
}
