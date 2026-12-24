import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser";

export const debounceHelp = "pia debounce [秒数 | reset]  # 所有聊天渠道，默认 5 秒";

function rawSettings(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
    throw error;
  }
}

export const defaultDebounce = 5;
function validate(seconds: unknown = defaultDebounce) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 60)
    throw Error("pia.messageDebounce 须为 0 到 60 秒。");
  return seconds;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function piaSettings(home: string) {
  const file = join(home, "settings.json");
  const raw = rawSettings(file);
  const errors: ParseError[] = [];
  const settings = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length || !object(settings)) throw Error("请检查 settings.json 格式。");
  const pia = settings.pia === undefined ? {} : settings.pia;
  if (!object(pia)) throw Error("settings.json 的 pia 必须是对象。");
  // Only recognize the old debounce object, leaving unrelated top-level fields alone.
  const old = object(settings.messageDebounce) ? settings.messageDebounce.seconds : undefined;
  return {
    file,
    raw,
    legacy: old !== undefined,
    hasDebounce: pia.messageDebounce !== undefined,
    messageDebounce: pia.messageDebounce === undefined ? old : pia.messageDebounce,
    attachments: pia.attachments === undefined ? settings.attachments : pia.attachments,
    checkForUpdates:
      pia.checkForUpdates === undefined ? settings.checkForUpdates : pia.checkForUpdates,
  };
}

export function debounceCommand(home: string, args: string[]) {
  if (args.length === 1 && args[0] === "--help") return debounceHelp;
  const { file, raw, legacy, hasDebounce, messageDebounce: value } = piaSettings(home);
  const reset = args.length === 1 && args[0] === "reset";
  let next = value;
  if (reset) next = undefined;
  else if (args.length) {
    if (args.length !== 1 || !/^\d+(?:\.\d{1,3})?$/.test(args[0] ?? "")) throw Error(debounceHelp);
    next = Number(args[0]);
  }
  const seconds = validate(next);
  if (args.length && (!reset || value !== undefined)) {
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
    let text = raw;
    if (legacy) text = applyEdits(text, modify(text, ["messageDebounce"], undefined, options));
    if (!reset || hasDebounce)
      text = applyEdits(text, modify(text, ["pia", "messageDebounce"], next, options));
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try {
      if (rawSettings(file) !== raw) throw Error("配置已变化，请重试。");
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return `所有聊天渠道 · ${seconds === 0 ? "不等待后续消息" : `末条消息后等 ${seconds} 秒`}。`;
}

export function currentDebounce(home: string) {
  return validate(piaSettings(home).messageDebounce);
}
