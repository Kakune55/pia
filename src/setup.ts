import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as ui from "@clack/prompts";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { doctor } from "./admin";
import { channelNames } from "./channel";
import { channelMenu, channelStates, loginChannel } from "./channel-management";
import { clean } from "./clean";
import { offerRipgrep } from "./dependencies";
import { privateEnv } from "./env";
import { backup, exclusively } from "./layout";
import { initMcp, McpInstallError, mcpChoices, searchKey } from "./mcp";
import { answer, cancelled, modelMenu, SetupError } from "./menus";
import { addModel } from "./model-wizard";
import { paths } from "./paths";
import { storage } from "./resources";
import { prepareHome } from "./session";
import {
  applyProxy,
  currentDebounce,
  debounceCommand,
  readSettings,
  setProxy,
  validDebounceInput,
} from "./settings";

async function proxy(home: string) {
  const snapshot = readSettings(home);
  const value = answer(
    await ui.text({
      message: `网络代理（可选）· 回车${snapshot.settings.httpProxy ? "保留，输入 off 清除" : "跳过"}`,
      placeholder: "http://192.168.1.1:7890",
      validate(input) {
        const url = input?.trim();
        if (!url || url === "off") return;
        if (!/^https?:\/\/[^/@?#\s]+\/?$/i.test(url) || !URL.canParse(url))
          return "请输入不含账号密码的 HTTP(S) 代理地址。";
      },
    }),
  ).trim();
  if (!value) return;
  setProxy(snapshot, value === "off" ? undefined : value);
  ui.log.success("代理设置已保存，运行中的服务需重启生效。");
}
async function channels(home: string, escaped: () => boolean): Promise<void> {
  const options = channelStates(home)
    .filter((item) => !item.bound)
    .map(({ name, label }) => ({ value: name, label }));
  if (!options.length) {
    ui.log.info("渠道均已配置。");
    return;
  }
  const selected = answer(
    await ui.multiselect({
      message: "添加聊天渠道 · 空格多选，回车跳过",
      options,
      required: false,
    }),
  );
  try {
    for (const name of selected) await loginChannel(home, name);
  } catch (e) {
    if (e === cancelled && escaped()) return channels(home, escaped);
    throw e;
  }
}
export async function mcp(
  home: string,
  standalone = false,
  section: "all" | "search" | "mcp" = "all",
) {
  ui.log.info("启用的 MCP 会在会话启动时连接。调用时会向第三方发送搜索词、网址等参数。");
  initMcp(home);
  const { options, save } = mcpChoices(home);
  const providers = options.filter((o) => o.search && section !== "mcp");
  const others = options.filter((o) => !o.search && section !== "search");
  const cancel = () => {
    if (!standalone) throw cancelled;
  };
  const search = providers.length
    ? await ui.multiselect({
        message: "联网搜索 · 空格多选，可全部关闭",
        required: false,
        initialValues: providers.filter((o) => o.enabled).map((o) => o.value),
        options: [
          ...["exa", "tavily", "brave"]
            .filter((id) => providers.some((o) => o.value === id))
            .map((value) => ({
              value,
              label: value === "exa" ? "Exa" : value === "tavily" ? "Tavily" : "Brave Search",
              hint:
                value === "exa"
                  ? "可选 API Key，免密钥有免费限额"
                  : value === "brave"
                    ? "需要 API Key，首次启用下载官方 MCP"
                    : "需要 API Key",
            })),
        ],
      })
    : [];
  if (ui.isCancel(search)) return cancel();
  const tokens: Record<string, string> = {};
  for (const name of search) {
    const key = searchKey(name);
    if (!key) continue;
    const existing = process.env[key];
    if (existing && privateEnv(home, "pia.env")?.[key] !== existing)
      ui.log.info(`使用进程环境中的 ${key}，请确保常驻服务也已设置。`);
    else {
      const secret = await ui.password({
        message: `${key}${existing ? "（回车保留，输入新密钥替换）" : name === "exa" ? "（可选，回车免密钥使用）" : ""}`,
        validate: (v) =>
          (!v && (existing || name === "exa")) || /^[\w.+=/-]+$/.test(v ?? "")
            ? undefined
            : "请输入有效的 API Key",
      });
      if (ui.isCancel(secret)) return cancel();
      if (secret) tokens[key] = secret;
    }
  }
  if (section === "search" && !providers.length) {
    ui.log.info("内置搜索名称已被自定义服务占用，请在其他 MCP 中管理。");
    return;
  }
  const selected = others.length
    ? await ui.multiselect({
        message: "启用 MCP · 空格切换，回车保存",
        options: others.map(({ value, label, browser }) => ({
          value,
          label,
          hint:
            value === "context7"
              ? "技术文档查询"
              : browser
                ? "本地浏览器 · 首次启用下载 Chrome 和 agent-browser，含 Skill"
                : undefined,
        })),
        initialValues: others.filter((o) => o.enabled).map((o) => o.value),
        required: false,
      })
    : [];
  if (ui.isCancel(selected)) return cancel();
  selected.push(...search);
  await save(selected, tokens, section);
  ui.log.success(
    `已启用 ${selected.length} 项。${Object.keys(tokens).length ? "密钥已保存到 pia.env，请重启常驻服务和终端会话。" : "常驻服务用 pia reload 重载。"}`,
  );
}
async function hasModel(home: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(home, "auth.json"),
    modelsPath: join(home, "models.json"),
    allowModelNetwork: false,
  });
  try {
    return !runtime.getError() && runtime.getAvailableSnapshot().length > 0;
  } finally {
    await runtime.dispose();
  }
}
function activeChannels(home: string) {
  return channelStates(home)
    .filter((o) => o.bound && !o.paused)
    .map((o) => o.label);
}
function dashboard(home: string, scope: string | undefined, install: boolean) {
  const { settings } = readSettings(home);
  const model = [settings.defaultProvider, settings.defaultModel]
    .filter((v) => typeof v === "string")
    .join("/")
    .replace(/[\p{Cc}]/gu, "");
  const active = activeChannels(home);
  let search = "Exa",
    other = "未启用";
  if (existsSync(join(home, "mcp.json"))) {
    try {
      const { options } = mcpChoices(home);
      const summary = (kind: boolean) =>
        options
          .filter((o) => o.enabled && o.search === kind)
          .map((o) => o.label)
          .join("、") || "未启用";
      search = summary(true);
      other = summary(false);
    } catch {
      search = other = "配置异常";
    }
  }
  const options = [
    { value: "model", label: `模型管理 · ${model || "未指定默认模型"}` },
    { value: "channels", label: `聊天渠道 · ${active.join("、") || "无启用渠道"}` },
    { value: "search", label: `联网搜索 · ${search}` },
    { value: "mcp", label: `其他 MCP · ${other}` },
    { value: "messages", label: `消息防抖 · ${currentDebounce(home)} 秒` },
    { value: "proxy", label: `网络代理 · ${settings.httpProxy ? "已配置" : "未设置"}` },
    { value: "data", label: "数据管理", hint: "用量、备份与清理" },
    ...(!install && scope ? [{ value: "service", label: "后台服务", hint: "检查状态与启用" }] : []),
    { value: "doctor", label: "环境检查" },
    { value: "all", label: "继续初始化", hint: "保留已有配置" },
    { value: "quit", label: "退出" },
  ];
  return ui.select({
    message: "检测到已有配置 · pia 管理面板",
    options,
    initialValue: install ? "all" : "model",
    maxItems: 12,
  });
}
export async function setup(home: string, install: boolean, lock: Database | undefined) {
  if (!lock || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("请在私人交互终端运行 pia setup。");
    return 1;
  }
  ui.intro("pia · 设置 · Esc 返回，Ctrl+C 退出");
  ui.log.info(`Bun ${Bun.version} · 数据目录 ${home}`);
  // Clack returns the same cancellation symbol for Escape and Ctrl+C.
  let pressedEscape = false;
  const keypress = (_: unknown, key?: { name?: string }) => {
    pressedEscape = key?.name === "escape";
  };
  process.stdin.on("keypress", keypress);
  try {
    const files = paths(home);
    let menu =
      ["auth.json", "models.json", "mcp.json", "settings.json"].some((n) =>
        existsSync(join(home, n)),
      ) || channelNames.some((name) => existsSync(files.account(name)));
    while (true) {
      const result = await setupRun(home, install, menu, () => pressedEscape, lock);
      if (result !== undefined) return result;
      menu = true;
    }
  } finally {
    process.stdin.off("keypress", keypress);
  }
}
async function manage(home: string, action: string, lock: Database) {
  if (action === "channels") await channelMenu(home, lock);
  if (action === "model") {
    applyProxy(home);
    const result = await modelMenu(home);
    if (result.text) (result.ok ? ui.log.info : ui.log.error)(result.text);
  }
  if (action === "search" || action === "mcp") {
    applyProxy(home);
    await mcp(home, false, action);
  }
  if (action === "proxy") await proxy(home);
  if (action === "messages") {
    const value = answer(
      await ui.text({
        message: "连续消息等待秒数 · 0 关闭，默认 5",
        initialValue: String(currentDebounce(home)),
        validate: (v) => (!validDebounceInput(v ?? "") ? "请输入 0 到 60 秒" : undefined),
      }),
    );
    ui.log.success(debounceCommand(home, [value]));
  }
  if (action === "data") {
    ui.note(await storage(home), "数据占用");
    const choice = answer(
      await ui.select({
        message: "数据管理 · 备份与清理需要停服",
        options: [
          { value: "back", label: "返回" },
          { value: "backup", label: "创建备份（包含凭据）" },
          { value: "clean", label: "预览并选择清理内容" },
        ],
      }),
    );
    if (choice === "backup")
      ui.log.success(`备份完成：${await exclusively(lock, () => backup(home))}`);
    if (choice === "clean") await exclusively(lock, () => clean(home, false));
  }
}

async function configureService(scope: string, ready: boolean) {
  const ctl = scope === "user" ? ["systemctl", "--user"] : ["systemctl"];
  const active = Bun.spawnSync([...ctl, "is-active", "--quiet", "pia.service"]).success;
  ui.log.info(`后台服务：${active ? "运行中" : "未运行"}`);
  if (
    ready &&
    scope !== "dedicated" &&
    answer(
      await ui.confirm({
        message:
          scope === "user" ? "登录时自动启动并立即启用服务？" : "开机自动启动并立即启用服务？",
        initialValue: false,
      }),
    )
  ) {
    if (!Bun.spawnSync([...ctl, "enable", "--now", "pia.service"], { stderr: "inherit" }).success)
      throw new SetupError("启用失败，请检查 systemd 权限。");
    ui.log.success("已启用。已运行的服务不会自动重启。");
  }
}

async function initialize(home: string, escaped: () => boolean) {
  const steps = ["proxy", ...((await hasModel(home)) ? [] : ["model"]), "channels", "mcp"];
  for (let i = 0; i < steps.length; ) {
    const step = steps[i];
    try {
      if (step === "proxy") await proxy(home);
      if (step === "model") {
        applyProxy(home);
        if (
          answer(await ui.confirm({ message: "现在配置模型？", active: "配置", inactive: "跳过" }))
        ) {
          const result = await addModel(home, escaped);
          if (!result.ok) throw new SetupError(result.text);
          if (!result.text) {
            if (escaped()) continue;
            throw cancelled;
          }
        }
      }
      if (step === "channels") await channels(home, escaped);
      if (step === "mcp") {
        applyProxy(home);
        await mcp(home);
      }
      i++;
    } catch (error) {
      if (error !== cancelled || !escaped() || i === 0) throw error;
      i--;
      if (steps[i] === "channels" && channelStates(home).every((item) => item.bound)) i--;
    }
  }
}

async function setupRun(
  home: string,
  install: boolean,
  menu: boolean,
  escaped: () => boolean,
  lock: Database,
) {
  const scope = home === join(homedir(), ".pia") ? process.env.PIA_SERVICE_SCOPE : undefined;
  let atMenu = menu;
  try {
    prepareHome(home);
    const action = menu ? answer(await dashboard(home, scope, install)) : "all";
    if (action === "quit") {
      ui.outro("设置已结束。");
      return install ? 2 : 0;
    }
    atMenu = false;
    if (action !== "all" && action !== "doctor" && action !== "service") {
      await manage(home, action, lock);
      return;
    }
    if (action !== "service" && !(install && scope === "dedicated") && !(await offerRipgrep()))
      throw cancelled;
    if (action === "doctor") {
      ui.note((await doctor(home)).text, "环境检查");
      if (!install) return;
      ui.outro("检查结束。");
      return 2;
    }
    if (action === "all") await initialize(home, escaped);
    const names = activeChannels(home);
    const available = await hasModel(home);
    ui.log.info(
      `本地模型：${available ? "可用" : "未发现可用模型"} · 已配置渠道：${names.join("、") || "无"}`,
    );
    const ready = available && names.length > 0;
    if (action === "service" && scope) await configureService(scope, ready);
    if (menu && !install) return;
    if (!install && ready) {
      ui.log.info(
        scope
          ? `请${scope === "dedicated" ? "以管理员身份" : ""}启用服务：systemctl ${scope === "user" ? "--user " : ""}enable --now pia。新增渠道需在空闲时重启服务。`
          : "前台启动：bun run pia serve",
      );
    }
    ui.outro(ready ? "配置完成。" : "已保留当前进度，随时可再运行 pia setup。");
    return install && !ready ? 2 : 0;
  } catch (e) {
    if (e === cancelled) {
      if (!atMenu && escaped()) return;
      ui.cancel("已取消，已保存的步骤保留。");
      return install ? 2 : 0;
    }
    const message =
      e instanceof SetupError ||
      e instanceof McpInstallError ||
      (e instanceof Error && e.message.startsWith("请先停止"))
        ? e.message
        : "设置未完成，请检查服务状态、配置、权限和网络。";
    if (menu && !atMenu && !install) {
      ui.log.error(message);
      return;
    }
    ui.cancel(message);
    return 1;
  }
}

// Only the managed launcher performs removal. 20 = keep data, 21 = purge.
export async function confirmUninstall(data: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || data !== join(homedir(), ".pia")) return 1;
  ui.intro("pia · 卸载");
  const dedicated = process.env.PIA_SERVICE_SCOPE === "dedicated";
  const target = dedicated
    ? "专用账户 pia"
    : process.env.PIA_SERVICE_SCOPE === "user"
      ? "当前用户"
      : "root";
  ui.log.warn(
    `将停止并移除${target}的 pia 服务和命令入口。正在执行的任务会中断。\n${dedicated ? "同时移除安装的程序副本，保留 pia 系统账户。" : "将保留源码目录和 Bun。"}`,
  );
  const selected = await ui.multiselect({
    message: "可选清理 · 空格勾选，直接回车保留数据",
    options: [{ value: "purge", label: "删除用户数据", hint: data }],
    required: false,
  });
  if (!ui.isCancel(selected)) {
    if (selected.includes("purge")) {
      ui.log.error(
        `将永久删除整个 ${data}，包括聊天记录、凭据、渠道绑定、任务、记忆和工作区文件。`,
      );
      if (
        (await ui.text({
          message: "确认卸载并清空数据？输入 DELETE 继续，其他输入取消",
          defaultValue: "取消",
        })) === "DELETE"
      )
        return 21;
    } else if (
      (await ui.confirm({
        message: `确认卸载并保留 ${data}？`,
        initialValue: false,
        active: "卸载",
        inactive: "取消",
      })) === true
    )
      return 20;
  }
  ui.cancel("已取消，未卸载。");
  return 0;
}
