import { statfsSync } from "node:fs";
import { loadavg, uptime } from "node:os";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Inbox } from "./inbox";

interface Plan {
  kind: "reminder" | "check";
  body: string;
  at?: string;
  afterSeconds?: number;
  everyMinutes?: number;
}
interface Schedule {
  id: number;
  kind: Plan["kind"];
  body: string;
  due: number;
  period: number;
}

export function localTime(ms: number) {
  return new Date(ms).toLocaleString("sv-SE", { timeZoneName: "shortOffset" });
}

function describe(s: Schedule) {
  const repeat = s.period ? `，每 ${s.period / 60000} 分钟` : "";
  return `#${s.id} ${s.kind === "reminder" ? "提醒" : "检查"} · ${localTime(s.due)}${repeat}\n${s.body}`;
}

export class Schedules {
  onChange?: () => void;
  delay(now = Date.now()) {
    const due = this.db
      .query<{ due: number }, []>("SELECT due FROM schedules ORDER BY due LIMIT 1")
      .get()?.due;
    return due === undefined ? undefined : Math.max(1, Math.min(60000, due - now));
  }
  private readonly db;
  constructor(private readonly inbox: Inbox) {
    this.db = inbox.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT UNIQUE NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, due INTEGER NOT NULL, period INTEGER NOT NULL
    )`);
  }

  create(plan: Plan, key: string, now = Date.now()) {
    const old = this.db
      .query<Schedule, [string]>("SELECT * FROM schedules WHERE request=?")
      .get(key);
    if (old) return describe(old);
    const { at, afterSeconds, everyMinutes = 0, kind } = plan;
    const body = plan.body.trim();
    if (!body || body.length > 1000) throw Error("内容应为 1–1000 个字符。");
    if ((at === undefined) === (afterSeconds === undefined))
      throw Error("必须且只能指定 at 或 afterSeconds。");
    if (at !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(at))
      throw Error("at 需带时区，如 2027-01-01T09:00:00+08:00。");
    const due = at !== undefined ? Date.parse(at) : now + Number(afterSeconds) * 1000;
    if (!Number.isFinite(due) || due <= now || due > now + 10 * 366 * 86400000)
      throw Error("时间应在未来十年内。");
    if (
      everyMinutes &&
      (!Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 525600)
    )
      throw Error("重复间隔应为 5 到 525600 分钟。");
    const period = everyMinutes * 60000;
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO schedules(request,kind,body,due,period) VALUES (?,?,?,?,?)",
      [key, kind, body, due, period],
    );
    this.onChange?.();
    return describe({ id: Number(lastInsertRowid), kind, body, due, period });
  }

  list() {
    return (
      this.db
        .query<Schedule, []>("SELECT * FROM schedules ORDER BY due,id")
        .all()
        .map(describe)
        .join("\n\n") || "暂无定时安排。"
    );
  }

  history() {
    const rows = this.db
      .query<
        { message: number; schedule: number; due: number; retries: number; state: string },
        []
      >(`SELECT message,schedule,due,retries,coalesce(state,'sent') AS state
      FROM reminder_delivery LEFT JOIN outbox ON message=id ORDER BY message DESC LIMIT 10`)
      .all();
    const states: Record<string, string> = {
      sent: "Telegram 已确认接收（不代表已读）",
      pending: "等待发送",
      sending: "发送中",
      failed: "发送失败",
      unknown: "未确认送达",
    };
    const issues = this.db
      .query<{ id: number; state: string }, []>(
        "SELECT id,state FROM outbox WHERE state IN ('unknown','failed') ORDER BY id DESC LIMIT 10",
      )
      .all();
    return (
      [
        rows
          .map(
            (r) =>
              `提醒 #${r.schedule} · ${localTime(r.due)} · 消息 #${r.message} ${states[r.state]}，安排重试 ${r.retries} 次`,
          )
          .join("\n"),
        issues.length
          ? `投递异常（含普通回复）：${issues.map((r) => `#${r.id} ${states[r.state]}`).join("，")}。用 /outbox 核对原文摘要。`
          : "",
      ]
        .filter(Boolean)
        .join("\n") || "暂无提醒投递记录。"
    );
  }

  cancel(id: number) {
    return this.db.transaction(() => {
      const removed = this.db.run("DELETE FROM schedules WHERE id=?", [id]);
      this.onChange?.();
      const pending = this.db.run("DELETE FROM reports WHERE taskId=? AND state='pending'", [-id]);
      return removed.changes || pending.changes
        ? `已取消定时安排 #${id} 的后续触发。`
        : `#${id} 不存在或已经触发。`;
    })();
  }

  // Commit delivery and advancement together. Negative report IDs reserve a
  // separate namespace for scheduled checks; Worker IDs are always positive.
  fire(now = Date.now()) {
    const due = this.db
      .query<Schedule, [number]>("SELECT * FROM schedules WHERE due<=? ORDER BY due,id")
      .all(now);
    if (!due.length) return false;
    this.db.transaction(() => {
      for (const s of due) {
        if (s.kind === "reminder")
          this.inbox.notify(`⏰ 提醒 #${s.id} · ${localTime(s.due)}\n${s.body}`, s);
        else if (
          !this.db
            .query("SELECT 1 FROM reports WHERE taskId=? AND state IN ('running','pending')")
            .get(-s.id)
        )
          this.inbox.report(
            -s.id,
            JSON.stringify({ id: s.id, scheduled: localTime(s.due), check: s.body }),
          );
        if (s.period) {
          const next = s.due + (Math.floor((now - s.due) / s.period) + 1) * s.period;
          this.db.run("UPDATE schedules SET due=? WHERE id=?", [next, s.id]);
        } else this.db.run("DELETE FROM schedules WHERE id=?", [s.id]);
      }
    })();
    return true;
  }
}

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
export function scheduleTools(plans: Schedules): ExtensionFactory {
  return (pi) => {
    let checking = false;
    const allowed = new Set(["read", "task_get", "task_list", "schedule_list", "system_status"]);
    pi.on("before_agent_start", async (event) => {
      checking = event.messageType === "custom" && event.message.customType === "pia:scheduled";
      if (checking)
        event.systemPromptOptions.appendSystemPrompt +=
          "\n本轮为定时检查，仅允许 read、task_get、task_list、schedule_list、system_status。禁止访问凭据或与检查无关的私人资料。";
    });
    pi.on("tool_call", (event) => {
      if (checking && !allowed.has(event.toolName))
        return { block: true, reason: "定时检查只允许使用只读工具。" };
    });
    pi.registerTool({
      name: "system_status",
      label: "查看系统状态",
      description: "查询根分区容量和使用率、系统负载与运行时间，无需 Shell。",
      parameters: Type.Object({}),
      async execute() {
        const disk = statfsSync("/");
        const used = disk.blocks - disk.bfree;
        return result(
          JSON.stringify({
            root: {
              availableBytes: disk.bavail * disk.bsize,
              totalBytes: disk.blocks * disk.bsize,
              usedPercent: (100 * used) / (used + disk.bavail),
            },
            loadAverage: loadavg(),
            uptimeSeconds: uptime(),
          }),
        );
      },
    });
    pi.registerTool({
      name: "schedule_create",
      label: "创建定时安排",
      description:
        "reminder 到点直接发送正文；check 到点唤醒主助理做用户指定的只读检查。at（带时区 ISO 时间）和 afterSeconds（从现在起秒数）二选一。可选 everyMinutes 表示从首次触发起固定间隔重复。",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("reminder"), Type.Literal("check")]),
        body: Type.String({ minLength: 1, maxLength: 1000 }),
        at: Type.Optional(Type.String()),
        afterSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
        everyMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 525600 })),
      }),
      async execute(id, args, _signal, _update, ctx) {
        const manager = ctx.sessionManager;
        return result(plans.create(args, `${manager.getSessionId()}:${manager.getLeafId()}:${id}`));
      },
    });
    pi.registerTool({
      name: "schedule_list",
      label: "查看定时安排",
      description:
        "列出未来安排、最近提醒投递状态和异常消息编号。询问漏提醒、没收到回复时用它核实。",
      parameters: Type.Object({}),
      async execute() {
        return result(`${plans.list()}\n\n${plans.history()}`);
      },
    });
    pi.registerTool({
      name: "schedule_cancel",
      label: "取消定时安排",
      description: "按定时安排编号取消后续触发，不撤回已发送的提醒或中止执行中的检查。",
      parameters: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
      async execute(_, args) {
        return result(plans.cancel(args.id));
      },
    });
  };
}
