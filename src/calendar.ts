import { Type } from "typebox";

export function localTime(ms: number) {
  return new Date(ms).toLocaleString("sv-SE", { timeZoneName: "shortOffset" });
}

// Recheck wall-clock deadlines at least once a minute after clock changes.
export function deadlineDelay(due: number, now: number) {
  return Math.max(1, Math.min(60000, due - now));
}

export const timingSchema = {
  at: Type.Optional(
    Type.String({ description: "一次性或固定间隔的首次时间，ISO 8601，必须带时区" }),
  ),
  afterSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
  everyMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 525600 })),
  cron: Type.Optional(
    Type.String({
      maxLength: 120,
      description: "五字段 Cron，如周一至周五 9 点为 0 9 * * MON-FRI",
    }),
  ),
  timezone: Type.Optional(
    Type.String({ maxLength: 80, description: "仅 Cron 使用，IANA 时区，例如 Asia/Shanghai" }),
  ),
};

export interface Timing {
  at?: string;
  afterSeconds?: number;
  everyMinutes?: number;
  cron?: string;
  timezone?: string;
}

export function calendarNext(cron: string, timezone: string, now: number) {
  const date = Bun.cron.parse(cron, now, { tz: timezone });
  if (!date || date.getTime() <= now) throw Error("找不到有效的下一次触发时间。");
  return date.getTime();
}

export function timing(plan: Timing, now: number) {
  const { at, afterSeconds, everyMinutes, cron, timezone } = plan;
  if ([at, afterSeconds, cron].filter((x) => x !== undefined).length !== 1)
    throw Error("at、afterSeconds、cron 必须且只能指定一个。");
  if (cron !== undefined) {
    if (everyMinutes !== undefined) throw Error("Cron 不能同时指定固定间隔。");
    const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const fields = cron.trim().split(/\s+/);
    if (fields.length !== 5 || !/^(\d{1,2}|\*\/(?:5|6|10|12|15|20|30))$/.test(fields[0] ?? ""))
      throw Error(
        "请用五字段 Cron，分钟字段支持单个分钟或 */5、*/6、*/10、*/12、*/15、*/20、*/30。其他固定间隔用 everyMinutes。",
      );
    const due = calendarNext(cron, zone, now);
    if (calendarNext(cron, zone, due) - due < 300000) throw Error("最短间隔为 5 分钟。");
    return { due, period: 0, cron, timezone: zone };
  }
  if (timezone !== undefined) throw Error("timezone 仅用于 Cron，at 自带时区。");
  if (at !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(at))
    throw Error("at 需带时区，如 2027-01-01T09:00:00+08:00。");
  if (at !== undefined) {
    const day = at.slice(0, 10);
    const parsed = new Date(`${day}T00:00:00Z`);
    if (
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== day ||
      Number(at.slice(11, 13)) >= 24
    )
      throw Error("日期或钟点无效。");
  }
  const due = at !== undefined ? Date.parse(at) : now + Number(afterSeconds) * 1000;
  if (!Number.isFinite(due) || due <= now || due > now + 10 * 366 * 86400000)
    throw Error("时间应在未来十年内。");
  if (
    everyMinutes !== undefined &&
    (!Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 525600)
  )
    throw Error("重复间隔应为 5 到 525600 分钟。");
  return { due, period: (everyMinutes ?? 0) * 60000, cron: null, timezone: null };
}
