import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { inspect } from "./admin";

const presets = {
  exa: {
    url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa",
    enabled: true,
    exposure: "direct",
    description: "搜索公开网页、读取网页正文。",
    timeout: 20,
  },
  context7: {
    url: "https://mcp.context7.com/mcp",
    enabled: false,
    exposure: "deferred",
    description: "查询软件库的最新文档和代码示例。",
    timeout: 20,
  },
} satisfies Record<string, McpServerConfig>;
export const mcpUsage = `  pia mcp list | status
  pia mcp enable <名称> | disable <名称>
  pia mcp add [名称 URL] | remove <名称>`;
const pathOf = (home: string) => join(home, "mcp.json");
const format = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
export function initMcp(home: string) {
  const path = pathOf(home);
  if (lstatSync(path, { throwIfNoEntry: false })) return;
  const tmp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(tmp, format({ mcpServers: presets }), { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    unlinkSync(tmp);
  }
}
export function usableMcp(home: string) {
  const info = lstatSync(pathOf(home), { throwIfNoEntry: false });
  return info?.isFile() && info.uid === process.getuid?.();
}
function read(home: string) {
  if (!usableMcp(home)) throw Error();
  return readFileSync(pathOf(home), "utf8");
}
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export function readMcp(home: string) {
  const original = read(home);
  const config: unknown = JSON.parse(original.replace(/^\uFEFF/, ""));
  if (!object(config)) throw Error();
  if (config.mcpServers === undefined) config.mcpServers = {};
  const servers = config.mcpServers;
  if (!object(servers)) throw Error();
  return { original, config, servers };
}
function validUrl(s: string) {
  try {
    const u = new URL(s);
    return (
      !u.username &&
      !u.password &&
      !u.hash &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}
const validName = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s) && s !== "__proto__";
const namespace = (s: string) => s.replaceAll("-", "_");
async function wizard() {
  const ui = await import("@clack/prompts");
  ui.intro("pia · 添加 HTTP MCP");
  const name = await ui.text({
    message: "服务名称",
    validate: (v) => (validName(v ?? "") ? undefined : "请使用字母、数字、- 或 _"),
  });
  if (ui.isCancel(name)) return;
  const url = await ui.text({
    message: "服务 URL（请勿输入密钥）",
    validate: (v) => (validUrl(v ?? "") ? undefined : "请使用 HTTPS 或本机 HTTP 地址"),
  });
  if (ui.isCancel(url)) return;
  const exposure = await ui.select({
    message: "工具加载方式",
    options: [
      { value: "deferred", label: "按需发现" },
      { value: "direct", label: "直接加载" },
    ],
  });
  if (
    ui.isCancel(exposure) ||
    (await ui.confirm({
      message: `信任 ${new URL(url).origin} 并启用？调用时会向它发送工具参数。`,
      initialValue: false,
    })) !== true
  )
    return;
  return { name, url, exposure };
}
async function live(home: string) {
  const results = await Promise.all(
    ["telegram", "wechat", "qq"].map(async (channel) => {
      try {
        return `${channel} · ${await inspect(channel === "telegram" ? home : join(home, channel), "mcp-tools")}`;
      } catch {
        return undefined;
      }
    }),
  );
  return results.filter(Boolean).join("\n") || "未连接到常驻服务。";
}
export async function mcpCLI(home: string, args: string[]) {
  const fail = (text: string) => ({ ok: false, text });
  if (!args.length || args[0] === "--help") return { ok: true, text: mcpUsage };
  try {
    initMcp(home);
    const { original, config, servers } = readMcp(home);
    const [action = "", id = "", address = ""] = args;
    if (args.length === 1 && (action === "list" || action === "status")) {
      const entries = Object.entries(servers);
      const nameWidth = entries.reduce(
        (width, [name]) => (validName(name) ? Math.max(width, name.length) : width),
        0,
      );
      const transportWidth = entries.some(([, c]) => object(c) && "command" in c) ? 5 : 4;
      const labels = { direct: "直接加载", deferred: "按需发现", codemode: "代码调用" };
      const rows = entries.map(([name, c]) => {
        if (!validName(name) || !object(c) || !("url" in c || "command" in c))
          return "无效条目，请检查 mcp.json";
        const mode = c.exposure ?? "codemode";
        const label =
          mode === "direct" || mode === "deferred" || mode === "codemode" ? labels[mode] : "未知";
        const transport = "url" in c ? "HTTP" : "stdio";
        return `${name.padEnd(nameWidth)} · ${c.enabled === false ? "停用" : "启用"} · ${transport.padEnd(transportWidth)} · ${label}`;
      });
      if (action === "status") rows.push(`主助理已注册的 MCP 工具：\n${await live(home)}`);
      return { ok: true, text: rows.join("\n") || "未配置 MCP。" };
    }
    let name = id;
    if (action === "add" && (args.length === 1 || args.length === 3)) {
      if (!id && (!process.stdin.isTTY || !process.stdout.isTTY)) return fail(mcpUsage);
      const value =
        args.length === 3 ? { name: id, url: address, exposure: "deferred" } : await wizard();
      if (!value) return { ok: true, text: "已取消。" };
      name = value.name;
      if (!validName(name) || !validUrl(value.url))
        return fail("请检查名称和地址（HTTPS 或本机 HTTP）。");
      if (Object.keys(servers).some((key) => namespace(key) === namespace(name)))
        return fail("名称已存在或冲突。");
      servers[name] = { url: value.url, enabled: true, exposure: value.exposure };
    } else if (args.length === 2 && ["remove", "enable", "disable"].includes(action)) {
      if (!validName(name) || !Object.hasOwn(servers, name)) return fail("找不到服务。");
      const entry = servers[name];
      if (action === "remove") delete servers[name];
      else if (object(entry)) entry.enabled = action === "enable";
      else throw Error();
    } else return fail(mcpUsage);
    saveMcp(home, original, config);
    return {
      ok: true,
      text: `已更新 ${name}。常驻服务运行 pia reload 生效，终端会话输入 /reload。`,
    };
  } catch {
    return fail("无法管理 MCP，请检查 mcp.json 的 JSON 格式、所有者和写入权限。");
  }
}

function saveMcp(home: string, original: string, config: Record<string, unknown>) {
  const path = pathOf(home);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, format(config), { flag: "wx", mode: 0o600 });
  let saved = false;
  try {
    if (read(home) !== original) throw Error("配置已被修改，请重试。");
    renameSync(tmp, path);
    saved = true;
  } finally {
    if (!saved) unlinkSync(tmp);
  }
}
export function mcpChoices(home: string) {
  const { original, config, servers } = readMcp(home);
  const options = Object.entries(servers).map(([value, c]) => {
    if (!validName(value) || !object(c)) throw Error();
    return { value, label: value, enabled: c.enabled !== false };
  });
  return {
    options,
    save(selected: string[]) {
      let changed = false;
      for (const item of options) {
        const entry = servers[item.value];
        const enabled = selected.includes(item.value);
        if (item.enabled !== enabled && object(entry)) {
          entry.enabled = enabled;
          changed = true;
        }
      }
      if (changed) saveMcp(home, original, config);
    },
  };
}
