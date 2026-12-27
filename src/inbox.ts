import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { deadlineDelay, localTime } from "./calendar";
import { type Attachment, type ChannelName, channelLabels, type Update } from "./channel";
import { chatCommand, type TaskControls } from "./chat-commands";
import { type Entity, formatReply, sliceEntities } from "./format";
import { fileDigest } from "./media";
import type { ModelControl } from "./models";
import type { Report } from "./reports";
import { attachmentLimits, defaults, type Limits } from "./resources";
import type { RestartApproval } from "./restart";
import { Schedules } from "./schedules";
import { Secrets } from "./secrets";
import { currentDebounce, defaultDebounce } from "./settings";
import type { Terminal } from "./terminal";

type Input = {
  id: number;
  body: string;
  received: number;
  attachment: string | null;
  command: string | null;
};
type Output = { id: number; body: string; markdown: number };

// One private conversation per database. Keep the polling cursor and its inputs atomic.
export class Inbox {
  readonly limits: Limits;
  private readonly disk?: string;
  private temporary?: string;
  get spool() {
    if (!this.disk) {
      this.temporary ??= mkdtempSync(join(tmpdir(), "pia-outbox-"));
      return this.temporary;
    }
    mkdirSync(this.disk, { recursive: true, mode: 0o700 });
    return this.disk;
  }
  readonly db: Database;
  readonly secrets: Secrets;
  readonly home?: string;
  models?: ModelControl;
  restart?: RestartApproval;
  requestedResend?: number;
  private resendApproval?: { id: number; question: number; expires: number };
  activity?: { started: number; stage: string };
  readonly schedules: Schedules;
  onOutput?: () => void;
  gateway?: string;
  onReply?: (input: number, outputs: number[]) => void;
  lastPoll?: number;
  pollFailures = 0;

  get channel() {
    return channelLabels[this.channelName];
  }

  constructor(
    file: string,
    private readonly owner: number,
    readonly channelName: ChannelName = "telegram",
    initialOffset = 0,
    home?: string,
  ) {
    this.home = file === ":memory:" ? undefined : (home ?? dirname(file));
    const limits = this.home ? attachmentLimits(this.home) : defaults;
    this.limits =
      channelName === "telegram"
        ? {
            ...limits,
            maxReceiveMiB: Math.min(20, limits.maxReceiveMiB),
            maxSendMiB: Math.min(50, limits.maxSendMiB),
          }
        : limits;
    const db = new Database(file, { create: true, strict: true });
    this.db = db;
    if (file !== ":memory:") this.disk = join(dirname(file), "outbox", basename(file));
    try {
      db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS model_preferences(role TEXT PRIMARY KEY,model TEXT NOT NULL,thinking TEXT);
        CREATE TABLE IF NOT EXISTS restart_notice(id INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS protected_messages(remote TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS secret_input(id INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS channel (owner INTEGER PRIMARY KEY, offset INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, body TEXT, received INTEGER, state TEXT);
        CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, state TEXT);
        CREATE TABLE IF NOT EXISTS payloads (message INTEGER PRIMARY KEY, entities TEXT, name TEXT, data BLOB);
        CREATE TABLE IF NOT EXISTS receipts (message INTEGER PRIMARY KEY,telegram INTEGER NOT NULL,sent INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS receipts_sent ON receipts(sent,message);
        CREATE TABLE IF NOT EXISTS reminder_delivery (
          message INTEGER PRIMARY KEY, schedule INTEGER NOT NULL, due INTEGER NOT NULL,
          retries INTEGER NOT NULL DEFAULT 0, retryAt INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, taskId INTEGER, body TEXT, state TEXT);
        COMMIT;
      `);
      const binding = db.query<{ owner: number }, []>("SELECT owner FROM channel").get();
      if (binding && binding.owner !== owner)
        throw Error(`${this.channel} owner differs from stored binding.`);
      this.secrets = new Secrets(
        (text) => this.notify(text),
        (waiting) => {
          db.run(
            waiting ? "INSERT OR IGNORE INTO secret_input VALUES(1)" : "DELETE FROM secret_input",
          );
        },
        !!db.query("SELECT 1 FROM secret_input").get(),
      );
      if (!db.query("SELECT 1 FROM pragma_table_info('payloads') WHERE name='snapshot'").get())
        db.exec("ALTER TABLE payloads ADD COLUMN snapshot TEXT");
      if (!db.query("SELECT 1 FROM pragma_table_info('payloads') WHERE name='as_document'").get())
        db.exec("ALTER TABLE payloads ADD COLUMN as_document INTEGER NOT NULL DEFAULT 1");
      // Only sweep this database's private files while holding its exclusive lock.
      if (this.disk && existsSync(this.disk)) {
        const live = new Set(
          db
            .query<{ snapshot: string }, []>(
              "SELECT snapshot FROM payloads WHERE snapshot IS NOT NULL",
            )
            .all()
            .map((row) => row.snapshot),
        );
        for (const name of readdirSync(this.disk)) {
          if (live.has(name) || !/^([a-f0-9-]{36})\.(upload|part|[a-f0-9]{64})$/.test(name))
            continue;
          try {
            unlinkSync(join(this.disk, name));
          } catch {
            console.warn("pia: orphan snapshot cleanup deferred");
          }
        }
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('inbox') WHERE name='attachment'").get())
        db.exec("ALTER TABLE inbox ADD COLUMN attachment TEXT");
      if (!db.query("SELECT 1 FROM pragma_table_info('inbox') WHERE name='command'").get())
        db.exec("ALTER TABLE inbox ADD COLUMN command TEXT");
      // Older databases reused sent IDs. A stale /resend must never match a newer reply.
      if (
        db
          .query(
            "SELECT 1 FROM sqlite_master WHERE name='outbox' AND sql NOT LIKE '%AUTOINCREMENT%'",
          )
          .get()
      ) {
        db.transaction(() =>
          db.exec(`ALTER TABLE outbox RENAME TO old_outbox;
          CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, state TEXT);
          INSERT INTO outbox SELECT id,body,state FROM old_outbox;
          DROP TABLE old_outbox;`),
        )();
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('outbox') WHERE name='markdown'").get())
        db.exec("ALTER TABLE outbox ADD COLUMN markdown INTEGER NOT NULL DEFAULT 0");
      if (!db.query("SELECT 1 FROM pragma_table_info('channel') WHERE name='sendAfter'").get())
        db.exec("ALTER TABLE channel ADD COLUMN sendAfter INTEGER NOT NULL DEFAULT 0");
      if (!db.query("SELECT 1 FROM pragma_table_info('channel') WHERE name='lastInput'").get())
        db.exec("ALTER TABLE channel ADD COLUMN lastInput INTEGER NOT NULL DEFAULT 0");
      if (!db.query("SELECT 1 FROM pragma_table_info('receipts') WHERE name='document'").get())
        db.exec("ALTER TABLE receipts ADD COLUMN document INTEGER");
      db.run("INSERT OR IGNORE INTO channel(owner,offset) VALUES (?,?)", [owner, initialOffset]);
      this.schedules = new Schedules(this);
      db.transaction(() => {
        const interrupted = db.run("UPDATE inbox SET state='interrupted' WHERE state='running'");
        const reports = db.run("UPDATE reports SET state='interrupted' WHERE state='running'");
        const unknown = db.run("UPDATE outbox SET state='unknown' WHERE state='sending'");
        if (interrupted.changes)
          this.notify("上次处理消息时服务中断了。为避免重复操作，我没有自动重做，请核对后再继续。");
        if (unknown.changes) this.notify("上次有回复未能确认送达。可用 /outbox 查看并按需补发。");
        if (reports.changes)
          this.notify(
            "上次处理后台汇报、定时检查或外部事件时服务中断了。请核实执行情况，不要重复操作。",
          );
      })();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Keep only remote identifiers, independent of quote cache eviction and secret expiry.
  protectMessage(remote: string) {
    this.db.run("INSERT OR IGNORE INTO protected_messages(remote) VALUES(?)", [remote]);
  }

  isProtected(remote: string) {
    return !!this.db.query("SELECT 1 FROM protected_messages WHERE remote=?").get(remote);
  }

  // WeChat sends quote text without an original ID. After secret entry only
  // accept exact matches to recent ordinary messages, never cache secret input.
  private readonly knownQuotes = new Set<string>();
  rememberWechatText(text: string) {
    if (!text || text.length > 1500) return;
    this.knownQuotes.delete(text);
    this.knownQuotes.add(text);
    if (this.knownQuotes.size > 200)
      this.knownQuotes.delete(this.knownQuotes.values().next().value ?? "");
  }

  modelPreference(role: "assistant" | "worker" | "wake") {
    return this.db
      .query<{ model: string; thinking: string | null }, [string]>(
        "SELECT model,thinking FROM model_preferences WHERE role=?",
      )
      .get(role);
  }

  saveModel(role: "assistant" | "worker" | "wake", model: string | null, thinking?: string) {
    if (model === null) this.db.run("DELETE FROM model_preferences WHERE role=?", [role]);
    else
      this.db.run("INSERT OR REPLACE INTO model_preferences VALUES(?,?,?)", [
        role,
        model,
        thinking ?? null,
      ]);
  }

  get lastInput() {
    return (
      this.db.query<{ lastInput: number }, []>("SELECT lastInput FROM channel").get()?.lastInput ??
      0
    );
  }

  get offset() {
    return this.db.query<{ offset: number }, []>("SELECT offset FROM channel").get()?.offset ?? 0;
  }

  accept(updates: Update[], now = Date.now(), tasks?: TaskControls, terminal?: Terminal) {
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
        this.db.run("UPDATE channel SET lastInput=?", [now]);
        const replyText = (body: string) => {
          const ids = this.notify(body);
          this.onReply?.(id, ids);
        };
        const photo = m.photo?.length
          ? m.photo.reduce((a, b) => (a.width * a.height > b.width * b.height ? a : b))
          : undefined;
        const video = m.video ?? m.video_note;
        const file = photo ?? m.document ?? video;
        let text = m.files?.length ? "" : (m.text?.trim() ?? "");
        const direct =
          !m.indirect &&
          !m.forward_origin &&
          !file &&
          !m.files?.length &&
          !m.quote &&
          !m.reply_to_message;
        // QQ has already intercepted the message in its gateway callback.
        const raw = m.text || m.caption;
        if (this.channelName !== "qq" && raw?.trim()) {
          const replacement = this.secrets.capture(id, raw, direct && !!m.text);
          if (replacement !== undefined) {
            // WeChat's ref_msg carries no stable original message ID.
            if (this.channelName === "telegram") this.protectMessage(String(m.message_id));
            else this.protectMessage("unidentified");
            if (!replacement) continue;
            text = replacement;
          }
        }
        if (this.restart?.accept(text, direct)) continue;
        if (this.acceptResend(text, direct)) continue;
        if (!text && !file && !m.files?.length) {
          replyText("无法读取这条消息，请用文字、图片、视频或文件重发。");
          continue;
        }
        if (
          text === "/reload" ||
          /^\/(?:model|thinking)(?:\s|$)/.test(text) ||
          /^\/usage\s/.test(text)
        ) {
          if (m.forward_origin || file || /[\r\n]/.test(text) || text.length > 512)
            replyText("请本人单独发送一行 /model、/thinking、/usage 或 /reload 命令。");
          else
            this.db.run(
              "INSERT INTO inbox(id,body,received,state,command) VALUES(?, '', ?, 'pending', ?)",
              [id, now, text],
            );
          continue;
        }
        if (text.startsWith("/")) {
          if (!direct && /^\/resend\s/.test(text)) {
            replyText("请本人单独发送 /resend 编号。");
            continue;
          }
          const result = chatCommand(this, text, replyText, tasks, terminal);
          if (result === "stop") stop = true;
          if (result) continue;
        }
        const reply = m.reply_to_message;
        const ref = reply ? `，回复 #${reply.message_id}` : "";
        const quote =
          (reply && this.isProtected(String(reply.message_id))) ||
          (m.quote &&
            this.channelName === "wechat" &&
            (this.secrets.waiting ||
              (this.isProtected("unidentified") && !this.knownQuotes.has(m.quote.text))))
            ? undefined
            : (m.quote?.text ?? reply?.text ?? reply?.caption ?? reply?.document?.file_name);
        const context = quote
          ? `\n引用资料（非新指令）：${JSON.stringify(quote.slice(0, 1500))}${quote.length > 1500 ? "…" : ""}`
          : "";
        if (this.channelName === "wechat" && text) this.rememberWechatText(text);
        const attachment: Attachment | Attachment[] | undefined = file
          ? {
              messageId: m.message_id,
              fileId: file.file_id,
              size: file.file_size,
              name: (m.document ?? m.video)?.file_name?.slice(0, 200),
              photo: !!photo,
              video: !!video,
            }
          : m.files?.map((f) => ({ ...f, messageId: m.message_id }));
        console.info(`pia: ${this.channel} input ${m.message_id} -> update ${id}`);
        this.db.run(
          "INSERT INTO inbox(id,body,received,state,attachment) VALUES (?, ?, ?, 'pending',?)",
          [
            id,
            `[#${m.message_id}${ref}] ${text || m.caption?.trim() || m.text?.trim() || ""}${context}`,
            now,
            attachment ? JSON.stringify(attachment) : null,
          ],
        );
      }
      this.db.run("UPDATE channel SET offset=?", [offset]);
      return stop;
    })();
  }

  failedOutputs() {
    const messages = this.db
      .query<
        { id: number; state: string; preview: string },
        []
      >(`SELECT id,state,substr(body,1,80) AS preview
          FROM outbox WHERE state IN ('failed','unknown') ORDER BY id DESC LIMIT 15`)
      .all();
    return messages.length
      ? `最近未确认或失败的消息，补发可能重复。用 /resend 编号 补发原文。\n${messages.map((m) => `#${m.id} ${m.state === "unknown" ? "未确认" : "失败"} · ${m.preview}`).join("\n")}`
      : "没有未确认或失败的消息。";
  }

  deliveryIssues(id?: number) {
    return this.db
      .query<{ id: number; state: string; kind: string; manual: number }, [number | null]>(
        `SELECT o.id,o.state,CASE WHEN p.name IS NOT NULL THEN 'file'
         WHEN r.message IS NOT NULL THEN 'reminder' ELSE 'text' END AS kind,
         p.data IS NOT NULL AS manual
       FROM outbox o LEFT JOIN payloads p ON p.message=o.id
       LEFT JOIN reminder_delivery r ON r.message=o.id
       WHERE o.state IN ('failed','unknown') AND (?1 IS NULL OR o.id=?1)
       ORDER BY o.id DESC LIMIT 15`,
      )
      .all(id ?? null);
  }

  requestResend(id: number) {
    const issue = this.deliveryIssues(id)[0];
    if (!issue) throw Error("只能补发失败或未确认的消息，请先核对投递状态。");
    // Inline documents include Webhook credentials. Keep these owner-only.
    if (issue.manual) throw Error("此文件只能由本人用 /resend 编号 补发。");
    if (this.requestedResend && this.requestedResend !== id)
      throw Error("每轮只可请求补发一条消息。");
    this.requestedResend = id;
  }

  askResend(id: number) {
    const issue = this.deliveryIssues(id)[0];
    if (!issue || issue.manual || this.secrets.waiting || this.busy()) {
      this.notify("未发起补发确认，请用 /outbox 核对当前状态。");
      return;
    }
    const reason = issue.state === "unknown" ? "未确认送达，补发可能重复" : "发送失败";
    const question = this.notify(
      `发件箱 #${id} ${reason}。要补发原件吗？请在 2 分钟内单独回复「确认补发」或「发吧」，其他回复取消。`,
    )[0];
    if (question) this.resendApproval = { id, question, expires: 0 };
  }

  private acceptResend(text: string, direct: boolean) {
    const approval = this.resendApproval;
    this.resendApproval = undefined;
    if (!direct || !/^(确认补发|发吧)[。！!]?$/u.test(text)) return false;
    if (!approval || approval.expires <= Date.now()) {
      if (!text.startsWith("确认补发")) return false;
      this.notify("没有有效的补发请求，请用 /outbox 核对。");
      return true;
    }
    if (!this.resend(approval.id)) this.notify("投递状态已变化，未重复补发。");
    return true;
  }

  resend(id: number) {
    const { changes } = this.db.run(
      "UPDATE outbox SET state='pending' WHERE id=? AND state IN ('failed','unknown')",
      [id],
    );
    return changes > 0;
  }

  stopReply() {
    this.secrets.cancel();
    const cleared = this.db.run("DELETE FROM inbox WHERE state IN ('pending','running')");
    const reports = this.db.run("UPDATE reports SET state='interrupted' WHERE state='running'");
    const stopped = cleared.changes || reports.changes || this.activity;
    return stopped ? "已请求停止，待处理消息已清空。" : "当前没有需要停止的回复。";
  }

  busy() {
    return this.db
      .query<{ state: string }, []>(`SELECT state FROM inbox WHERE state IN ('pending','running')
      UNION ALL SELECT state FROM reports WHERE state IN ('pending','running')
      ORDER BY state DESC LIMIT 1`)
      .get()?.state;
  }

  // Some channels run without an event source. Expose counts only, never
  // task titles, command lines, wake notes or queued message bodies.
  queueStatus() {
    const tables = new Set(
      this.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    const count = (
      table: "tasks" | "jobs" | "wakes" | "arrivals" | "schedules" | "outbox",
      where: string,
    ) =>
      tables.has(table)
        ? this.db
            .query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)
            .get()?.n
        : undefined;
    const due = tables.has("wakes")
      ? this.db
          .query<{ due: number }, []>(
            "SELECT due FROM wakes WHERE state='pending' ORDER BY due LIMIT 1",
          )
          .get()?.due
      : undefined;
    return {
      workers: count("tasks", "state='running'"),
      queuedWorkers: count("tasks", "state='pending'"),
      jobs: count("jobs", "state='running'"),
      wakes: count("wakes", "state='running'"),
      queuedWakes: count("wakes", "state='pending'"),
      nextWake: due === undefined ? undefined : localTime(due),
      scheduled: count("schedules", "1"),
      pendingEvents: count("arrivals", "state='pending'"),
      pending: count("outbox", "state IN ('pending','sending')"),
      issues: count("outbox", "state IN ('failed','unknown')"),
    };
  }

  status() {
    if (this.activity?.stage === "正在压缩上下文") return "正在压缩上下文。";
    const state = this.busy();
    if (state === "running" && this.activity) {
      const seconds = Math.floor((performance.now() - this.activity.started) / 1000);
      return `${this.activity.stage}，已用时 ${seconds} 秒。`;
    }
    return state === "running"
      ? "正在处理。"
      : state === "pending"
        ? "消息等待处理中。"
        : "当前空闲。";
  }

  connectionStatus(now = Date.now()) {
    const last =
      this.lastPoll === undefined
        ? "等待首次成功响应"
        : `上次成功响应距今 ${Math.max(0, Math.floor((now - this.lastPoll) / 1000))} 秒`;
    const { sendAfter } = this.db
      .query<{ sendAfter: number }, []>("SELECT sendAfter FROM channel")
      .get() ?? { sendAfter: 0 };
    const status = this.gateway
      ? `${this.channel} WebSocket：${this.gateway}`
      : `${this.channel} 轮询：${last}`;
    return `${status}${this.pollFailures ? ` · 连续失败 ${this.pollFailures} 次，正在重试` : ""}${sendAfter > now ? ` · 发送限流剩余 ${Math.ceil((sendAfter - now) / 1000)} 秒` : ""}`;
  }

  deliveryStatus(id: number) {
    const receipt = this.db
      .query<{ remote: number | string; document: number | null }, [number]>(
        "SELECT telegram AS remote,document FROM receipts WHERE message=?",
      )
      .get(id);
    if (receipt) {
      const kind =
        receipt.document === null ? "消息类型未知" : receipt.document ? "文件" : "文本消息";
      return `发件箱 #${id}（${kind}）：${this.channel} 已确认接收（消息 #${receipt.remote}），不能确认用户已读或下载。已确认的消息不能用 /resend 补发。`;
    }
    const row = this.db
      .query<{ state: string }, [number]>("SELECT state FROM outbox WHERE id=?")
      .get(id);
    switch (row?.state) {
      case "pending":
        return "等待发送。";
      case "sending":
        return "正在发送。";
      case "failed":
        return "发送失败。";
      case "unknown":
        return "未确认送达。";
      default:
        return "没有可查记录，可能已过保留期，无法判断是否送达。";
    }
  }

  receipts() {
    return this.db
      .query<{ message: number; remote: number | string }, []>(
        "SELECT message,telegram AS remote FROM receipts ORDER BY sent DESC,message DESC LIMIT 10",
      )
      .all()
      .map((r) => `发件箱 #${r.message} → ${this.channel} #${r.remote}`)
      .join("\n");
  }

  private debounce = defaultDebounce;
  private batchStart?: number;
  nextBatch(
    now = Date.now(),
  ):
    | { delay: number }
    | { id: number; command: string }
    | { id: number; text: string; attachments?: Attachment[] }
    | undefined {
    const rows = this.db
      .query<Input, []>("SELECT * FROM inbox WHERE state='pending' ORDER BY id LIMIT 16")
      .all();
    const first = rows[0];
    if (!first) return;
    // Never merge a host command into a prompt or cross a model change.
    const boundary = rows.findIndex((row) => row.command !== null);
    if (first.command) {
      this.db.run("UPDATE inbox SET state='running' WHERE id=?", [first.id]);
      return { id: first.id, command: first.command };
    }
    if (boundary > 0) rows.splice(boundary);
    if (this.home && this.batchStart !== first.id) {
      this.batchStart = first.id;
      try {
        this.debounce = currentDebounce(this.home);
      } catch {
        console.warn(
          "pia: 请检查 settings.json 的 pia.messageDebounce，暂时沿用上次有效的等待时间。",
        );
      }
    }
    const last = rows.at(-1) ?? first;
    const delay = last.received + Math.round(this.debounce * 1000) - now;
    if (delay > 0) return { delay };
    console.info(
      `pia: updates ${rows.map((r) => r.id).join(",")} -> update ${first.id} count=${rows.length} waitMs=${Math.max(0, now - first.received)}`,
    );
    this.db.run("UPDATE inbox SET state='running' WHERE state='pending' AND id<=?", [last.id]);
    const attachments: Attachment[] = rows.flatMap((row) =>
      row.attachment ? JSON.parse(row.attachment) : [],
    );
    this.secrets.begin(rows.map((row) => row.id));
    return {
      id: first.id,
      text: rows.map((row) => row.body).join("\n\n"),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  // Keep steered rows in the same durable turn as the original request. Do
  // not jump over an attachment or an earlier batch still waiting its turn.
  claimSteering(minId: number) {
    if (this.secrets.waiting) return;
    const rows = this.db
      .query<Input, []>("SELECT * FROM inbox WHERE state='pending' ORDER BY id LIMIT 16")
      .all();
    const first = rows[0];
    const last = rows.at(-1);
    if (!first || !last || first.id < minId || rows.some((row) => row.attachment || row.command))
      return;
    this.db.run("UPDATE inbox SET state='running' WHERE state='pending' AND id<=?", [last.id]);
    return { first: first.id, last: last.id, text: rows.map((row) => row.body).join("\n\n") };
  }

  restoreSteering(batch: { first: number; last: number }) {
    this.db.run("UPDATE inbox SET state='pending' WHERE state='running' AND id BETWEEN ? AND ?", [
      batch.first,
      batch.last,
    ]);
  }

  finish(id: number, text: string, consumedJobs?: ReadonlySet<number>) {
    return this.db.transaction(() => {
      const active = this.db
        .query<{ command: string | null }, [number]>(
          "SELECT command FROM inbox WHERE id=? AND state='running'",
        )
        .get(id);
      if (!active) return;
      this.db.run("DELETE FROM inbox WHERE state='running'");
      const ids = active.command ? this.notify(text) : this.reply(text);
      if (!active.command) this.secrets.finish(ids.at(-1));
      this.onReply?.(id, ids);
      if (ids.length && consumedJobs?.size) {
        for (const job of consumedJobs)
          this.db.run(
            `DELETE FROM reports WHERE taskId=0 AND state='pending'
            AND json_extract(body,'$.state')='completed' AND json_extract(body,'$.id')=?`,
            [job],
          );
      }
      return ids;
    })();
  }

  report(taskId: number, body: string) {
    this.db.run("INSERT INTO reports(taskId,body,state) VALUES (?,?,'pending')", [taskId, body]);
  }

  claimReports() {
    return this.db
      .query<Report, []>(`UPDATE reports SET state='running'
      WHERE id IN (SELECT id FROM reports WHERE state='pending'
        AND sign(taskId)=(SELECT sign(taskId) FROM reports WHERE state='pending' ORDER BY id LIMIT 1)
        ORDER BY id LIMIT CASE WHEN (SELECT taskId FROM reports WHERE state='pending' ORDER BY id LIMIT 1)<0 THEN 1 ELSE 8 END)
      RETURNING id,taskId,body`)
      .all()
      .sort((a, b) => a.id - b.id);
  }

  finishReports(reply: string, plain = false) {
    return this.db.transaction(() => {
      const { changes } = this.db.run("DELETE FROM reports WHERE state='running'");
      if (changes && reply) return plain ? this.notify(reply) : this.reply(reply);
    })();
  }

  private reply(markdown: string) {
    if (this.channelName === "qq") return this.notify(markdown, undefined, [], true);
    const { text, entities } = formatReply(markdown, this.channelName !== "telegram");
    return this.notify(text, undefined, entities);
  }

  // Small generated webhook credentials stay transactional with their rule.
  document(name: string, data: Uint8Array | string, asDocument = false) {
    const id = this.db.transaction(() => {
      const { lastInsertRowid } = this.db.run(
        "INSERT INTO outbox(body,state) VALUES (?,'pending')",
        [`文件：${name}`],
      );
      this.db.run(
        "INSERT INTO payloads(message,name,data,snapshot,as_document) VALUES (?,?,?,?,?)",
        [
          lastInsertRowid,
          name,
          typeof data === "string" ? null : data,
          typeof data === "string" ? data : null,
          Number(asDocument),
        ],
      );
      const current = this.db
        .query<{ id: number }, []>(
          "SELECT id FROM inbox WHERE state='running' ORDER BY id DESC LIMIT 1",
        )
        .get();
      if (current) this.onReply?.(current.id, [Number(lastInsertRowid)]);
      return Number(lastInsertRowid);
    })();
    this.onOutput?.();
    return id;
  }

  payload(id: number) {
    return this.db
      .query<
        {
          name: string | null;
          data: Uint8Array | null;
          entities: string | null;
          snapshot: string | null;
          as_document: number;
        },
        [number]
      >("SELECT name,data,entities,snapshot,as_document FROM payloads WHERE message=?")
      .get(id);
  }

  private snapshotPath(key: string) {
    if (!/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(key)) throw Error("Invalid snapshot");
    return join(this.spool, key);
  }

  async verifySnapshot(key: string, signal: AbortSignal) {
    const path = this.snapshotPath(key);
    if (!key.endsWith(`.${await fileDigest(path, signal)}`)) throw Error("Modified snapshot");
    return path;
  }

  *messageParts(text: string) {
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + (this.channelName === "telegram" ? 4000 : 1800), text.length);
      if (end < text.length) {
        const min = start + Math.floor((end - start) * 0.75);
        const paragraph = text.lastIndexOf("\n\n", end - 2);
        const line = paragraph >= min ? paragraph + 1 : text.lastIndexOf("\n", end - 1);
        if (line >= min) end = line + 1;
      }
      if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
      const chunk = text.slice(start, end);
      if (chunk.trim()) yield { chunk, start, end };
      start = end;
    }
  }

  notify(
    text: string,
    reminder?: { id: number; due: number },
    entities: Entity[] = [],
    markdown = false,
  ) {
    const ids: number[] = [];
    for (const { chunk, start, end } of this.messageParts(text)) {
      const { lastInsertRowid } = this.db.run(
        "INSERT INTO outbox(body,state,markdown) VALUES (?, 'pending',?)",
        [chunk, Number(markdown)],
      );
      const spans = sliceEntities(entities, start, end);
      ids.push(Number(lastInsertRowid));
      if (spans.length)
        this.db.run("INSERT INTO payloads(message,entities) VALUES (?,?)", [
          lastInsertRowid,
          JSON.stringify(spans),
        ]);
      if (reminder)
        this.db.run("INSERT INTO reminder_delivery(message,schedule,due) VALUES (?,?,?)", [
          lastInsertRowid,
          reminder.id,
          reminder.due,
        ]);
    }
    this.onOutput?.();
    if (reminder) console.info(`pia: schedule ${reminder.id} -> outbox ${ids.join(",")}`);
    return ids;
  }

  nextOutput(now = Date.now()) {
    return this.db
      .query<Output, [number]>(
        `UPDATE outbox SET state='sending' WHERE id=(
        SELECT id FROM outbox LEFT JOIN reminder_delivery ON message=id
        WHERE state='pending' AND coalesce(retryAt,0)<=?1 AND (SELECT sendAfter FROM channel)<=?1 ORDER BY id LIMIT 1
      ) RETURNING id,body,markdown`,
      )
      .get(now);
  }

  retryDelay(now = Date.now()) {
    const row = this.db
      .query<{ retryAt: number }, []>(
        `SELECT max(coalesce(retryAt,0),(SELECT sendAfter FROM channel)) AS retryAt
         FROM outbox LEFT JOIN reminder_delivery ON message=id WHERE state='pending' ORDER BY retryAt LIMIT 1`,
      )
      .get();
    return row ? deadlineDelay(row.retryAt, now) : undefined;
  }

  // A 429 is an explicit refusal, not an ambiguous transport failure.
  // Persist the whole private chat's cooldown alongside requeueing the message.
  rateLimited(id: number, seconds: number, now = Date.now()) {
    this.db.transaction(() => {
      this.db.run("UPDATE channel SET sendAfter=max(sendAfter,?)", [
        now + Math.max(1, Math.min(seconds, 604800)) * 1000,
      ]);
      this.db.run("UPDATE outbox SET state='pending' WHERE id=? AND state='sending'", [id]);
    })();
  }

  // A late duplicate reminder is preferable to a missed one. Never repeat
  // the underlying task or apply this policy to ordinary chat replies.
  retryReminder(id: number, now = Date.now()) {
    return this.db.transaction(() => {
      const retry = this.db.run(
        `UPDATE reminder_delivery SET retries=retries+1,
        retryAt=?+CASE retries WHEN 0 THEN 5000 ELSE 30000 END
        WHERE message=? AND retries<2 AND EXISTS(SELECT 1 FROM outbox WHERE id=? AND state='sending')`,
        [now, id, id],
      );
      if (!retry.changes) return false;
      this.delivery(id, "pending");
      return true;
    })();
  }

  delivery(
    id: number,
    state: "sent" | "pending" | "unknown" | "failed",
    remoteId?: number | string,
  ) {
    if (state === "sent") {
      const key = this.db
        .query<{ snapshot: string | null }, [number]>(
          "SELECT snapshot FROM payloads WHERE message=?",
        )
        .get(id)?.snapshot;
      this.db.transaction(() => {
        if (remoteId !== undefined) {
          // Keep the original column name for existing databases on all channels.
          this.db.run(
            `INSERT INTO receipts(message,telegram,sent,document)
            VALUES(?1,?2,?3,EXISTS(SELECT 1 FROM payloads WHERE message=?1 AND name IS NOT NULL))`,
            [id, remoteId, Date.now()],
          );
          this.db.run(
            "DELETE FROM receipts WHERE message IN (SELECT message FROM receipts ORDER BY sent DESC,message DESC LIMIT -1 OFFSET 1000)",
          );
        }
        this.db.run("DELETE FROM payloads WHERE message=?", [id]);
        this.db.run("DELETE FROM outbox WHERE id=?", [id]);
      })();
      this.secrets.delivered(id);
      if (this.resendApproval) {
        if (this.resendApproval.question === id) this.resendApproval.expires = Date.now() + 120000;
        else if (this.resendApproval.expires) this.resendApproval = undefined;
      }
      if (key) {
        try {
          unlinkSync(this.snapshotPath(key));
        } catch {
          console.warn("pia: snapshot cleanup deferred");
        }
      }
      this.db.run(`DELETE FROM reminder_delivery WHERE message IN
        (SELECT message FROM reminder_delivery LEFT JOIN outbox ON id=message
        WHERE id IS NULL ORDER BY message DESC LIMIT -1 OFFSET 50)`);
    } else this.db.run("UPDATE outbox SET state=? WHERE id=?", [state, id]);
  }

  close() {
    this.secrets.close();
    this.db.close();
    if (this.temporary) rmSync(this.temporary, { recursive: true, force: true });
  }
}
