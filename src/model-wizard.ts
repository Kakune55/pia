import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as ui from "@clack/prompts";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  MODEL_INPUT_MODALITIES,
  MODEL_THINKING_LEVELS,
} from "@earendil-works/pi-ai/providers/model-schema";
import {
  CredentialSynchronizationError,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { parse } from "jsonc-parser";
import { catalog, type ModelResult, updateCatalog } from "./models";
import { edit } from "./settings";

type Interaction = Parameters<ModelRuntime["login"]>[2];
type Custom = {
  baseUrl: string;
  api: "openai-completions" | "openai-responses";
  models?: ({ id: string; type?: string } & Record<string, unknown>)[];
};
type Entry = { id: string; contextWindow?: number; input?: string[]; reasoning?: boolean };
class WizardError extends Error {}
const cancelled = Symbol("cancelled");
function answer<T>(value: T): Exclude<T, symbol>;
function answer(value: unknown) {
  if (typeof value === "symbol") throw cancelled;
  return value;
}
const confirm = async (message: string, initialValue = false) =>
  answer(await ui.confirm({ message, initialValue }));
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[\w][\w./:@+-]{0,255}$/.test(id);
const validName = (id: string) =>
  /^[a-z][a-z0-9_-]{0,62}$/.test(id) && !Object.hasOwn(Object.prototype, id);
function secretError(value?: string) {
  if (!value?.trim()) return "输入不能为空";
  if (value.trim().startsWith("!") || value.includes("$") || /[\r\n]/.test(value))
    return "请直接输入密钥，不支持命令或变量";
}
function interaction(signal: AbortSignal): Interaction {
  return {
    signal,
    async prompt(p) {
      const options = {
        message: clean(p.message),
        signal: p.signal ? AbortSignal.any([signal, p.signal]) : signal,
      };
      if (p.type === "select")
        return answer(
          await ui.select({
            ...options,
            initialValue: p.default,
            options: p.options.map((o) => ({
              value: o.id,
              label: clean(o.label),
              hint: o.description && clean(o.description),
            })),
          }),
        );
      if (p.type === "text")
        return answer(await ui.text({ ...options, placeholder: p.placeholder })).trim();
      return answer(
        await ui.password({ ...options, validate: p.type === "secret" ? secretError : undefined }),
      ).trim();
    },
    notify(event) {
      switch (event.type) {
        case "auth_url":
          ui.log.info(
            [event.instructions, event.url]
              .filter(Boolean)
              .map((t) => clean(t ?? ""))
              .join("\n"),
          );
          break;
        case "device_code":
          ui.log.info(
            `在浏览器打开 ${clean(event.verificationUri)}\n输入设备码 ${clean(event.userCode)}，完成授权后回到这里。`,
          );
          break;
        case "info":
          ui.log.info(
            [clean(event.message), ...(event.links ?? []).map((l) => clean(l.url))].join("\n"),
          );
          break;
        case "progress":
          ui.log.step(clean(event.message));
          break;
      }
    },
  };
}

export function endpoint(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw new WizardError("请使用 HTTPS 或本机 HTTP 地址，不含凭据、查询参数或片段。");
  return url.href.replace(/\/+$/, "");
}
export async function discover(base: string, key: string | undefined, signal: AbortSignal) {
  const response = await fetch(`${endpoint(base)}/models`, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new WizardError(`模型列表请求失败（HTTP ${response.status}）。`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new WizardError("模型列表超过 4 MiB。");
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString()).data;
  if (!Array.isArray(data)) return [];
  return [...new Set(data.map((item) => item?.id).filter(validId))].sort();
}

export function configText(home: string) {
  const file = join(home, "models.json");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return '{"providers":{}}';
  if (!info.isFile() || info.uid !== process.getuid?.())
    throw new WizardError("请检查 models.json 的所有者和文件类型。");
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}
function providers(text: string): Record<string, Custom> {
  const errors: Parameters<typeof parse>[1] = [];
  const data = parse(text, errors);
  if (
    errors.length ||
    !data?.providers ||
    typeof data.providers !== "object" ||
    Array.isArray(data.providers)
  )
    throw new WizardError("请先修复 models.json。");
  return data.providers;
}

const fields = ["contextWindow", "maxTokens", "reasoning", "input", "thinkingLevelMap"];
function chatModels(config: Record<string, Custom>) {
  return Object.entries(config).flatMap(([name, provider]) =>
    (provider.models ?? []).flatMap((model, index) =>
      (model.type === undefined || model.type === "chat") &&
      typeof model.id === "string" &&
      model.id &&
      !name.includes("/")
        ? [{ name, model, index, fullId: `${name}/${model.id}` }]
        : [],
    ),
  );
}

export function customModelIds(home: string) {
  return chatModels(providers(configText(home)))
    .map((m) => m.fullId)
    .sort();
}

function validField(field: string, value: unknown) {
  switch (field) {
    case "contextWindow":
    case "maxTokens":
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    case "reasoning":
      return typeof value === "boolean";
    case "input":
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        new Set(value).size === value.length &&
        value.every((item) => MODEL_INPUT_MODALITIES.includes(item))
      );
    case "thinkingLevelMap":
      return (
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.entries(value).every(
          ([level, target]) =>
            MODEL_THINKING_LEVELS.some((l) => l === level) &&
            (target === null || (typeof target === "string" && /^[\w.-]{1,64}$/.test(target))),
        )
      );
    default:
      return false;
  }
}

export async function modelFields(
  home: string,
  fullId: string,
  update?: [string, string],
): Promise<ModelResult> {
  try {
    const original = configText(home);
    const config = providers(original);
    const matches = chatModels(config).filter((m) => m.fullId === fullId);
    if (matches.length !== 1 || !matches[0])
      throw new WizardError("请指定 models.json 中唯一的自定义聊天模型：供应商/模型。");
    const { name, model, index } = matches[0];
    if (!update) {
      const visible: Record<string, unknown> = { model: fullId };
      for (const f of fields) {
        if (!Object.hasOwn(model, f)) continue;
        if (!validField(f, model[f]))
          throw new WizardError("模型参数格式不受支持，请在私人终端核对。");
        visible[f] = model[f];
      }
      return { ok: true, text: JSON.stringify(visible, null, 2) };
    }
    const [field, raw] = update;
    if (!fields.includes(field)) throw new WizardError(`可修改字段：${fields.join("、")}。`);
    const value: unknown = JSON.parse(raw);
    if (!validField(field, value)) throw new WizardError("字段值无效，请检查 JSON 类型和取值。");
    const path = ["providers", name, "models", index, field];
    let text = original;
    if (field === "thinkingLevelMap" && value && typeof value === "object") {
      if (!Object.keys(value).length) throw new WizardError("请指定要修改的思考等级。");
      for (const [level, target] of Object.entries(value))
        text = edit(text, [...path, level], target);
      model[field] = Object.assign({}, model[field], value);
    } else {
      text = edit(text, path, value);
      model[field] = value;
    }
    if (!isDeepStrictEqual(providers(text), config))
      throw new WizardError("无法核实修改范围，未保存。");
    await saveModels(home, original, text, name, [model.id]);
    return { ok: true, text: "已保存模型配置，所有渠道共享。未切换模型或重载会话。" };
  } catch (error) {
    return {
      ok: false,
      text: error instanceof WizardError ? error.message : "请检查模型配置和 JSON 参数，未保存。",
    };
  }
}

export async function appendModel(home: string, fullId: string, raw = "{}"): Promise<ModelResult> {
  const slash = fullId.indexOf("/");
  const name = fullId.slice(0, slash),
    id = fullId.slice(slash + 1);
  if (slash < 1 || !validName(name) || !validId(id))
    return { ok: false, text: "请指定已有供应商/模型。" };
  try {
    const original = configText(home);
    const provider = providers(original)[name];
    if (!provider?.baseUrl || !provider.api)
      return { ok: false, text: "请先在私人终端配置自定义供应商和接口。" };
    let options: unknown;
    try {
      options = JSON.parse(raw);
    } catch {
      return { ok: false, text: "模型参数必须是 JSON 对象。" };
    }
    if (
      !options ||
      typeof options !== "object" ||
      Array.isArray(options) ||
      Object.entries(options).some(([field, value]) => !validField(field, value))
    )
      return { ok: false, text: `请检查模型参数，仅支持：${fields.join("、")}。` };
    await saveCustom(home, original, name, undefined, [{ id, ...options }]);
    return { ok: true, text: `已追加 ${fullId}，未切换模型。用 pia model list ${fullId} 核对。` };
  } catch (error) {
    return {
      ok: false,
      text: error instanceof WizardError ? error.message : "无法保存模型，请检查配置和文件权限。",
    };
  }
}

// Preserve comments, other providers and existing model metadata. Let Pi validate
// the candidate and own credential storage, including command interpretation.
export async function saveCustom(
  home: string,
  original: string,
  name: string,
  connection: Omit<Custom, "models"> | undefined,
  entries: Entry[],
  key?: string,
) {
  const old = providers(original)[name];
  if (
    !validName(name) ||
    !!old === !!connection ||
    !entries.length ||
    (!connection && key !== undefined)
  )
    throw new WizardError("供应商配置冲突。");
  const ids = new Set(old?.models?.map((m) => m.id));
  let text = original;
  for (const entry of entries) {
    if (!validId(entry.id) || ids.has(entry.id)) throw new WizardError("包含重复或无效的模型 ID。");
    ids.add(entry.id);
  }
  if (connection)
    text = edit(text, ["providers", name], {
      ...connection,
      baseUrl: endpoint(connection.baseUrl),
      models: entries,
    });
  else if (old?.models)
    for (const entry of entries) text = edit(text, ["providers", name, "models", -1], entry);
  else text = edit(text, ["providers", name, "models"], entries);
  await saveModels(
    home,
    original,
    text,
    name,
    entries.map((entry) => entry.id),
    key,
  );
}

async function saveModels(
  home: string,
  original: string,
  text: string,
  name: string,
  ids: string[],
  key?: string,
) {
  const file = join(home, "models.json");
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, `${text.trimEnd()}\n`, { mode: 0o600, flag: "wx" });
  try {
    const candidate = await ModelRuntime.create({
      authPath: join(home, "auth.json"),
      credentials: key === undefined ? new InMemoryCredentialStore() : undefined,
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
      modelsPath: tmp,
      refreshOnCreate: false,
    });
    try {
      if (candidate.getError() || ids.some((id) => !candidate.getModel(name, id)))
        throw new WizardError("Pi 无法加载模型，请检查接口和模型配置。");
      if (configText(home) !== original) throw new WizardError("配置已被其他进程修改，请重试。");
      if (key !== undefined) {
        if (
          secretError(key) ||
          (await candidate.listCredentials()).some((c) => c.providerId === name)
        )
          throw new WizardError("密钥格式无效或该供应商已有凭据。");
        await candidate.login(name, "api_key", { prompt: async () => key, notify: () => {} });
      }
      if (configText(home) !== original)
        throw new WizardError("配置已变化，未覆盖 models.json。新密钥可能已保存。");
      renameSync(tmp, file);
    } finally {
      await candidate.dispose();
    }
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

async function custom(
  home: string,
  runtime: ModelRuntime,
  builtins: Set<string>,
  signal: AbortSignal,
) {
  const original = configText(home);
  const configured = providers(original);
  const existing = Object.keys(configured).filter(
    (id) =>
      validName(id) &&
      !builtins.has(id) &&
      configured[id]?.baseUrl &&
      ["openai-completions", "openai-responses"].includes(configured[id]?.api ?? ""),
  );
  const selected = existing.length
    ? answer(
        await ui.select({
          message: "选择兼容接口",
          options: [
            { value: "", label: "添加新供应商" },
            ...existing.map((value) => ({ value, label: `${value} · 追加模型` })),
          ],
        }),
      )
    : "";
  const reserved = new Set([
    ...runtime.getProviders().map((p) => p.id),
    ...(await runtime.listCredentials()).map((c) => c.providerId),
  ]);
  const name =
    selected ||
    answer(
      await ui.text({
        message: "供应商 ID（例如 myrouter）",
        validate: (v) =>
          !v || !validName(v)
            ? "以小写字母开头，仅限小写字母、数字、- 和 _"
            : reserved.has(v)
              ? "这个 ID 已被使用"
              : undefined,
      }),
    );
  const old = configured[name];
  const baseUrl = old
    ? endpoint(old.baseUrl)
    : endpoint(
        answer(
          await ui.text({
            message: "API 基础地址，包含版本路径",
            placeholder: "https://api.example.com/v1",
            validate: (v) => {
              try {
                endpoint(v?.trim() ?? "");
              } catch {
                return "请输入 HTTPS 或本机 HTTP 地址，不含凭据或查询参数";
              }
            },
          }),
        ).trim(),
      );
  const api =
    old?.api ??
    answer(
      await ui.select<Custom["api"]>({
        message: "接口协议",
        options: [
          { value: "openai-completions", label: "Chat Completions", hint: "大多数中转和本地服务" },
          { value: "openai-responses", label: "Responses" },
        ],
      }),
    );
  const key = old
    ? undefined
    : answer(
        await ui.password({
          message: "API Key（无需认证的本地服务可留空）",
          validate: (v) => (!v && baseUrl.startsWith("http:") ? undefined : secretError(v)),
        }),
      ).trim();
  const known = new Set(old?.models?.map((m) => m.id));
  let ids: string[] = [];
  if (await confirm(`使用${old ? "已有" : "刚输入的"}凭据请求 ${baseUrl}/models？`, true)) {
    let options: string[] = [];
    try {
      const token = old ? (await runtime.getAuth(name, { signal }))?.auth.apiKey : key;
      options = (await discover(baseUrl, token, signal)).filter((id) => !known.has(id));
    } catch (e) {
      if (signal.aborted) throw cancelled;
      ui.log.warn(
        e instanceof WizardError ? e.message : "无法获取列表，请核对地址和密钥，或手动输入。",
      );
    }
    if (options.length)
      ids = answer(
        await ui.autocompleteMultiselect({
          message: "搜索模型 · Tab 多选，回车确认，留空可手填",
          options: options.map((value) => ({ value })),
          maxItems: 9,
          required: false,
        }),
      );
    else ui.log.info("未发现可追加的模型，可以手动输入完整 ID。");
  }
  if (!ids.length)
    ids = answer(
      await ui.text({
        message: "模型 ID（多个用逗号分隔）",
        validate: (v) =>
          !v || v.split(/[,，]/).some((id) => !validId(id.trim()) || known.has(id.trim()))
            ? "请输入有效且未配置的模型 ID"
            : undefined,
      }),
    )
      .split(/[,，]/)
      .map((id) => id.trim());
  ids = [...new Set(ids)];
  const contextWindow = Number(
    answer(
      await ui.text({
        message: "这批模型的上下文长度（tokens）",
        defaultValue: "128000",
        placeholder: "128000",
        validate: (v) =>
          v && (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < 1)
            ? "请输入正整数"
            : undefined,
      }),
    ),
  );
  const features = answer(
    await ui.multiselect({
      message: "这批模型共同支持的能力（可留空）",
      required: false,
      options: [
        { value: "vision", label: "图片输入" },
        { value: "reasoning", label: "推理 / 思考等级" },
      ],
    }),
  );
  const entries = ids.map((id) => ({
    id,
    contextWindow,
    input: features.includes("vision") ? ["text", "image"] : ["text"],
    reasoning: features.includes("reasoning"),
  }));
  ui.note([baseUrl, api, ...ids.map((id) => `${name}/${id}`)].join("\n"), "确认配置");
  if (!(await confirm("保存以上配置？", true))) throw cancelled;
  await saveCustom(
    home,
    original,
    name,
    old ? undefined : { baseUrl, api },
    entries,
    old ? undefined : key || "local",
  );
  return ids.map((id) => `${name}/${id}`);
}

export async function addModel(home: string, escaped?: () => boolean): Promise<ModelResult> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    return { ok: false, text: "请在私人交互终端中运行 pia model add。" };
  ui.intro("pia · 添加模型");
  while (true) {
    const result = await modelAttempt(home, escaped);
    if (result) return result;
  }
}
async function modelAttempt(
  home: string,
  escaped?: () => boolean,
): Promise<ModelResult | undefined> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  let saved = false;
  let selectedMode = false;
  try {
    const mode = answer(
      await ui.select({
        message: "接入方式",
        options: [
          { value: "oauth", label: "订阅 / 账号登录", hint: "ChatGPT、Codex 等" },
          { value: "api_key", label: "供应商 API Key", hint: "OpenAI、Anthropic 等" },
          { value: "custom", label: "自定义 OpenAI 兼容接口" },
        ],
      }),
    );
    selectedMode = true;
    const authPath = join(home, "auth.json");
    const stock = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    const builtins = new Set(stock.getProviders().map((p) => p.id));
    await stock.dispose();
    const runtime = await ModelRuntime.create({ authPath, modelsPath: join(home, "models.json") });
    let models: string[];
    const labels = new Map<string, string>();
    try {
      if (runtime.getError())
        throw new WizardError("Pi 加载模型配置失败，请检查 models.json 和登录状态。");
      if (mode === "custom") models = await custom(home, runtime, builtins, stop.signal);
      else {
        const options = runtime
          .getProviders()
          .filter(
            (p) => builtins.has(p.id) && (mode === "oauth" ? p.auth.oauth : p.auth.apiKey?.login),
          )
          .map((p) => ({
            value: p.id,
            label: `${p.name} · ${p.id}`,
            hint: runtime.getProviderAuthStatus(p.id).configured ? "已配置" : undefined,
          }));
        const id = answer(
          await ui.autocomplete({ message: "搜索并选择供应商", options, maxItems: 9 }),
        );
        const p = runtime.getProvider(id);
        if (!p) throw new WizardError("找不到供应商。");
        if (Object.hasOwn(providers(configText(home)), id)) {
          ui.log.warn(`models.json 已自定义 ${id} 的连接配置。请先确认该配置可信。`);
          if (!(await confirm("确认使用此配置登录？"))) throw cancelled;
        }
        if (
          runtime.getProviderAuthStatus(id).source ||
          (await runtime.listCredentials()).some((c) => c.providerId === id)
        ) {
          if (!(await confirm(`已有 ${id} 凭据。继续登录将替换或优先使用新凭据，继续？`)))
            throw cancelled;
        }
        if (id === "openai-codex")
          ui.log.info("通过 SSH 登录时建议选择 Device code login (headless)。");
        const settings = SettingsManager.create(join(home, "workspace"), home, {
          projectTrusted: false,
        });
        await runtime.login(id, mode, interaction(stop.signal), {
          getDeviceId: () => settings.getOrCreateDeviceId(),
        });
        saved = true;
        await settings.flush();
        await updateCatalog(runtime, id);
        models = runtime
          .getAvailableSnapshot()
          .filter((m) => m.provider === id && clean(m.id) === m.id)
          .map((m) => {
            const value = `${id}/${m.id}`;
            if (m.name !== m.id) labels.set(value, `${value} · ${clean(m.name)}`);
            return value;
          });
      }
    } finally {
      await runtime.dispose();
    }
    saved = true;
    ui.log.success(`配置已保存 · ${models.length} 个模型`);
    let selected = models.length === 1 ? models[0] : undefined;
    if (models.length && (await confirm("设为新会话的默认模型？已有对话不变。"))) {
      selected ??= answer(
        await ui.autocomplete({
          message: "选择默认模型",
          options: models.map((value) => ({ value, label: labels.get(value) ?? value })),
          maxItems: 9,
        }),
      );
      const result = await catalog(home, "default", selected);
      if (!result.ok) throw new WizardError(result.text);
      ui.log.success(result.text);
    }
    ui.outro("完成 · 在私聊中发 /model 查看和切换。");
    return {
      ok: true,
      text: selected ? `切换当前私聊：/model ${selected}` : "请用 pia model list 检查模型目录。",
    };
  } catch (e) {
    if (e === cancelled || stop.signal.aborted) {
      if (escaped?.() && !saved && !stop.signal.aborted) {
        if (selectedMode) return undefined;
        return { ok: true, text: "" };
      }
      ui.cancel(saved ? "配置已保存，已跳过后续步骤。" : "已取消向导。");
      return { ok: true, text: "" };
    }
    return {
      ok: false,
      text:
        e instanceof WizardError
          ? e.message
          : e instanceof CredentialSynchronizationError
            ? "凭据已保存，但同步失败，请用 pia model list 核对。"
            : "未能完成设置，请检查模型配置、认证和网络。",
    };
  } finally {
    process.removeListener("SIGINT", abort);
  }
}
