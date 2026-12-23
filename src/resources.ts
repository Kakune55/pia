import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import { type ParseError, parse } from "jsonc-parser";

export const MiB = 1024 * 1024;

// Pi's CLI applies httpProxy itself; embedded SDK sessions need the same environment.
const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const inheritedProxy = new Map(proxyKeys.map((key) => [key, process.env[key]]));
export function applyProxy(home: string) {
  const file = join(home, "settings.json");
  if (!existsSync(file)) return;
  const proxy = parse(readFileSync(file, "utf8"), [], { allowTrailingComma: true })?.httpProxy;
  for (const [key, original] of inheritedProxy) {
    const value = (typeof proxy === "string" && proxy.trim()) || original;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
export const defaults = {
  maxReceiveMiB: 20,
  maxSendMiB: 20,
  previewMaxEdge: 1280,
  visionBudgetMiB: 8,
  minFreeMiB: 256,
};
export type Limits = typeof defaults;

export function attachmentLimits(home: string): Limits {
  let raw: string;
  try {
    raw = readFileSync(join(home, "settings.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw error;
  }
  const errors: ParseError[] = [];
  const options = parse(raw, errors, { allowTrailingComma: true })?.attachments;
  if (
    errors.length ||
    (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options)))
  )
    throw Error("请检查 settings.json 中的 attachments 配置。");
  function setting(key: keyof Limits, min: number, max: number) {
    const value = options?.[key] === undefined ? defaults[key] : options[key];
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw Error(`attachments.${key} 必须是 ${min} 到 ${max} 的整数。`);
    return value as number;
  }
  return {
    maxReceiveMiB: setting("maxReceiveMiB", 1, 100),
    maxSendMiB: setting("maxSendMiB", 1, 100),
    previewMaxEdge: setting("previewMaxEdge", 256, 4096),
    visionBudgetMiB: setting("visionBudgetMiB", 1, 32),
    minFreeMiB: setting("minFreeMiB", 0, 1048576),
  };
}

export class LowSpace extends Error {
  constructor() {
    super("磁盘可用空间不足，已停止写入附件。请先清理空间。");
  }
}
export async function requireSpace(dir: string, bytes: number, reserveMiB: number) {
  const disk = await statfs(dir);
  if (disk.bavail * disk.bsize < bytes + reserveMiB * MiB) throw new LowSpace();
}

const release = join(import.meta.dir, "../VERSION");
const version =
  process.env.PIA_VERSION ??
  (existsSync(release) ? readFileSync(release, "utf8").trim() : "source");
export function processStatus() {
  const seconds = Math.floor(process.uptime());
  return `pia ${version} · 运行 ${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分 ${seconds % 60} 秒 · 进程 RSS ${(process.memoryUsage.rss() / MiB).toFixed(1)} MiB`;
}

export async function storage(home: string) {
  const groups = new Map<string, number>(
    ["会话", "收到的附件", "发件箱", "记忆", "其他工作文件", "数据库", "其他"].map(
      (k) => [k, 0] as const,
    ),
  );
  const seen = new Set<string>();
  async function walk(relative: string) {
    const path = join(home, relative);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        for (const entry of await readdir(path)) await walk(join(relative, entry));
        return;
      }
      if (!info.isFile()) return;
      const key = `${info.dev}:${info.ino}`;
      if (seen.has(key)) return;
      seen.add(key);
      const group = relative.startsWith("sessions/")
        ? "会话"
        : relative.startsWith("workspace/uploads/")
          ? "收到的附件"
          : relative.startsWith("outbox/")
            ? "发件箱"
            : relative === "workspace/MEMORY.md" || relative.startsWith("workspace/memory/")
              ? "记忆"
              : relative.startsWith("workspace/")
                ? "其他工作文件"
                : /\.sqlite(?:-journal|-wal|-shm)?$/.test(relative)
                  ? "数据库"
                  : "其他";
      groups.set(group, (groups.get(group) ?? 0) + info.blocks * 512);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const disk = await statfs(home);
  await walk("");
  const size = (n: number) => `${(n / MiB).toFixed(2)} MiB`;
  return [
    `${home} · 文件占用 ${size([...groups.values()].reduce((a, b) => a + b, 0))}`,
    ...[...groups].map(([k, v]) => `${k}：${size(v)}`),
    `所在磁盘可用：${size(disk.bavail * disk.bsize)}`,
  ].join("\n");
}
