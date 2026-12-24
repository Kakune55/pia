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

export function saveSearchKeys(home: string, tokens: Record<string, string>) {
  const raw = rawEnv(home, "pia.env");
  let next = raw ?? "";
  const before = parseEnv(next);
  for (const [key, token] of Object.entries(tokens)) {
    if (
      !["EXA_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY"].includes(key) ||
      !/^[\w.+=/-]+$/.test(token)
    )
      throw Error();
    const line = `${key}=${token}`;
    next =
      before[key] === undefined
        ? `${next}${next && !next.endsWith("\n") ? "\n" : ""}${line}\n`
        : next.replace(
            new RegExp(
              `^([ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=[ \\t]*)["']?[\\w.+=/-]*["']?([ \\t]*(?:#.*)?)$`,
              "m",
            ),
            `$1${token}$2`,
          );
  }
  if (!isDeepStrictEqual(parseEnv(next), { ...before, ...tokens })) throw Error("请检查 pia.env");
  const file = join(home, "pia.env");
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
  try {
    if (rawEnv(home, "pia.env") !== raw) throw Error();
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  Object.assign(process.env, tokens);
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
