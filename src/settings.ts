import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser";
import { type ChannelName, channelNames } from "./channel";

export const debounceHelp = "pia debounce [秒数 | reset]  # 所有聊天渠道，默认 5 秒";
export const wakeHelp = "pia wake [status | on | off]  # 所有渠道的自主唤醒，默认开启";

export function wakeEnabled(home: string) {
  const value = piaSettings(home).wake;
  return value === undefined || value === true;
}

export function wakeCommand(home: string, args: string[]) {
  const [action = "status"] = args;
  if (action === "--help") return wakeHelp;
  if (args.length > 1 || !["on", "off", "status"].includes(action)) throw Error(wakeHelp);
  if (action !== "status") {
    const { file, raw } = readSettings(home);
    save(file, raw, edit(raw, ["pia", "wake"], action === "on"));
  }
  return wakeEnabled(home)
    ? "自主唤醒已开启，按需调用模型。"
    : "自主唤醒已关闭，待执行项暂停，已开始的检查不受影响。";
}

function rawSettings(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
    throw error;
  }
}

export const defaultDebounce = 5;
function validateDebounce(seconds: unknown = defaultDebounce) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 60)
    throw Error("pia.messageDebounce 须为 0 到 60 秒。");
  return seconds;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function settingsDocument(home: string) {
  const file = join(home, "settings.json");
  const raw = rawSettings(file);
  const errors: ParseError[] = [];
  const settings = parse(raw, errors, { allowTrailingComma: true });
  return { file, raw, settings, errors };
}

export function readSettings(home: string) {
  const { file, raw, settings, errors } = settingsDocument(home);
  if (errors.length || !object(settings)) throw Error("请检查 settings.json 格式。");
  const pia = settings.pia === undefined ? {} : settings.pia;
  if (!object(pia)) throw Error("settings.json 的 pia 必须是对象。");
  return { file, raw, settings, pia };
}

// Pi's CLI applies httpProxy itself; embedded SDK sessions need the same environment.
const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const inheritedProxy = new Map(proxyKeys.map((key) => [key, process.env[key]]));
export function applyProxy(home: string) {
  // Keep read-only CLI commands usable even if unrelated settings need repair.
  const proxy = settingsDocument(home).settings?.httpProxy;
  for (const [key, original] of inheritedProxy) {
    const value = (typeof proxy === "string" && proxy.trim()) || original;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
export function setProxy(
  { file, raw }: ReturnType<typeof readSettings>,
  value: string | undefined,
) {
  save(file, raw, edit(raw, ["httpProxy"], value));
}

export function piaSettings(home: string) {
  return readSettings(home).pia;
}

export function disabledChannels(home: string, pia = piaSettings(home)): ChannelName[] {
  const value = pia.disabledChannels;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => !channelNames.includes(name)))
    throw Error("请检查 pia.disabledChannels 渠道列表。");
  return value;
}

export function setChannelEnabled(home: string, name: ChannelName, enabled: boolean) {
  const { file, raw, pia } = readSettings(home);
  const disabled = new Set(disabledChannels(home, pia));
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  save(file, raw, edit(raw, ["pia", "disabledChannels"], [...disabled]));
}

export function edit(raw: string, path: (string | number)[], value: unknown) {
  return applyEdits(
    raw,
    modify(raw, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
  );
}

function save(file: string, raw: string, text: string) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try {
    if (rawSettings(file) !== raw) throw Error("配置已变化，请重试。");
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Plan before backup, commit under the layout lock after the archive is verified.
export function planSettingsMigration(home: string) {
  const { file, raw, settings, pia } = readSettings(home);
  let text = raw;
  for (const key of ["attachments", "checkForUpdates", "messageDebounce"]) {
    const old = settings[key];
    if (old === undefined) continue;
    let value: unknown = old;
    if (key === "messageDebounce") {
      if (!object(old) || !("seconds" in old)) continue;
      value = old.seconds;
    }
    if (pia[key] === undefined) text = edit(text, ["pia", key], value);
    text = edit(text, [key], undefined);
  }
  if (text !== raw) {
    if (!lstatSync(file).isFile()) throw Error("迁移前请确认 settings.json 是普通文件。");
    return () => save(file, raw, text);
  }
}

export function validDebounceInput(value: string) {
  return /^\d+(?:\.\d{1,3})?$/.test(value) && Number(value) <= 60;
}

export function debounceCommand(home: string, args: string[]) {
  if (args.length === 1 && args[0] === "--help") return debounceHelp;
  const { file, raw, pia } = readSettings(home);
  const value = pia.messageDebounce;
  const reset = args.length === 1 && args[0] === "reset";
  let next = value;
  if (reset) next = undefined;
  else if (args.length) {
    if (args.length !== 1 || !validDebounceInput(args[0] ?? "")) throw Error(debounceHelp);
    next = Number(args[0]);
  }
  const seconds = validateDebounce(next);
  if (args.length && (!reset || value !== undefined)) {
    save(file, raw, edit(raw, ["pia", "messageDebounce"], next));
  }
  return `所有聊天渠道 · ${seconds === 0 ? "不等待后续消息" : `末条消息后等 ${seconds} 秒`}。`;
}

export function currentDebounce(home: string) {
  return validateDebounce(piaSettings(home).messageDebounce);
}
