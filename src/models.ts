import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  getAgentDir,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { channelNames } from "./channel";
import type { Inbox } from "./inbox";
import { readMcp } from "./mcp";

type Model = NonNullable<AgentSession["model"]>;
const key = (m: Model) => `${m.provider}/${m.id}`;
const missing =
  "未找到可用模型。请用 /model list 查看完整 ID，并在终端检查 /login 和 models.json。";
const help =
  "用法：/model [list 关键词 | status | 供应商/模型 | worker 供应商/模型 | wake 供应商/模型 | worker auto | wake auto]，/thinking [等级]";
const channelOption = `[--channel ${channelNames.join("|")}]`;
export const modelUsage = `  pia model                     # 交互管理；use、default、refresh 可省略目标搜索选择
  pia model add [已有供应商/模型 [参数JSON]]
  pia model list [关键词]
  pia model inspect <供应商/模型>                 # 自定义聊天模型的显式参数
  pia model set <供应商/模型> <字段> <JSON值>    # contextWindow、maxTokens、reasoning、input、thinkingLevelMap
  例：pia model set demo/org/large thinkingLevelMap '{"medium":"high"}'（按等级合并）
  pia model refresh <供应商>
  pia model default <供应商/模型>
  pia model status ${channelOption}
  pia model use <供应商/模型> [--role assistant|worker|wake] ${channelOption}
  pia model thinking [等级] ${channelOption}
  Worker 用 auto 恢复默认，Wake 用 auto 跟随 Worker。多渠道切换请指定 --channel。`;

function matchesModel(m: Model, search: string) {
  const term = search.toLowerCase();
  return key(m).toLowerCase().includes(term) || m.name.toLowerCase().includes(term);
}

function list(runtime: ModelRuntime, search = "", limit = Infinity) {
  const names = runtime
    .getAvailableSnapshot()
    .filter((m) => matchesModel(m, search))
    .map((m) => (m.name === m.id ? key(m) : `${key(m)} · ${m.name}`))
    .sort();
  if (!names.length) return "没有匹配的可用模型。请检查 /login、models.json 或搜索关键词。";
  return [
    `可用模型（${names.length}）`,
    ...names.slice(0, limit),
    ...(names.length > limit ? ["仅显示前 20 个，用 /model list 关键词 筛选。"] : []),
  ].join("\n");
}
function resolve(runtime: ModelRuntime, id: string) {
  return runtime.getAvailableSnapshot().find((m) => key(m) === id);
}
// An extension can finish registering before the availability snapshot catches up.
async function available(runtime: ModelRuntime, id: string) {
  return (
    resolve(runtime, id) ??
    (await runtime.getAvailable(id.split("/")[0], { signal: AbortSignal.timeout(5000) })).find(
      (candidate) => key(candidate) === id,
    )
  );
}

export async function modelOptions(home: string, interactive = false) {
  // Avoid creating Pi credential and catalog files just because someone pressed Tab.
  const authPath = join(home, "auth.json");
  const runtime = await ModelRuntime.create({
    authPath,
    credentials: existsSync(authPath) ? undefined : new InMemoryCredentialStore(),
    modelsStore:
      interactive || existsSync(join(home, "models-store.json"))
        ? undefined
        : new InMemoryModelsStore(),
    modelsPath: join(home, "models.json"),
    allowModelNetwork: interactive,
  });
  try {
    if (interactive) await updateCatalog(runtime);
    return {
      models: runtime
        .getAvailableSnapshot()
        .map((m) => ({ value: key(m), label: m.name === m.id ? key(m) : `${key(m)} · ${m.name}` }))
        .sort((a, b) => a.value.localeCompare(b.value)),
      providers: runtime
        .getProviders()
        .filter((p) => p.refreshModels && runtime.getProviderAuthStatus(p.id).configured)
        .map((p) => p.id)
        .sort(),
    };
  } finally {
    await runtime.dispose();
  }
}
export async function modelIds(home: string) {
  return (await modelOptions(home)).models.map((m) => m.value).sort();
}

// Only Pi's public catalog overlays. Personalized catalogs require an explicit refresh.
export async function updateCatalog(runtime: ModelRuntime, only?: string) {
  if (process.env.PI_OFFLINE !== undefined) return;
  const providers = runtime
    .getProviders()
    .filter(
      (p) =>
        (!only || p.id === only) &&
        p.refreshModelsAuth === "configured" &&
        p.refreshModels &&
        runtime.getProviderAuthStatus(p.id).configured,
    )
    .map((p) => p.id);
  if (!providers.length) return;
  try {
    const result = await runtime.refresh({
      providers,
      allowNetwork: true,
      signal: AbortSignal.timeout(1800),
    });
    if (!result.aborted && !result.errors.size) return;
  } catch {
    // A failed network check must not prevent selection from the local catalog.
  }
  await runtime.refresh({ providers, allowNetwork: false, signal: AbortSignal.timeout(3000) });
}

// New-session defaults belong to Pi, independent of a running channel or its transcript.
export async function catalog(home: string, action: "list" | "default" | "refresh", id?: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(home, "auth.json"),
    modelsPath: join(home, "models.json"),
  });
  try {
    if (runtime.getError())
      return { ok: false, text: "模型配置加载失败，请检查 models.json 和供应商认证。" };
    if (action === "list") {
      await updateCatalog(runtime);
      return { ok: true, text: list(runtime, id) };
    }
    if (action === "refresh") {
      if (process.env.PI_OFFLINE !== undefined) return fail("PI_OFFLINE 已设置，无法联网刷新。");
      if (!id || !runtime.getProvider(id)?.refreshModels)
        return fail("未知供应商或不支持在线刷新。");
      if (!runtime.getProviderAuthStatus(id).configured)
        return fail("请先用 pia model add 配置该供应商。");
      const result = await runtime.refresh({
        providers: [id],
        allowNetwork: true,
        force: true,
        signal: AbortSignal.timeout(15000),
      });
      if (result.aborted || result.errors.size || runtime.getError())
        return fail("模型目录刷新失败，请检查网络和供应商配置。");
      return ok(
        `${id} 目录已刷新 · ${runtime.getModels(id).length} 个模型。用 pia model list ${id}/ 查看已配置的模型。`,
      );
    }
    const model = id && resolve(runtime, id);
    if (!model) return { ok: false, text: "未找到可用模型，请先运行 pia model list。" };
    const settings = SettingsManager.create(join(home, "workspace"), home, {
      projectTrusted: false,
    });
    settings.setDefaultModelAndProvider(model.provider, model.id);
    await settings.flush();
    if (settings.drainErrors().length)
      return { ok: false, text: "无法保存默认模型，请检查 settings.json。" };
    return { ok: true, text: `新会话默认模型：${key(model)}。已有会话保持原模型。` };
  } finally {
    await runtime.dispose();
  }
}

export type ModelResult = {
  ok: boolean;
  text: string;
  levels?: string[];
  current?: string;
  worker?: string;
  wake?: string;
};
const ok = (text: string) => ({ ok: true, text });
const fail = (text: string) => ({ ok: false, text });

export function usage(s: AgentSession) {
  const { tokens, contextUsage, toolCalls, totalMessages } = s.getSessionStats();
  return { context: contextUsage ?? null, tokens, toolCalls, totalMessages };
}

// A provider can echo credentials, prompt text or arbitrary instructions. Only
// report locally defined diagnoses and a leading HTTP status, never its message.
export function modelFailure(reason = "") {
  const code = /^\s*([45]\d\d)\b/.exec(reason)?.[1];
  const prefix = code ? `HTTP ${code} · ` : "";
  let detail = "模型请求失败，请检查模型和接口配置。";
  if (code === "401") detail = "模型认证失败，请检查登录配置。";
  else if (code === "403") detail = "模型服务拒绝访问，请检查权限。";
  else if (code === "402") detail = "请检查模型服务的付费状态和配额。";
  else if (code === "429") detail = "模型服务限流或配额不足，请核对配额或稍后再试。";
  else if (code?.startsWith("5")) detail = "模型服务或网关发生错误，请稍后再试。";
  else if (!code && /ETIMEDOUT|ECONNRESET|fetch failed|timed out/i.test(reason))
    detail = "暂时无法连接模型服务。";
  else if (code === "404") detail = "找不到模型或接口，请核对模型 ID 和地址。";
  else if (code === "400" || code === "422")
    detail = /\breasoning[_.]effort\b/i.test(reason)
      ? "请求被拒，可能与思考等级（reasoning_effort）有关，请核对模型配置。"
      : "请求被拒，请核对输入和模型配置。";
  return `${prefix}${detail}部分操作可能已执行，继续前请先核对进度。`;
}

function setThinking(s: AgentSession, value: string) {
  const levels = s.getAvailableThinkingLevels();
  const level = levels.find((l) => l === value);
  if (!level) throw Error(`当前模型可选思考等级：${levels.join("、")}`);
  s.setThinkingLevel(level);
}

export class ModelControl {
  pending?: Promise<ModelResult>;
  reloadRequested = false;
  updateRequested = false;
  restartRequested = false;
  readonly requestedModels = new Map<"assistant" | "worker" | "wake", string>();

  requestSwitch(id: string, role: "assistant" | "worker" | "wake" = "assistant") {
    if (/\s/.test(id) || (!id.includes("/") && !(role !== "assistant" && id === "auto")))
      throw Error(missing);
    // Revalidate against the on-disk catalog when applying the switch. A separate
    // `pia model list` may have populated it during this turn.
    this.requestedModels.set(role, id);
  }
  usageText() {
    const { tokens, contextUsage: c, cost } = this.session.getSessionStats();
    const context =
      c && c.tokens !== null
        ? `${c.tokens} / ${c.contextWindow}（${((100 * c.tokens) / c.contextWindow).toFixed(1)}%）`
        : "暂不可估算";
    return `当前主会话 · 上下文 ${context}\n累计 ${tokens.total} Token · 输入 ${tokens.input} · 输出 ${tokens.output}\n缓存读取 ${tokens.cacheRead} · 写入 ${tokens.cacheWrite}\n${cost > 0 ? `按模型标价估算 $${cost.toFixed(4)}` : "无有效费用估算"}`;
  }
  constructor(
    private session: AgentSession,
    private inbox: Inbox,
  ) {}

  status(search?: string) {
    const s = this.session;
    const matches =
      search === undefined
        ? undefined
        : s.modelRuntime.getAvailableSnapshot().filter((m) => matchesModel(m, search));
    const settings = s.settingsManager;
    const provider = settings.getDefaultProvider(),
      model = settings.getDefaultModel();
    return {
      role: "assistant",
      channel: this.inbox.channel,
      source: join(import.meta.dir, ".."),
      model: s.model && key(s.model),
      thinking: s.thinkingLevel,
      levels: s.getAvailableThinkingLevels(),
      workerDefault:
        this.inbox.modelPreference("worker")?.model ??
        (provider && model ? `${provider}/${model}` : "auto"),
      wakeDefault: this.inbox.modelPreference("wake")?.model ?? "跟随 Worker",
      ...usage(s),
      modelCount: matches?.length,
      models: matches?.slice(0, 20).map((m) => ({
        model: key(m),
        name: m.name,
        input: m.input,
        contextWindow: m.contextWindow,
        levels: getSupportedThinkingLevels(m),
      })),
    };
  }

  thinking(value: string) {
    const s = this.session;
    setThinking(s, value);
    if (s.model) this.inbox.saveModel("assistant", key(s.model), s.thinkingLevel);
    return s.thinkingLevel;
  }

  // Pi only writes a transcript after the first conversation message.
  async restore() {
    const s = this.session;
    if (s.messages.length) return;
    const saved = this.inbox.modelPreference("assistant");
    if (!saved) return;
    const model = await available(s.modelRuntime, saved.model);
    if (!model) {
      console.warn(`pia: ${this.inbox.channel} 保存的模型不可用`);
      return;
    }
    if (!s.model || key(s.model) !== saved.model) await s.setModel(model);
    const level = s.getAvailableThinkingLevels().find((l) => l === saved.thinking);
    if (level) s.setThinkingLevel(level);
  }

  run(command: string) {
    if (this.pending || (!this.session.isIdle && command !== "/model status"))
      return Promise.resolve(fail("当前正在处理，请稍后重试。"));
    this.pending = this.apply(command)
      .catch(() =>
        fail(
          command === "/reload"
            ? "重载失败，请检查扩展和配置，必要时重启服务。"
            : "模型设置失败，请检查认证和配置，用 /model status 核对当前模型。",
        ),
      )
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
  private async apply(command: string) {
    const s = this.session;
    if (command === "/reload") {
      if (process.env.PIA_NO_MCP !== "1" && s.extensionRunner.getCommand("mcp")) {
        try {
          readMcp(getAgentDir());
        } catch {
          return fail("无法读取 mcp.json，请检查格式和权限。未重载。");
        }
      }
      await s.reload();
      return ok("已重载 Pi 会话，保留当前对话。MCP 连接状态可用 pia mcp status 查看。");
    }
    const [cmd, arg, value, ...extra] = command.trim().split(/\s+/);
    if (extra.length) return fail(help);
    if (cmd === "/thinking") {
      const levels = s.getAvailableThinkingLevels();
      if (arg) {
        if (value || !levels.some((l) => l === arg))
          return fail(`当前模型可选思考等级：${levels.join("、")}`);
        this.thinking(arg);
      }
      return {
        ...ok(`思考等级：${s.thinkingLevel} · 可选：${levels.join("、")}`),
        levels,
        current: s.thinkingLevel,
      };
    }
    if (cmd !== "/model" || (value && arg !== "worker" && arg !== "wake" && arg !== "list"))
      return fail(help);
    if (arg === "wake" && value === "auto") {
      this.inbox.saveModel("wake", null);
      return ok("新 Wake 已恢复跟随 Worker 模型。");
    }
    if (arg === "worker" && value === "auto") {
      this.inbox.saveModel("worker", null);
      return ok("新 Worker 已恢复使用 Pi 默认模型。正在运行和续做的任务不变。");
    }
    if (arg !== "status") {
      const result = await s.modelRuntime.refresh({
        allowNetwork: false,
        signal: AbortSignal.timeout(5000),
      });
      if (result.aborted || s.modelRuntime.getError())
        return fail("模型列表刷新失败，请检查 models.json 和供应商认证。");
    }
    if (!arg || arg === "status" || arg === "list") {
      if (arg !== "status") await updateCatalog(s.modelRuntime);
      const settings = s.settingsManager;
      await settings.reload();
      const def =
        settings.getDefaultProvider() && settings.getDefaultModel()
          ? `${settings.getDefaultProvider()}/${settings.getDefaultModel()}`
          : "Pi 自动选择";
      const status = `${this.inbox.channel} 主助理：${s.model ? key(s.model) : "未选择"} · 思考 ${s.thinkingLevel}\n新 Worker：${this.inbox.modelPreference("worker")?.model ?? "跟随默认"}\nWake：${this.inbox.modelPreference("wake")?.model ?? "跟随 Worker"}\n新会话默认：${def}`;
      if (arg === "status")
        return {
          ...ok(status),
          current: s.model && key(s.model),
          worker: this.inbox.modelPreference("worker")?.model ?? "auto",
          wake: this.inbox.modelPreference("wake")?.model ?? "auto",
        };
      return ok(`${status}\n${list(s.modelRuntime, value, 20)}\n${help}`);
    }
    const id = arg === "worker" || arg === "wake" ? value : arg;
    if (!id) return fail(help);
    const model = resolve(s.modelRuntime, id);
    if (!model) return fail(missing);
    if (arg === "wake") {
      this.inbox.saveModel("wake", key(model));
      return ok(`${this.inbox.channel} 新 Wake：${key(model)}。`);
    }
    if (arg === "worker") {
      this.inbox.saveModel("worker", key(model));
      return ok(`${this.inbox.channel} 新 Worker：${key(model)}。正在运行和续做的任务不变。`);
    }
    await s.setModel(model, { persist: false });
    this.inbox.saveModel("assistant", key(model), s.thinkingLevel);
    return ok(
      `${this.inbox.channel} 主助理：${key(model)} · 思考 ${s.thinkingLevel}。已保留当前对话。`,
    );
  }
}

export async function selectWorker(
  session: AgentSession,
  id?: string | null,
  thinking?: string | null,
) {
  if (id) {
    const model = await available(session.modelRuntime, id);
    if (!model) throw Error("Worker model unavailable");
    if (!session.model || key(session.model) !== id)
      await session.setModel(model, { persist: false });
  }
  if (thinking) setThinking(session, thinking);
  return { model: session.model && key(session.model), thinking: session.thinkingLevel };
}
