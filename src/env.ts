import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

export function privateEnv(home: string, name: "pia.env" | "telegram.env") {
  let fd: number;
  try {
    fd = openSync(
      join(home, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw Error(`无法打开 ${name}，请检查文件和权限（600）。`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw Error(`请检查 ${name} 的所有者和权限（600）。`);
    try {
      return parseEnv(readFileSync(fd, "utf8"));
    } catch {
      throw Error(`无法解析 ${name}。`);
    }
  } finally {
    closeSync(fd);
  }
}

const reserved = new Set([
  "HOME",
  "PIA_HOME",
  "PI_CODING_AGENT_DIR",
  "PIA_VERSION",
  "PIA_SERVICE_SCOPE",
  "PIA_MANAGED_RESTART",
  "INVOCATION_ID",
]);
export function loadEnv(home: string, env: NodeJS.ProcessEnv) {
  for (const [key, value] of Object.entries(privateEnv(home, "pia.env") ?? {})) {
    if (!reserved.has(key) && env[key] === undefined) env[key] = value;
  }
}
