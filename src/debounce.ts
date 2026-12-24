import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser";

export const debounceHelp =
  "pia debounce [秒数 [最长秒数] | reset]  # 所有聊天渠道，默认 5 秒，最长 8 秒";

function rawSettings(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
    throw error;
  }
}

function validate(value: unknown) {
  if (value === undefined) value = {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("messageDebounce 必须是对象。");
  const seconds = "seconds" in value ? value.seconds : 5;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 60)
    throw Error("messageDebounce.seconds 须为 0 到 60 秒。");
  const maxSeconds = "maxSeconds" in value ? value.maxSeconds : seconds + 3;
  if (
    typeof maxSeconds !== "number" ||
    !Number.isFinite(maxSeconds) ||
    maxSeconds < seconds ||
    maxSeconds > 120
  )
    throw Error("messageDebounce.maxSeconds 须不小于等待时间，且不超过 120 秒。");
  return { seconds, maxSeconds };
}

export const defaultDebounce = validate(undefined);
function readDebounce(home: string) {
  const file = join(home, "settings.json");
  const raw = rawSettings(file);
  const errors: ParseError[] = [];
  const settings = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length || !settings || typeof settings !== "object" || Array.isArray(settings))
    throw Error("请检查 settings.json 格式。");
  return { file, raw, value: settings.messageDebounce as unknown };
}

export function debounceCommand(home: string, args: string[]) {
  if (args.length === 1 && args[0] === "--help") return debounceHelp;
  const { file, raw, value } = readDebounce(home);
  const reset = args.length === 1 && args[0] === "reset";
  let next = value;
  if (reset) next = undefined;
  else if (args.length) {
    if (args.length > 2 || args.some((arg) => !/^\d+(?:\.\d{1,3})?$/.test(arg)))
      throw Error(debounceHelp);
    next = {
      seconds: Number(args[0]),
      ...(args.length === 2 ? { maxSeconds: Number(args[1]) } : {}),
    };
  }
  const { seconds, maxSeconds } = validate(next);
  if (args.length && (!reset || value !== undefined)) {
    const text = applyEdits(
      raw,
      modify(raw, ["messageDebounce"], next, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    );
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try {
      if (rawSettings(file) !== raw) throw Error("配置已变化，请重试。");
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return `所有聊天渠道 · ${seconds === 0 ? "不等待后续消息" : `末条消息后等 ${seconds} 秒，首条起最多等 ${maxSeconds} 秒`}。`;
}

export function currentDebounce(home: string) {
  return validate(readDebounce(home).value);
}
