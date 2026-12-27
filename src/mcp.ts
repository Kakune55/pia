import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { mcpNamespace as namespace, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { channels, requestMcp } from "./admin";
import { saveSearchKeys } from "./env";
import { paths } from "./paths";
import { searchProviders } from "./search";

const browser = "agent-browser";
const version = "0.45.1";
function browserPreset(home: string, v2?: boolean) {
  const { tool: root, browser: data } = paths(home, v2);
  return {
    command: process.execPath,
    args: [
      "--no-env-file",
      join(root, "node_modules/agent-browser/bin/agent-browser.js"),
      "mcp",
      "--config",
      join(data, "config.json"),
    ],
    env: {
      HOME: root,
      AGENT_BROWSER_PROFILE: join(data, "profile"),
      AGENT_BROWSER_SESSION: `pia-${Bun.hash(home).toString(16)}`,
    },
    enabled: false,
    exposure: "deferred",
    description: "操作本地无头浏览器，读取动态网页、点击、填写表单和截图。",
    timeout: 60,
  } satisfies McpServerConfig;
}
export function migrateBrowser(home: string) {
  if (!lstatSync(pathOf(home), { throwIfNoEntry: false })) return;
  const { original, config, servers } = readMcp(home);
  const entry = servers[browser];
  const old = browserPreset(home, false);
  if (
    !object(entry) ||
    JSON.stringify(entry.args) !== JSON.stringify(old.args) ||
    !object(entry.env) ||
    entry.env.HOME !== old.env.HOME ||
    entry.env.AGENT_BROWSER_PROFILE !== old.env.AGENT_BROWSER_PROFILE
  )
    return;
  const next = browserPreset(home, true);
  entry.args = next.args;
  entry.command = process.execPath;
  entry.env = { ...entry.env, ...next.env };
  saveMcp(home, original, config);
}
function managed(home: string, entry: unknown) {
  return (
    object(entry) &&
    Array.isArray(entry.args) &&
    entry.args[1] === browserPreset(home).args[1] &&
    entry.args[2] === "mcp"
  );
}
export function browserEnabled(home: string) {
  try {
    const entry = readMcp(home).servers[browser];
    return object(entry) && entry.enabled !== false && managed(home, entry);
  } catch {
    return false;
  }
}
export class McpInstallError extends Error {}
async function installBrowser(home: string) {
  const { args, env } = browserPreset(home);
  const cwd = env.HOME;
  try {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(cwd, "package.json"),
      format({ private: true, dependencies: { [browser]: version } }),
      { mode: 0o600 },
    );
    const data = paths(home).browser;
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const config = join(data, "config.json");
    if (!lstatSync(config, { throwIfNoEntry: false }))
      writeFileSync(config, "{}\n", { flag: "wx", mode: 0o600 });
    for (const command of [
      ["install", "--ignore-scripts"],
      [...args.slice(0, 2), "install"],
    ]) {
      const child = Bun.spawn([process.execPath, ...command], {
        cwd,
        env: { ...process.env, ...env },
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await child.exited) !== 0) throw Error();
    }
  } catch {
    throw new McpInstallError(
      "agent-browser 或 Chrome 安装失败，未保存 MCP 更改。请检查网络、磁盘和目录权限后重试。",
    );
  }
}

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
const bravePackage = "@brave/brave-search-mcp-server";
function searchPresets(home: string): Record<string, McpServerConfig> {
  return {
    exa: { ...presets.exa, enabled: false },
    tavily: {
      url: "https://mcp.tavily.com/mcp/",
      headers: { Authorization: `Bearer \${TAVILY_API_KEY}` },
      enabled: false,
      exposure: "direct",
      timeout: 20,
    },
    brave: {
      command: process.execPath,
      args: [
        "--no-env-file",
        join(home, "tools/brave/node_modules", bravePackage, "dist/index.js"),
        "--enabled-tools",
        "brave_web_search",
      ],
      env: { BRAVE_API_KEY: `\${BRAVE_API_KEY}` },
      enabled: false,
      exposure: "direct",
      timeout: 20,
    },
  };
}
const exaHeaders = { "x-api-key": `\${EXA_API_KEY}` };
function searches(home: string, servers: Record<string, unknown>) {
  return Object.entries(searchPresets(home)).filter(([name, preset]) => {
    const current = servers[name];
    return (
      current === undefined ||
      (object(current) &&
        (name === "exa"
          ? current.url === presets.exa.url &&
            !current.auth &&
            !current.oauth &&
            (!current.headers || isDeepStrictEqual(current.headers, exaHeaders))
          : isDeepStrictEqual({ ...current, enabled: false }, preset)))
    );
  });
}
async function installBrave(home: string) {
  const cwd = join(home, "tools/brave");
  const installed = () =>
    Bun.file(join(cwd, "node_modules", bravePackage, "dist/index.js")).size > 0;
  if (installed()) return;
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(cwd, "package.json"),
    format({ private: true, dependencies: { [bravePackage]: "2.2.0" } }),
  );
  const child = Bun.spawn([process.execPath, "install", "--ignore-scripts"], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0 || !installed())
    throw new McpInstallError("Brave Search 安装失败，请检查网络和目录权限。");
}
export const mcpUsage = `  pia mcp                       # 交互勾选服务
  pia mcp list | status [名称] | inspect <名称>
  pia mcp reconnect <名称> [--channel telegram|qq|wechat]
  pia mcp import <文件> [--replace 名称]
  pia mcp enable <名称> | disable <名称>
  pia mcp add [名称 URL] | remove <名称>`;
const pathOf = (home: string) => join(home, "mcp.json");
const format = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
export function initMcp(home: string) {
  const path = pathOf(home);
  if (lstatSync(path, { throwIfNoEntry: false })) return;
  const tmp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(tmp, format({ mcpServers: { ...presets, [browser]: browserPreset(home) } }), {
    mode: 0o600,
    flag: "wx",
  });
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
function offerBrowser(home: string, servers: Record<string, unknown>) {
  if (!Object.keys(servers).some((key) => namespace(key) === namespace(browser)))
    servers[browser] = browserPreset(home);
}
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
async function live(home: string, name?: string) {
  const results = await Promise.all(
    channels(home).map(async ({ name: channel, root }) => {
      try {
        return `[${channel}]\n${(await requestMcp(root, "status", name)).text}`;
      } catch {
        return `${channel} · 无法查询 MCP，请检查服务和版本。`;
      }
    }),
  );
  return results.join("\n") || "未连接到常驻服务。";
}
const labels = { direct: "直接加载", deferred: "按需发现", codemode: "代码调用", hidden: "隐藏" };
function exposure(value: unknown): value is keyof typeof labels {
  return typeof value === "string" && Object.hasOwn(labels, value);
}
function importServers(file: string, servers: Record<string, unknown>, replace?: string) {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new McpInstallError("无法读取导入文件，请检查路径和 JSON 格式。");
  }
  if (!object(data) || !object(data.mcpServers) || !Object.keys(data.mcpServers).length)
    throw new McpInstallError("需要非空的 mcpServers 对象。");
  const names = Object.keys(data.mcpServers);
  if (
    replace !== undefined &&
    (names.length !== 1 || names[0] !== replace || !Object.hasOwn(servers, replace))
  )
    throw new McpInstallError("--replace 仅允许替换指定的单个已有服务。");
  for (const [name, entry] of Object.entries(data.mcpServers)) {
    if (!validName(name)) throw new McpInstallError("服务名称仅支持字母、数字、- 和 _。");
    if (Object.keys(servers).some((key) => key !== replace && namespace(key) === namespace(name)))
      throw new McpInstallError(`${name} 名称已存在或冲突。`);
    const result = validateMcpServerConfig(name, entry);
    if (result.kind === "invalid") throw new McpInstallError(result.error);
    const { exposure: mode, toolExposure, auth } = result.config;
    if (
      (mode !== undefined && !exposure(mode)) ||
      (toolExposure !== undefined &&
        (!object(toolExposure) || !Object.values(toolExposure).every(exposure)))
    )
      throw new McpInstallError(`${name} 的 exposure 或 toolExposure 无效。`);
    if (
      auth !== undefined &&
      (!object(auth) || typeof auth.provider !== "string" || !auth.provider)
    )
      throw new McpInstallError(`${name} 的 auth.provider 无效。`);
    if (auth !== undefined && (result.kind !== "http" || !validUrl(result.config.url)))
      throw new McpInstallError(`${name} 使用 auth 时需要 HTTPS 或本机 HTTP 地址。`);
    servers[name] = entry;
  }
  return names.join("、");
}
export async function mcpCLI(home: string, args: string[]) {
  const fail = (text: string) => ({ ok: false, text });
  if (!args.length || args[0] === "--help") return { ok: true, text: mcpUsage };
  try {
    initMcp(home);
    const { original, config, servers } = readMcp(home);
    const [action = "", id = "", address = ""] = args;
    if (action === "reconnect") {
      if (
        !validName(id) ||
        !(args.length === 2 || (args.length === 4 && address === "--channel" && args[3]))
      )
        return fail(mcpUsage);
      const targets = channels(home).filter((t) => !args[3] || args[3] === t.name);
      if (targets.length > 1) return fail("发现多个渠道，请用 --channel 指定重连渠道。");
      if (!targets[0]) return fail("未连接到指定渠道的常驻服务。");
      try {
        return await requestMcp(targets[0].root, "reconnect", id);
      } catch {
        return fail("无法确认重连结果，请用 pia mcp status 核对。");
      }
    }
    if (
      (args.length === 1 && action === "list") ||
      (action === "status" && args.length <= 2) ||
      (action === "inspect" && args.length === 2)
    ) {
      if (args.length === 2 && (!validName(id) || !Object.hasOwn(servers, id)))
        return fail("找不到服务。");
      const entries = Object.entries(servers).filter(([key]) => !id || key === id);
      const nameWidth = entries.reduce(
        (width, [name]) => (validName(name) ? Math.max(width, name.length) : width),
        0,
      );
      const transportWidth = entries.some(([, c]) => object(c) && "command" in c) ? 5 : 4;
      const rows = entries.map(([name, c]) => {
        if (!validName(name) || !object(c) || !("url" in c || "command" in c))
          return "无效条目，请检查 mcp.json";
        const mode = c.exposure ?? "codemode";
        const label = exposure(mode) ? labels[mode] : "未知";
        const transport = "url" in c ? "HTTP" : "stdio";
        return `${name.padEnd(nameWidth)} · ${c.enabled === false ? "停用" : "启用"} · ${transport.padEnd(transportWidth)} · ${label}`;
      });
      const entry = servers[id];
      if (action === "inspect" && object(entry)) {
        if (typeof entry.command === "string" && /^[\w./@+-]+$/.test(entry.command))
          rows.push(`command: ${entry.command}`);
        for (const field of ["env", "headers"]) {
          const values = entry[field];
          if (object(values))
            rows.push(`${field}: ${Object.keys(values).filter(validName).join(", ")}`);
        }
      }
      if (action === "status") rows.push(await live(home, id || undefined));
      return { ok: true, text: rows.join("\n") || "未配置 MCP。" };
    }
    let name = id;
    if (
      action === "import" &&
      id &&
      (args.length === 2 || (args.length === 4 && address === "--replace"))
    ) {
      name = importServers(id, servers, args[3]);
    } else if (action === "add" && (args.length === 1 || args.length === 3)) {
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
      if (action === "enable" && name === browser) offerBrowser(home, servers);
      if (action === "enable") {
        const choices = searches(home, servers);
        const preset = choices.find(([id]) => id === name)?.[1];
        if (preset) {
          const provider = searchProviders.find((p) => p.value === name);
          if (provider && !provider.optional && !process.env[provider.key])
            return fail(`请先运行 pia mcp 配置 ${provider.key}。`);
          if (name === "brave") await installBrave(home);
          servers[name] ??= preset;
          const entry = servers[name];
          if (name === "exa" && object(entry) && process.env.EXA_API_KEY)
            entry.headers = exaHeaders;
        }
      }
      if (!validName(name) || !Object.hasOwn(servers, name)) return fail("找不到服务。");
      const entry = servers[name];
      if (action === "remove") delete servers[name];
      else if (object(entry)) {
        if (action === "enable" && name === browser && managed(home, entry)) {
          await installBrowser(home);
          entry.command = process.execPath;
        }
        entry.enabled = action === "enable";
      } else throw Error();
    } else return fail(mcpUsage);
    saveMcp(home, original, config);
    return {
      ok: true,
      text: `已更新 ${name}。常驻服务运行 pia reload 生效，终端会话输入 /reload。`,
    };
  } catch (error) {
    if (error instanceof McpInstallError) return fail(error.message);
    return fail("无法管理 MCP，请检查 mcp.json 的 JSON 格式、所有者和写入权限。");
  }
}

function saveMcp(home: string, original: string, config: Record<string, unknown>) {
  const path = pathOf(home);
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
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
  const search = searches(home, servers);
  const missing = new Set(search.filter(([id]) => !Object.hasOwn(servers, id)).map(([id]) => id));
  const existing = Object.hasOwn(servers, browser);
  offerBrowser(home, servers);
  for (const [id, preset] of search) servers[id] ??= preset;
  const options = Object.entries(servers).map(([value, c]) => {
    if (!validName(value) || !object(c)) throw Error();
    return {
      value,
      label: value,
      enabled: c.enabled !== false,
      search: search.some(([id]) => id === value),
      virtual: missing.has(value) || (value === browser && !existing),
      browser: value === browser && managed(home, c),
    };
  });
  return {
    options,
    async save(
      selected: string[],
      tokens: Record<string, string> = {},
      section: "all" | "search" | "mcp" = "all",
    ) {
      if (
        section !== "mcp" &&
        options.some((o) => o.search && o.value === "brave" && selected.includes(o.value))
      )
        await installBrave(home);
      let changed = false;
      for (const item of options) {
        if (section !== "all" && item.search !== (section === "search")) {
          if (item.virtual) delete servers[item.value];
          continue;
        }
        const entry = servers[item.value];
        const enabled = selected.includes(item.value);
        if (
          enabled &&
          item.search &&
          item.value === "exa" &&
          object(entry) &&
          !entry.headers &&
          (tokens.EXA_API_KEY || process.env.EXA_API_KEY)
        ) {
          entry.headers = exaHeaders;
          changed = true;
        }
        if (item.virtual && !enabled) delete servers[item.value];
        if (item.enabled !== enabled && object(entry)) {
          if (enabled && item.browser) {
            await installBrowser(home);
            entry.command = process.execPath;
          }
          entry.enabled = enabled;
          changed = true;
        }
      }
      if (Object.keys(tokens).length) {
        if (read(home) !== original) throw Error();
        saveSearchKeys(home, tokens);
      }
      if (changed) saveMcp(home, original, config);
      return changed || Object.keys(tokens).length > 0;
    },
  };
}
