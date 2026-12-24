import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import * as ui from "@clack/prompts";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser";
import { doctor } from "./admin";
import { channelMenu, channelStates } from "./channel-management";
import { clean } from "./clean";
import { offerRipgrep } from "./dependencies";
import { privateEnv } from "./env";
import { backup, exclusively } from "./layout";
import { initMcp, McpInstallError, mcpChoices, searchKey } from "./mcp";
import { modelMenu } from "./menus";
import { addModel } from "./model-wizard";
import { channelNames, paths } from "./paths";
import { loginQQ } from "./qq";
import { applyProxy, storage } from "./resources";
import { prepareHome } from "./session";
import { currentDebounce, debounceCommand, readSettings } from "./settings";
import { Telegram, telegramConfig, telegramFile, waitForPair } from "./telegram";
import { loginWechat } from "./wechat";

const cancelled = Symbol();
function answer<T>(value: T): Exclude<T, symbol>;
function answer(value: unknown) {
  if (typeof value === "symbol") throw cancelled;
  return value;
}
class SetupError extends Error {}
async function proxy(home: string) {
  const file = join(home, "settings.json");
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "{}";
  const errors: ParseError[] = [];
  const settings = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length || !settings || typeof settings !== "object" || Array.isArray(settings))
    throw new SetupError("请检查 settings.json 格式。");
  const value = answer(
    await ui.text({
      message: `网络代理（可选）· 回车${settings.httpProxy ? "保留，输入 off 清除" : "跳过"}`,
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
  const text = applyEdits(
    raw,
    modify(raw, ["httpProxy"], value === "off" ? undefined : value, {
      formattingOptions: { tabSize: 2, insertSpaces: true },
    }),
  );
  if ((existsSync(file) ? readFileSync(file, "utf8") : "{}") !== raw)
    throw new SetupError("配置已变化，请重试。");
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
  ui.log.success("代理设置已保存，运行中的服务需重启生效。");
}
export async function pair(home: string) {
  const file = paths(home).account("telegram");
  const previous = telegramFile(home);
  const original = previous ? telegramConfig(previous) : undefined;
  if (original) ui.log.info("只允许更新同一 Bot 的 Token，将保留原用户和对话。请先停服。");
  else ui.log.warn("请使用新建的专用 Bot。配对会轮询并确认该 Bot 的更新，请先停用其他轮询程序。");
  const token = answer(
    await ui.password({
      message: "BotFather 提供的 Bot Token",
      validate: (v) => (/^[1-9]\d*:[\w-]+$/.test(v ?? "") ? undefined : "请检查令牌格式"),
    }),
  );
  const api = new Telegram(token);
  const signal = AbortSignal.timeout(180000);
  const bot = await api.me(signal);
  if (original) {
    if (String(bot.id) !== original.token.split(":")[0])
      throw new SetupError("Bot 与原绑定不同，请先解除绑定。");
    if (
      !answer(
        await ui.confirm({ message: "确认更新同一 Telegram Bot 的 Token？", initialValue: false }),
      )
    )
      return;
    const raw = readFileSync(file, "utf8");
    const updated = raw.replace(
      /^(\s*(?:export\s+)?PIA_TELEGRAM_TOKEN\s*=\s*)["']?[\w:-]+["']?/m,
      (_, prefix) => prefix + token,
    );
    const tmp = join(home, `.pair-${crypto.randomUUID()}`);
    if (
      telegramFile(home)?.PIA_TELEGRAM_TOKEN !== original.token ||
      parseEnv(updated).PIA_TELEGRAM_TOKEN !== token ||
      parseEnv(updated).PIA_TELEGRAM_OWNER !== String(original.owner)
    )
      throw new SetupError("请检查 telegram.env 格式。");
    writeFileSync(tmp, updated, { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    ui.log.success("Token 已更新，重启服务后生效。");
    return;
  }
  if (existsSync(paths(home).database("telegram", bot.id)))
    throw new SetupError("发现已有 Bot 的聊天数据库，未改绑。请恢复原有 telegram.env。");
  const code = randomBytes(12).toString("hex");
  const name = bot.username && /^\w+$/.test(bot.username) ? `@${bot.username}` : `Bot ${bot.id}`;
  ui.note(`/start ${code}`, `3 分钟内私聊 ${name} 发送以下内容，勿转发`);
  const { owner, offset } = await waitForPair(api, code, signal);
  if (
    !answer(
      await ui.confirm({
        message: `确认 Telegram 账号 ${owner} 是本人，并授权其使用本机工具？`,
        initialValue: false,
      }),
    )
  )
    return;
  const tmp = join(home, `.pair-${randomBytes(12).toString("hex")}`);
  writeFileSync(
    tmp,
    `PIA_TELEGRAM_TOKEN=${token}\nPIA_TELEGRAM_OWNER=${owner}\nPIA_TELEGRAM_OFFSET=${offset}\n`,
    { mode: 0o600, flag: "wx" },
  );
  try {
    linkSync(tmp, file);
  } finally {
    unlinkSync(tmp);
  }
  ui.log.success("Telegram 已绑定，重启服务后生效。");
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
    for (const name of selected)
      await (name === "telegram" ? pair : name === "wechat" ? loginWechat : loginQQ)(home);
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
  if (ui.isCancel(selected)) {
    if (standalone) return;
    throw cancelled;
  }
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
async function model(home: string, escaped: () => boolean) {
  const result = await addModel(home, escaped);
  if (result.ok && !result.text) throw cancelled;
  if (!result.ok) throw new SetupError(result.text);
}
async function dashboard(home: string, scope: string | undefined, install: boolean) {
  const { settings } = readSettings(home);
  const model = [settings.defaultProvider, settings.defaultModel]
    .filter((v) => typeof v === "string")
    .join("/")
    .replace(/[\p{Cc}]/gu, "");
  const active = channelStates(home)
    .filter((o) => o.bound && !o.paused)
    .map((o) => o.label);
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
export async function setup(home: string, install: boolean, lock: Database) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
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
    let menu =
      ["auth.json", "models.json", "mcp.json", "settings.json"].some((n) =>
        existsSync(join(home, n)),
      ) || channelNames.some((name) => existsSync(paths(home).account(name)));
    while (true) {
      const result = await setupRun(home, install, menu, () => pressedEscape, lock);
      if (result !== undefined) return result;
      menu = true;
    }
  } finally {
    process.stdin.off("keypress", keypress);
  }
}
async function setupRun(
  home: string,
  install: boolean,
  menu: boolean,
  escaped: () => boolean,
  lock: Database,
) {
  let step = "配置";
  let atMenu = menu;
  try {
    prepareHome(home);

    let action = "all";
    const scope = home === join(homedir(), ".pia") ? process.env.PIA_SERVICE_SCOPE : undefined;
    if (menu) {
      action = answer(await dashboard(home, scope, install));
    }
    if (action === "quit") {
      ui.outro("设置已结束。");
      return install ? 2 : 0;
    }
    atMenu = false;
    if (menu && action !== "all" && action !== "doctor" && action !== "service") {
      step = action;
      applyProxy(home);
      if (action === "channels") await channelMenu(home, lock);
      if (action === "model") {
        const result = await modelMenu(home);
        if (result.text) (result.ok ? ui.log.info : ui.log.error)(result.text);
      }
      if (action === "search" || action === "mcp") await mcp(home, false, action);
      if (action === "proxy") await proxy(home);
      if (action === "messages") {
        const value = answer(
          await ui.text({
            message: "连续消息等待秒数 · 0 关闭，默认 5",
            initialValue: String(currentDebounce(home)),
            validate: (v) =>
              !/^\d+(?:\.\d{1,3})?$/.test(v ?? "") || Number(v) > 60
                ? "请输入 0 到 60 秒"
                : undefined,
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
      return;
    }
    if (
      (action === "all" || action === "doctor") &&
      !(install && scope === "dedicated") &&
      !(await offerRipgrep())
    )
      throw cancelled;
    if (action === "doctor") {
      ui.note((await doctor(home)).text, "环境检查");
      if (menu && !install) return;
      ui.outro("检查结束。");
      return install ? 2 : 0;
    }
    const steps =
      action === "all"
        ? ["proxy", ...((await hasModel(home)) ? [] : ["model"]), "channels", "mcp"]
        : [action];
    for (let i = 0; i < steps.length; ) {
      try {
        if (steps[i] === "model" || steps[i] === "channels") applyProxy(home);
        switch (steps[i]) {
          case "proxy":
            step = "网络代理";
            await proxy(home);
            break;
          case "model":
            step = "模型";
            if (
              action === "model" ||
              answer(
                await ui.confirm({ message: "现在配置模型？", active: "配置", inactive: "跳过" }),
              )
            ) {
              try {
                await model(home, escaped);
              } catch (e) {
                if (action === "all" && e === cancelled && escaped()) continue;
                throw e;
              }
            }
            break;
          case "channels":
            step = "聊天渠道";
            await channels(home, escaped);
            break;
          case "mcp":
            step = "MCP";
            await mcp(home);
            break;
        }
        i++;
      } catch (e) {
        if (e !== cancelled || !escaped() || i === 0) throw e;
        i--;
        if (steps[i] === "channels" && channelStates(home).every((item) => item.bound)) {
          if (i === 0) throw e;
          i--;
        }
      }
    }
    step = "配置检查";
    const names = channelStates(home)
      .filter((o) => o.bound && !o.paused)
      .map((o) => o.label);
    const available = await hasModel(home);
    ui.log.info(
      `本地模型：${available ? "可用" : "未发现可用模型"} · 已配置渠道：${names.join("、") || "无"}`,
    );
    const ready = available && names.length > 0;
    if (!install && action === "service" && scope) {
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
        if (
          !Bun.spawnSync([...ctl, "enable", "--now", "pia.service"], { stderr: "inherit" }).success
        )
          throw new SetupError("启用失败，请检查 systemd 权限。");
        ui.log.success("已启用。已运行的服务不会自动重启。");
      }
    }
    if (menu && !install) return;
    if (!install && ready && (action !== "service" || scope === "dedicated")) {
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
      if (!atMenu && escaped()) return undefined;
      ui.cancel("已取消，已保存的步骤保留。");
      return install ? 2 : 0;
    }
    if (menu && !atMenu && !install) {
      ui.log.error(
        e instanceof SetupError ||
          e instanceof McpInstallError ||
          (e instanceof Error && e.message.startsWith("请先停止"))
          ? e.message
          : "操作未完成，请检查服务状态、配置、权限和网络。",
      );
      return;
    }
    ui.cancel(
      e instanceof SetupError || e instanceof McpInstallError
        ? e.message
        : `${step}设置未完成，请检查文件权限、配置和网络后重试。`,
    );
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
