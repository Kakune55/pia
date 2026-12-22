import { Database } from "bun:sqlite";
import type { Update } from "./telegram";

type Input = { id: number; body: string; received: number };
type Output = { id: number; body: string };

export function batchDelay(first: number, last: number, now: number) {
  return Math.max(0, Math.min(first + 8000, last + 5000) - now);
}

// One private conversation per database. Keep the polling cursor and its inputs atomic.
export class Inbox {
  private readonly db: Database;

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
        COMMIT;
      `);
      const binding = db.query<{ owner: number }, []>("SELECT owner FROM channel").get();
      if (binding && binding.owner !== owner)
        throw Error("Telegram owner differs from stored binding.");
      db.run("INSERT OR IGNORE INTO channel VALUES (?,0)", [owner]);
      db.transaction(() => {
        const interrupted = db.run("UPDATE inbox SET state='interrupted' WHERE state='running'");
        const unknown = db.run("UPDATE outbox SET state='unknown' WHERE state='sending'");
        if (interrupted.changes)
          this.notify("上次处理消息时服务中断了。为避免重复操作，我没有自动重做，请核对后再继续。");
        if (unknown.changes) this.notify("上次有回复未能确认送达。可以向我询问上次的结果。");
      })();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get offset() {
    return this.db.query<{ offset: number }, []>("SELECT offset FROM channel").get()?.offset ?? 0;
  }

  accept(updates: Update[], now = Date.now()) {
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
        } else if (text === "/stop" || text === "/cancel") {
          stop = true;
          this.db.run("DELETE FROM inbox WHERE state IN ('pending','running')");
          this.notify("已清空等待中的消息，并请求停止当前执行。");
        } else if (text === "/status") {
          const state = this.db
            .query<{ state: string }, []>(
              "SELECT state FROM inbox WHERE state IN ('pending','running') ORDER BY state DESC LIMIT 1",
            )
            .get()?.state;
          this.notify(
            state === "running"
              ? "正在处理。"
              : state === "pending"
                ? "消息等待处理中。"
                : "当前空闲。",
          );
        } else if (text === "/start") {
          this.notify("我是 pia。直接发消息就好。/status 查看状态，/stop 停止并清空等待中的消息。");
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

  private notify(text: string) {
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
