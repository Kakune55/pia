import { join } from "node:path";
import * as ui from "@clack/prompts";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { channels, queryChannels, requestModel } from "./admin";
import { channelLabels, isChannelName } from "./channel";
import { catalog, type ModelResult, modelOptions } from "./models";

export const cancelled = Symbol();
export function answer<T>(value: T): Exclude<T, symbol>;
export function answer(value: unknown) {
  if (typeof value === "symbol") throw cancelled;
  return value;
}
export class SetupError extends Error {}

const cancel = { ok: true, text: "" };
function label(key: string) {
  return isChannelName(key) ? channelLabels[key] : key;
}
function select(message: string, values: string[], initialValue?: string) {
  return ui.select({
    message,
    options: values.map((value) => ({ value, label: label(value) })),
    initialValue,
  });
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
              { value: "wake", label: "设置 Wake 模型", hint: "默认跟随 Worker" },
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
    if (choice === "worker" || choice === "wake") role = choice;
    action = choice === "worker" || choice === "wake" ? "use" : choice;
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
  const background = role === "worker" || role === "wake";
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
      const level = await select(`${label(channel)} · 选择思考等级`, result.levels, result.current);
      return ui.isCancel(level) ? cancel : requestModel(root, `/thinking ${level}`);
    }
    const status = await requestModel(root, "/model status");
    if (!status.ok) return status;
    ui.log.info(status.text);
    initialValue =
      role === "wake" ? status.wake : role === "worker" ? status.worker : status.current;
    title = `${label(channel)} · 选择${role === "wake" ? "Wake" : background ? "新 Worker" : "主助理"}模型`;
    if (!background) ui.log.warn("更换供应商后，已有对话上下文可能发送给新供应商。");
  }
  const { models } = await modelOptions(home, true);
  if (background)
    models.unshift({
      value: "auto",
      label: role === "wake" ? "跟随 Worker · auto" : "跟随默认模型 · auto",
    });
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
  return requestModel(root, `/model ${background ? `${role} ` : ""}${id}`);
}
