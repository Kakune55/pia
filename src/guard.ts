import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const sensitive = [
  "auth.json",
  "mcp.json",
  "mcp.json.tmp",
  "mcp-auth.json",
  "mcp.log",
  "telegram.env",
  "pia.env",
  "models.json",
  "mail.json",
  "qq.json",
  "wechat.json",
];

function absolute(path: string, cwd: string) {
  return resolve(cwd, path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir()));
}

function canonical(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function credentialPath(home: string, path: string) {
  function protectedName(name: string) {
    return (
      sensitive.includes(name) ||
      /^(channels|browser|backups|agent-browser|tools\/agent-browser|outbox|run)(\/|$)/.test(
        name,
      ) ||
      /^(qq|wechat|telegram-\d+)\.sqlite(?:-journal|-wal|-shm)?$/.test(name) ||
      /^(mail\.json\.|models\.json\.|mcp\.json\.|pia\.env\.|\.pair-)/.test(name)
    );
  }
  return (
    protectedName(relative(home, path)) || protectedName(relative(canonical(home), canonical(path)))
  );
}

// Catch common destructive commands before dispatch. This deliberately only
// inspects literal arguments; an unrestricted shell is not a security boundary.
export function shellRisk(command: string, cwd: string, home: string) {
  const roots = new Set([
    "/",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib64",
    "/opt",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/sys",
    "/tmp",
    "/usr",
    "/var",
    homedir(),
    resolve(import.meta.dir, ".."),
    home,
    join(home, "workspace"),
    join(home, "sessions"),
    join(home, "skills"),
    join(home, "state"),
    join(home, "extensions"),
  ]);
  for (const part of command.replaceAll("\\\n", "").split(/[;&|()\n`]/)) {
    const words = part.trim().replace(/['"]/g, "").split(/\s+/);
    const index = words.findIndex(
      (word) => !/^(?:\w+=|(?:\/\S*\/)?(?:sudo|command|exec|env)$)/.test(word),
    );
    if (index < 0) continue;
    const name = words[index]?.split("/").at(-1);
    words.splice(0, index + 1);
    if (!name) continue;
    for (const word of words) {
      const arg = word.replace(/^(?:\d*[<>]+|--?[\w-]+=)/, "");
      if (arg && !arg.startsWith("-") && credentialPath(home, absolute(arg, cwd)))
        return "直接访问 pia 凭据配置";
    }
    if (
      /^(?:mkfs(?:\.\w+)?|wipefs|blkdiscard|mkswap)$/.test(name) ||
      (name === "dd" && words.some((w) => w.startsWith("of=/dev/") && w !== "of=/dev/null"))
    )
      return "格式化或覆盖设备";
    if (name === "rm" && words.some((w) => w === "--recursive" || /^-[^-]*[rR]/.test(w))) {
      for (const word of words) {
        if (word.startsWith("-")) continue;
        const target = absolute(word, cwd);
        if (roots.has(target) || roots.has(target.replace(/\/\*+$/, "") || "/"))
          return "递归删除系统或 pia 关键目录";
      }
    }
  }
}

export function guard(home: string): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", (event, ctx) => {
      const { command, path }: Record<string, unknown> = event.input;
      let risk: string | undefined;
      if (event.toolName === "bash" && typeof command === "string")
        risk = shellRisk(command, ctx.cwd, home);
      if (
        ["read", "edit", "write", "view_image"].includes(event.toolName) &&
        typeof path === "string"
      ) {
        const raw = path.replace(/^@/, "");
        let file: string;
        try {
          file = absolute(/^file:/i.test(raw) ? fileURLToPath(raw) : raw, ctx.cwd);
        } catch {
          return { block: true, reason: "无法确认文件路径。" };
        }
        if (credentialPath(home, file)) risk = "直接访问 pia 凭据配置";
      }
      if (risk)
        return {
          block: true,
          reason: `pia 已拦截：${risk}。本次调用未执行。禁止绕过限制执行受阻操作；可继续独立且安全的步骤。`,
        };
    });
  };
}
