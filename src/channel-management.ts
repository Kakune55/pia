import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { parseEnv } from "node:util";
import * as ui from "@clack/prompts";
import { inspect, queries } from "./admin";
import { type ChannelName, channelLabels, channelNames } from "./channel";
import { privateFile } from "./env";
import { backup, exclusively } from "./layout";
import { answer, SetupError } from "./menus";
import { paths, privateDir } from "./paths";
import { loginQQ } from "./qq";
import { applyProxy, disabledChannels, setChannelEnabled } from "./settings";
import { telegramFromEnv } from "./startup";
import { Telegram, telegramConfig, waitForPair } from "./telegram";
import { loginWechat } from "./wechat";

export const channelQueries = queries.filter((q) => q !== "events" && q !== "event-history");
export const channelUsage = `  pia channel [渠道]                 # 交互管理
  pia channel list                   # 查看绑定和启用状态
  pia channel <${channelNames.join("|")}> login|enable|disable|unbind
  pia channel <渠道> ${channelQueries.join("|")}
  pia channel telegram events|event-history`;
export function channelStates(home: string) {
  const disabled = disabledChannels(home);
  const files = paths(home);
  return channelNames.map((name) => {
    const external = name === "telegram" && telegramFromEnv;
    const bound = external || existsSync(files.account(name));
    const paused = disabled.includes(name);
    const state = paused ? "已暂停" : bound ? "已启用" : "未绑定";
    return {
      name,
      label: channelLabels[name],
      external,
      bound,
      paused,
      state: external ? `${state} · 环境变量` : state,
    };
  });
}

async function loginTelegram(home: string) {
  const { raw, save } = privateFile(paths(home).account("telegram"));
  const original = raw === undefined ? undefined : telegramConfig(parseEnv(raw));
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
  if (original && raw !== undefined) {
    if (String(bot.id) !== original.token.split(":")[0])
      throw new SetupError("Bot 与原绑定不同，请先解除绑定。");
    if (
      !answer(
        await ui.confirm({ message: "确认更新同一 Telegram Bot 的 Token？", initialValue: false }),
      )
    )
      return;
    const updated = raw.replace(
      /^(\s*(?:export\s+)?PIA_TELEGRAM_TOKEN\s*=\s*)["']?[\w:-]+["']?/m,
      (_, prefix) => prefix + token,
    );
    const parsed = parseEnv(updated);
    if (parsed.PIA_TELEGRAM_TOKEN !== token || parsed.PIA_TELEGRAM_OWNER !== String(original.owner))
      throw new SetupError("请检查 telegram.env 格式。");
    save(updated);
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
  save(`PIA_TELEGRAM_TOKEN=${token}\nPIA_TELEGRAM_OWNER=${owner}\nPIA_TELEGRAM_OFFSET=${offset}\n`);
  ui.log.success("Telegram 已绑定，重启服务后生效。");
}
export async function loginChannel(home: string, name: ChannelName) {
  applyProxy(home);
  const login = { telegram: loginTelegram, wechat: loginWechat, qq: loginQQ };
  await login[name](home);
}

function archive(home: string, name: ChannelName) {
  const p = paths(home);
  const account = p.account(name);
  if (!lstatSync(account).isFile()) throw Error("请检查渠道凭据文件。");
  const sessions = join(home, "sessions");
  if (!lstatSync(sessions).isDirectory()) throw Error("请检查会话目录。");
  const dirs = readdirSync(sessions).filter((dir) =>
    name === "telegram" ? /^telegram-\d+-\d+$/.test(dir) : dir === name,
  );
  const root = join(home, "channels", "archive");
  privateDir(root);
  const dest = join(root, `${name}-${crypto.randomUUID()}`);
  const snapshot = backup(home);
  const moved: string[] = [];
  try {
    for (const dir of dirs) {
      const target = join(p.channel(name), `session-${dir}`);
      if (existsSync(target)) throw Error("归档路径冲突。");
      renameSync(join(sessions, dir), target);
      moved.push(dir);
    }
    renameSync(p.channel(name), dest);
  } catch (error) {
    for (const dir of moved.reverse())
      renameSync(join(p.channel(name), `session-${dir}`), join(sessions, dir));
    throw error;
  }
  unlinkSync(join(dest, basename(account)));
  privateDir(p.channel(name));
  privateDir(join(p.channel(name), "outbox"));
  if (disabledChannels(home).includes(name)) setChannelEnabled(home, name, true);
  return `已解除本地绑定，历史已归档：${dest}\n备份含原凭据，请保密：${snapshot}`;
}

export async function manageChannel(
  home: string,
  lock: Database,
  name: ChannelName,
  action: string,
) {
  const item = channelStates(home).find((o) => o.name === name);
  if (!item) throw Error("未知渠道。");
  if (action === "enable" || action === "disable") {
    if (!item.bound && !item.paused) throw Error("请先绑定渠道。");
    setChannelEnabled(home, name, action === "enable");
    return `${item.label} 已设为${action === "enable" ? "启用" : "暂停"}，重启服务生效。`;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("请在私人交互终端操作。");
  if (item.external) throw Error("Telegram 使用环境变量，请先移除外部凭据配置。");
  if (action === "unbind") {
    if (!item.bound) throw Error("该渠道未绑定。");
    ui.log.warn(
      "请先停服。将先备份，再移除本地凭据并归档此渠道的会话、任务和待发消息。共享记忆、工作区及 Worker 文件仍保留，换使用者请换 PIA_HOME。",
    );
    if (
      (await ui.confirm({ message: `确认解除 ${item.label} 绑定？`, initialValue: false })) !== true
    )
      return "";
    return exclusively(lock, () => archive(home, name));
  }
  if (action !== "login") throw Error("未知操作。");
  await loginChannel(home, name);
  return "";
}

const labels: Record<string, string> = {
  status: "运行状态",
  tasks: "后台任务",
  jobs: "终端命令",
  schedules: "定时安排",
  runs: "执行历史",
  outbox: "发件箱",
  "mcp-tools": "MCP 工具",
  events: "外部事件",
  "event-history": "事件历史",
};
export async function channelMenu(home: string, lock: Database, initial?: ChannelName) {
  let name = initial;
  while (true) {
    const states = channelStates(home);
    if (!name) {
      const choice = await ui.select({
        message: "选择渠道",
        options: states.map((o) => ({ value: o.name, label: `${o.label} · ${o.state}` })),
      });
      if (ui.isCancel(choice)) return;
      name = choice;
    }
    const item = states.find((o) => o.name === name);
    if (!item) return;
    const options = [
      ...(!item.external
        ? [{ value: "login", label: item.bound ? "重新登录（同一账号）" : "绑定账号" }]
        : []),
      ...(item.bound || item.paused
        ? [
            {
              value: item.paused ? "enable" : "disable",
              label: item.paused ? "恢复渠道" : "暂停渠道",
            },
          ]
        : []),
      ...(item.bound && !item.external ? [{ value: "unbind", label: "解除绑定并归档" }] : []),
      ...(name === "telegram" ? queries : channelQueries).map((value) => ({
        value,
        label: labels[value] ?? value,
      })),
    ];
    const action = await ui.select({
      message: `${item.label} · 选择操作 · ${item.state}`,
      options,
    });
    if (ui.isCancel(action)) {
      if (initial) return;
      name = undefined;
      continue;
    }
    if (queries.includes(action)) {
      try {
        ui.note(await inspect({ home, name }, action), item.label);
      } catch {
        ui.log.warn("渠道未连接，请检查服务状态。");
      }
    } else {
      try {
        const result = await manageChannel(home, lock, name, action);
        if (result) ui.log.success(result);
      } catch (error) {
        if (typeof error === "symbol") continue;
        ui.log.error(
          error instanceof Error && error.message.startsWith("请先停止")
            ? error.message
            : action === "login"
              ? "登录未完成，请核对原账号、网络和配置。"
              : "操作未完成，请检查服务状态、磁盘及目录权限。",
        );
      }
    }
  }
}
