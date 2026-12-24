import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";

function rawEnv(home: string, name: "pia.env" | "telegram.env") {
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
      return readFileSync(fd, "utf8");
    } catch {
      throw Error(`无法解析 ${name}。`);
    }
  } finally {
    closeSync(fd);
  }
}
export function privateEnv(home: string, name: "pia.env" | "telegram.env") {
  const raw = rawEnv(home, name);
  if (raw !== undefined) return parseEnv(raw);
}

export function saveSearchKey(home: string, key: string, token: string) {
  if (!["TAVILY_API_KEY", "BRAVE_API_KEY"].includes(key) || !/^[\w.+=/-]+$/.test(token))
    throw Error();
  const raw = rawEnv(home, "pia.env");
  const before = parseEnv(raw ?? "");
  const line = `${key}=${token}`;
  const next =
    before[key] === undefined
      ? `${raw ? `${raw}\n` : ""}${line}\n`
      : raw?.replace(new RegExp(`^${key}=[\\w.+=/-]*$`, "m"), line);
  if (!next || !isDeepStrictEqual(parseEnv(next), { ...before, [key]: token }))
    throw Error("请检查 pia.env");
  const file = join(home, "pia.env");
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
  try {
    if (rawEnv(home, "pia.env") !== raw) throw Error();
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  process.env[key] = token;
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
