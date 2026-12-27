import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { timing, timingSchema } from "./calendar";
import type { Inbox } from "./inbox";
import { selectWorker } from "./models";
import { localTime } from "./schedules";
import { openRuntime } from "./session";
import { wakeEnabled } from "./settings";
import { saveSessionUsage } from "./usage-index";

export const wakeReport = Number.MIN_SAFE_INTEGER + 2;
type Wake = { id: number; due: number; note: string; state: string; ended: number | null };
type Options = Pick<Parameters<typeof openRuntime>[0], "model" | "tools" | "extensions">;
const describe = ({ id, due, note, state, ended }: Wake) => ({
  id,
  at: localTime(due),
  note,
  state,
  ended: ended ? localTime(ended) : undefined,
});

export class Wakes {
  private db;
  private active = new Map<number, { stop: AbortController; done: Promise<void> }>();
  onChange?: () => void;
  constructor(
    private home: string,
    private inbox: Inbox,
    private options: Options = {},
  ) {
    this.db = inbox.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS wakes(
      id INTEGER PRIMARY KEY AUTOINCREMENT,request TEXT UNIQUE NOT NULL,
      due INTEGER NOT NULL,note TEXT NOT NULL,state TEXT NOT NULL,ended INTEGER
    );CREATE INDEX IF NOT EXISTS wake_due ON wakes(state,due)`);
    this.db.transaction(() => {
      for (const { id } of this.db
        .query<{ id: number }, []>("SELECT id FROM wakes WHERE state='running'")
        .all())
        this.finish(id, "interrupted", "服务中断，未自动重跑。请先核实进展和已有后续安排。");
    })();
  }
  get running() {
    return this.active.size;
  }
  private enabled() {
    try {
      return wakeEnabled(this.home);
    } catch {
      return false;
    }
  }
  delay(now = Date.now()) {
    const row = this.db
      .query<{ due: number }, []>(
        "SELECT due FROM wakes WHERE state='pending' ORDER BY due LIMIT 1",
      )
      .get();
    if (!row) return;
    return this.enabled() ? Math.max(1, Math.min(60000, row.due - now)) : 60000;
  }
  list() {
    const rows = this.db
      .query<Wake, []>(`SELECT * FROM wakes WHERE state IN ('pending','running') ORDER BY due`)
      .all();
    const recent = this.db
      .query<Wake, []>(
        "SELECT * FROM wakes WHERE ended IS NOT NULL ORDER BY ended DESC,id DESC LIMIT 10",
      )
      .all();
    return { enabled: this.enabled(), items: rows.map(describe), recent: recent.map(describe) };
  }
  summary() {
    const { enabled, items, recent } = this.list();
    return [
      `自主唤醒${enabled ? "已开启" : "已关闭"} · ${items.length} 项待处理或运行中`,
      ...[...items, ...recent].map((r) => `#${r.id} [${r.state}] ${r.at} · ${r.note}`),
    ].join("\n");
  }
  cancel(id: number) {
    const changed = this.db.run(
      "UPDATE wakes SET state='cancelled',ended=? WHERE id=? AND state IN ('pending','running')",
      [Date.now(), id],
    );
    if (!changed.changes) return `唤醒 #${id} 不存在或已结束。`;
    this.active.get(id)?.stop.abort();
    this.trimHistory();
    this.onChange?.();
    return `已取消唤醒 #${id}。已执行的操作不会回滚。`;
  }
  save(key: string, args: { at?: string; note?: string }, id?: number, now = Date.now()) {
    if (!this.enabled()) throw Error("自主唤醒已关闭，请勿另设定时安排替代。");
    const old =
      id === undefined
        ? this.db.query<Wake, [string]>("SELECT * FROM wakes WHERE request=?").get(key)
        : this.db
            .query<Wake, [number]>("SELECT * FROM wakes WHERE id=? AND state='pending'")
            .get(id);
    if (id === undefined && old) return describe(old);
    if (id !== undefined && !old) throw Error("只能修改等待中的唤醒。");
    const note = (args.note ?? old?.note)?.trim();
    if (!note || note.length > 2000 || note.includes("\0"))
      throw Error("请留下 1–2000 字的跟进便签。");
    const due = args.at === undefined ? old?.due : timing({ at: args.at }, now).due;
    if (!due || (args.at !== undefined && due - now < 300000))
      throw Error("请指定至少 5 分钟后的时间，需带时区。");
    if (old) this.db.run("UPDATE wakes SET due=?,note=? WHERE id=?", [due, note, old.id]);
    else
      id = Number(
        this.db.run("INSERT INTO wakes(request,due,note,state) VALUES(?,?,?,'pending')", [
          key,
          due,
          note,
        ]).lastInsertRowid,
      );
    this.onChange?.();
    return { id, at: localTime(due), note, state: "pending" };
  }
  fire(slots: number, done: () => void, now = Date.now()) {
    if (slots <= 0) return;
    const due = this.db
      .query<Wake, [number, number]>(
        "SELECT * FROM wakes WHERE state='pending' AND due<=? ORDER BY due,id LIMIT ?",
      )
      .all(now, slots);
    if (!due.length || !this.enabled()) return;
    for (const row of due) {
      this.db.run("UPDATE wakes SET state='running' WHERE id=?", [row.id]);
      const stop = new AbortController();
      const run = Promise.resolve()
        .then(() => this.execute(row, stop.signal))
        .then((text) => {
          if (!stop.signal.aborted) this.finish(row.id, "completed", text);
        })
        .catch(() => {
          if (!stop.signal.aborted)
            this.finish(
              row.id,
              "failed",
              "检查未正常完成，请核对模型设置、执行进度和已有后续安排。",
            );
        })
        .finally(() => {
          this.active.delete(row.id);
          done();
        });
      this.active.set(row.id, { stop, done: run });
    }
  }
  private finish(id: number, state: string, text?: string) {
    this.db.transaction(() => {
      const row = this.db
        .query<{ note: string }, [string, number, number]>(
          "UPDATE wakes SET state=?,ended=? WHERE id=? AND state='running' RETURNING note",
        )
        .get(state, Date.now(), id);
      if (!row) return;
      if (text)
        this.inbox.report(
          wakeReport,
          JSON.stringify({ id, state, note: row.note, detail: text.slice(0, 4000) }),
        );
      this.trimHistory();
    })();
  }
  private trimHistory() {
    this.db.run(
      "DELETE FROM wakes WHERE id IN (SELECT id FROM wakes WHERE ended IS NOT NULL ORDER BY ended DESC,id DESC LIMIT -1 OFFSET 100)",
    );
  }
  private async execute(row: Wake, signal: AbortSignal) {
    signal.throwIfAborted();
    const runtime = await openRuntime({
      ...this.options,
      home: this.home,
      role: "wake",
      manager: SessionManager.inMemory(join(this.home, "workspace")),
      extensions: [...(this.options.extensions ?? []), wakeTool(this, signal)],
    });
    const session = runtime.session;
    const abort = () => void session.abort().catch(() => {});
    try {
      await session.bindExtensions({});
      signal.throwIfAborted();
      await selectWorker(
        session,
        this.inbox.modelPreference("wake")?.model ?? this.inbox.modelPreference("worker")?.model,
      );
      signal.throwIfAborted();
      signal.addEventListener("abort", abort, { once: true });
      console.info(`pia: wake ${row.id} -> ${session.sessionId}`);
      await session.prompt(
        `来源：${this.inbox.channel} · 唤醒 #${row.id} · 原定 ${localTime(row.due)}\n便签：${row.note}`,
        { expandPromptTemplates: false },
      );
      const last = session.messages.at(-1);
      const text = session.getLastAssistantText()?.trim();
      if (last?.role !== "assistant" || last.stopReason !== "stop" || !text)
        throw Error("Wake 未完成");
      return /^\[silent\]$/i.test(text) ? undefined : text;
    } finally {
      signal.removeEventListener("abort", abort);
      try {
        saveSessionUsage(this.home, session.sessionManager.getEntries(), "wake");
      } catch {
        console.warn("pia: 无法保存 Wake 用量。");
      }
      await runtime.dispose();
    }
  }
  async close() {
    const runs = [...this.active.values()];
    for (const r of runs) r.stop.abort();
    await Promise.allSettled(runs.map((r) => r.done));
  }
}

export function wakeTool(wakes: Wakes, stop?: AbortSignal): ExtensionFactory {
  return (pi) =>
    pi.registerTool({
      name: "wake",
      label: "自主唤醒",
      description:
        "管理当前渠道的一次性自主跟进。create 需 at 和 note，update 需 id 和新时间或便签，cancel 按 id 取消，list 查看状态和近期记录。至少 5 分钟后，届时独立会话只收到便签及共享上下文。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("create"),
          Type.Literal("list"),
          Type.Literal("update"),
          Type.Literal("cancel"),
        ]),
        id: Type.Optional(Type.Integer({ minimum: 1 })),
        at: timingSchema.at,
        note: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
      }),
      async execute(call, args, signal, _, ctx) {
        stop?.throwIfAborted();
        signal?.throwIfAborted();
        const { action, id } = args;
        if ((action === "update" || action === "cancel") && !id) throw Error("请指定唤醒编号。");
        if (action === "update" && !args.at && !args.note) throw Error("请指定新时间或便签。");
        const m = ctx.sessionManager;
        const details =
          action === "list"
            ? wakes.list()
            : action === "cancel" && id
              ? wakes.cancel(id)
              : wakes.save(
                  `${m.getSessionId()}:${m.getLeafId()}:${call}`,
                  args,
                  action === "update" ? id : undefined,
                );
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      },
    });
}
