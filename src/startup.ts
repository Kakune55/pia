import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadEnv } from "./env";

// Run before the SDK and proxy code capture their environment.
process.umask(process.umask() | 0o077);
const home = resolve(process.env.PIA_HOME || join(homedir(), ".pia"));
process.env.PI_CODING_AGENT_DIR = home;
try {
  loadEnv(home, process.env);
} catch (error) {
  const action = Bun.argv[2];
  if (action !== "__complete")
    console.error("pia:", error instanceof Error ? error.message : "无法读取 pia.env。");
  if (!["doctor", "logs", "--version", "--help"].includes(action ?? "")) process.exit(1);
}
export const telegramFromEnv = !!process.env.PIA_TELEGRAM_TOKEN;
