import { Database } from "bun:sqlite";
import { Schedules } from "./schedules";
import type { Update } from "./telegram";

type Input = { id: number; body: string; received: number };
type Output = { id: number; body: string };
export type Report = { id: number; taskId: number; body: string };
interface TaskControls {
  summary(): string;
  cancel(id: number): string;
}

export function batchDelay(first: number, last: number, now: number) {
  return Math.max(0, Math.min(first + 8000, last + 5000) - now);
}

// One private conversation per database. Keep the polling cursor and its inputs atomic.
export class Inbox {
  readonly db: Database;
  readonly schedules: Schedules;

  constructor(
    file: string,
    private readonly owner: number,
  ) {
    const db = new Database(file, { create: true, strict: true });
    this.db = db;
    try {
      db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS channel (owner INTEGER PRIMARY KEY, offset INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, body TEXT, received INTEGER, state TEXT);
        CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, body TEXT, state TEXT);
        CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, taskId INTEGER, body TEXT, state TEXT);
        COMMIT;
      `);
      const binding = db.query<{ owner: number }, []>("SELECT owner FROM channel").get();
      if (binding && binding.owner !== owner)
        throw Error("Telegram owner differs from stored binding.");
      db.run("INSERT OR IGNORE INTO channel VALUES (?,0)", [owner]);
      this.schedules = new Schedules(this);
      db.transaction(() => {
        const interrupted = db.run("UPDATE inbox SET state='interrupted' WHERE state='running'");
        const reports = db.run("UPDATE reports SET state='interrupted' WHERE state='running'");
        const unknown = db.run("UPDATE outbox SET state='unknown' WHERE state='sending'");
        if (interrupted.changes)
          this.notify("上次处理消息时服务中断了。为避免重复操作，我没有自动重做，请核对后再继续。");
        if (unknown.changes) this.notify("上次有回复未能确认送达。可以向我询问上次的结果。");
        if (reports.changes)
          this.notify(
            "上次汇报任务或定时检查时服务中断了。请用 /tasks 或 /schedules 核对后续安排。",
          );
      })();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get offset() {
    return this.db.query<{ offset: number }, []>("SELECT offset FROM channel").get()?.offset ?? 0;
  }

  accept(updates: Update[], now = Date.now(), tasks?: TaskControls) {
    return this.db.transaction(() => {
      let stop = false;
      let offset = this.offset;
      for (const { update_id: id, message: m } of updates) {
        if (id < offset) continue;
        offset = id + 1;
        if (
          m?.chat.type !== "private" ||
          m.chat.id !== this.owner ||
          m.from?.id !== this.owner ||
          m.from.is_bot
        )
          continue;
        const text = m.text?.trim();
        if (!text) {
          this.notify("目前只支持文字私聊。");
        } else if (text === "/schedules") {
          this.notify(this.schedules.list());
        } else if (/^\/unschedule [1-9]\d*$/.test(text)) {
          this.notify(this.schedules.cancel(Number(text.split(" ")[1])));
        } else if (text === "/tasks" && tasks) {
          this.notify(tasks.summary());
        } else if (/^\/cancel \d+$/.test(text) && tasks) {
          this.notify(tasks.cancel(Number(text.slice(8))));
        } else if (text === "/stop" || text === "/cancel") {
          stop = true;
          this.db.run("DELETE FROM inbox WHERE state IN ('pending','running')");
          this.db.run("UPDATE reports SET state='interrupted' WHERE state='running'");
          this.notify(
            "已清空待处理消息并请求停止主会话。后台任务请用 /tasks 查看、/cancel 编号 停止。",
          );
        } else if (text === "/status") {
          const state = this.db
            .query<{ state: string }, []>(
              `SELECT state FROM inbox WHERE state IN ('pending','running')
               UNION ALL SELECT state FROM reports WHERE state='running'
               ORDER BY state DESC LIMIT 1`,
            )
            .get()?.state;
          this.notify(
            state === "running"
              ? "正在处理。"
              : state === "pending"
                ? "消息等待处理中。"
                : "当前空闲。",
          );
        } else if (text === "/start" || text === "/help") {
          this.notify(
            "我是 pia。可以让我记住偏好、后台调研，或说「十分钟后提醒我喝水」。\n\n/status 查看主会话\n/stop 停止主会话\n/tasks 查看后台任务\n/cancel 3 取消任务 #3\n/schedules 查看定时安排\n/unschedule 2 取消定时安排 #2",
          );
        } else {
          const ref = m.reply_to_message ? `，回复 #${m.reply_to_message.message_id}` : "";
          this.db.run("INSERT INTO inbox VALUES (?, ?, ?, 'pending')", [
            id,
            `[#${m.message_id}${ref}] ${text}`,
            now,
          ]);
        }
      }
      this.db.run("UPDATE channel SET offset=?", [offset]);
      return stop;
    })();
  }

  nextBatch(now = Date.now()) {
    const rows = this.db
      .query<Input, []>("SELECT * FROM inbox WHERE state='pending' ORDER BY id LIMIT 16")
      .all();
    const first = rows[0];
    if (!first) return;
    const delay = batchDelay(first.received, rows.at(-1)?.received ?? first.received, now);
    if (delay > 0) return { delay };
    const last = rows.at(-1) ?? first;
    this.db.run("UPDATE inbox SET state='running' WHERE state='pending' AND id<=?", [last.id]);
    return { id: first.id, text: rows.map((row) => row.body).join("\n\n") };
  }

  finish(id: number, text: string) {
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM inbox WHERE id=? AND state='running'").get(id)) return;
      this.db.run("DELETE FROM inbox WHERE state='running'");
      this.notify(text);
    })();
  }

  report(taskId: number, body: string) {
    this.db.run("INSERT INTO reports(taskId,body,state) VALUES (?,?,'pending')", [taskId, body]);
  }

  claimReports() {
    return this.db
      .query<Report, []>(`UPDATE reports SET state='running'
      WHERE id IN (SELECT id FROM reports WHERE state='pending'
        AND (taskId<0)=(SELECT taskId<0 FROM reports WHERE state='pending' ORDER BY id LIMIT 1)
        ORDER BY id LIMIT 8)
      RETURNING id,taskId,body`)
      .all()
      .sort((a, b) => a.id - b.id);
  }

  finishReports(reply: string) {
    this.db.transaction(() => {
      const { changes } = this.db.run("DELETE FROM reports WHERE state='running'");
      if (changes && reply) this.notify(reply);
    })();
  }

  notify(text: string) {
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 4000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
      const chunk = text.slice(start, end);
      if (chunk.trim())
        this.db.run("INSERT INTO outbox(body,state) VALUES (?, 'pending')", [chunk]);
      start = end;
    }
  }

  nextOutput() {
    return this.db
      .query<Output, []>(
        `UPDATE outbox SET state='sending' WHERE id=(
        SELECT id FROM outbox WHERE state='pending' ORDER BY id LIMIT 1
      ) RETURNING id,body`,
      )
      .get();
  }

  delivery(id: number, state: "sent" | "pending" | "unknown" | "failed") {
    if (state === "sent") this.db.run("DELETE FROM outbox WHERE id=?", [id]);
    else this.db.run("UPDATE outbox SET state=? WHERE id=?", [state, id]);
  }

  close() {
    this.db.close();
  }
}
