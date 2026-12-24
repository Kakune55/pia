import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import * as ui from "@clack/prompts";
import { inspect, queries } from "./admin";
import { backup, exclusively } from "./layout";
import { type ChannelName, channelNames, paths, privateDir } from "./paths";
import { loginQQ } from "./qq";
import { applyProxy } from "./resources";
import { disabledChannels, setChannelEnabled } from "./settings";
import { telegramFromEnv } from "./startup";
import { loginWechat } from "./wechat";

export const channelLabels = { telegram: "Telegram", wechat: "微信", qq: "QQ" };
export const channelQueries = queries.filter((q) => q !== "events" && q !== "event-history");
export const channelUsage = `  pia channel [渠道]                 # 交互管理
  pia channel list                   # 查看绑定和启用状态
  pia channel <telegram|wechat|qq> login|enable|disable|unbind
  pia channel <渠道> ${channelQueries.join("|")}
  pia channel telegram events|event-history`;
export function channelStates(home: string) {
  const disabled = disabledChannels(home);
  return channelNames.map((name) => {
    const external = name === "telegram" && telegramFromEnv;
    const bound = external || existsSync(paths(home).account(name));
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
  applyProxy(home);
  if (name === "telegram") await (await import("./setup")).pair(home);
  else await (name === "wechat" ? loginWechat : loginQQ)(home);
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
