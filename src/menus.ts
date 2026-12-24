import { join } from "node:path";
import * as ui from "@clack/prompts";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { channels, queryChannels, requestModel } from "./admin";
import { catalog, type ModelResult, modelOptions } from "./models";

const cancel = { ok: true, text: "" };
const labels: Record<string, string> = {
  telegram: "Telegram",
  wechat: "微信",
  qq: "QQ",
  status: "运行状态",
  tasks: "后台任务",
  jobs: "终端命令",
  schedules: "定时安排",
  runs: "执行历史",
  outbox: "发件箱",
  "mcp-tools": "MCP 工具",
  login: "扫码登录",
};
function select(message: string, values: string[], initialValue?: string) {
  return ui.select({
    message,
    options: values.map((value) => ({ value, label: labels[value] ?? value })),
    initialValue,
  });
}

export async function channelMenu(queries: string[], name?: string) {
  const channel = name ?? (await select("选择渠道", ["telegram", "wechat", "qq"]));
  if (ui.isCancel(channel)) return;
  const action = await select(
    `${labels[channel]} · 选择操作`,
    channel === "telegram" ? queries : [...queries, "login"],
  );
  if (!ui.isCancel(action)) return [channel, action];
}

export async function modelMenu(
  home: string,
  action?: string,
  role?: string,
  channel?: string,
): Promise<ModelResult> {
  const targets = channels(home);
  if (!action) {
    const choice = await ui.select({
      message: "模型管理",
      options: [
        ...(targets.length
          ? [
              { value: "use", label: "切换主助理模型", hint: "保留现有对话" },
              { value: "worker", label: "设置 Worker 模型", hint: "只影响新任务" },
              { value: "thinking", label: "调整思考等级" },
              { value: "status", label: "查看各渠道设置" },
            ]
          : []),
        { value: "default", label: "设置新会话默认模型", hint: "已有对话不变" },
        { value: "add", label: "添加供应商或模型" },
        { value: "list", label: "列出可用模型" },
        { value: "refresh", label: "刷新供应商目录" },
      ],
    });
    if (ui.isCancel(choice)) return cancel;
    if (choice === "add") return (await import("./model-wizard")).addModel(home);
    if (choice === "status") return queryChannels(home, "/model status");
    if (choice === "list") return catalog(home, "list");
    if (choice === "worker") role = "worker";
    action = choice === "worker" ? "use" : choice;
  }
  if (action === "refresh") {
    const { providers } = await modelOptions(home);
    if (!providers.length)
      return { ok: false, text: "没有支持刷新的已配置供应商，请先运行 pia model add。" };
    const provider = await ui.autocomplete({
      message: "搜索并选择要刷新的供应商",
      options: providers.map((value) => ({ value, label: value })),
      maxItems: 9,
    });
    return ui.isCancel(provider) ? cancel : catalog(home, "refresh", provider);
  }
  const worker = role === "worker";
  let title = "选择新会话默认模型";
  let root: Parameters<typeof requestModel>[0] = home;
  let initialValue: string | undefined;
  if (action === "default") {
    const settings = SettingsManager.create(join(home, "workspace"), home, {
      projectTrusted: false,
    });
    initialValue = `${settings.getDefaultProvider()}/${settings.getDefaultModel()}`;
  } else {
    if (!channel) {
      const [first] = targets;
      if (!first)
        return {
          ok: false,
          text: "没有在线渠道。请先启动 pia 服务，或用 pia model default 设置新会话默认模型。",
        };
      const name =
        targets.length === 1
          ? first.name
          : await select(
              "选择要调整的渠道",
              targets.map((t) => t.name),
            );
      if (ui.isCancel(name)) return cancel;
      channel = name;
    }
    root = { home, name: channel };
    if (action === "thinking") {
      const result = await requestModel(root, "/thinking");
      if (!result.ok || !result.levels?.length) return result;
      const level = await select(
        `${labels[channel]} · 选择思考等级`,
        result.levels,
        result.current,
      );
      return ui.isCancel(level) ? cancel : requestModel(root, `/thinking ${level}`);
    }
    const status = await requestModel(root, "/model status");
    if (!status.ok) return status;
    ui.log.info(status.text);
    initialValue = worker ? status.worker : status.current;
    title = `${labels[channel]} · 选择${worker ? "新 Worker" : "主助理"}模型`;
    if (!worker) ui.log.warn("更换供应商后，已有对话上下文可能发送给新供应商。");
  }
  const { models } = await modelOptions(home, true);
  if (worker) models.unshift({ value: "auto", label: "跟随默认模型 · auto" });
  if (!models.length) return { ok: false, text: "没有可用模型，请先运行 pia model add。" };
  const id = await ui.autocomplete({
    message: `${title} · 输入关键词搜索`,
    options: models,
    maxItems: 9,
    initialValue: models.find((m) => m.value === initialValue)?.value,
  });
  if (ui.isCancel(id)) return cancel;
  if (action === "default") return catalog(home, "default", id);
  if (/\s/.test(id)) return { ok: false, text: "当前渠道不支持包含空白字符的模型 ID。" };
  return requestModel(root, `/model ${worker ? "worker " : ""}${id}`);
}
