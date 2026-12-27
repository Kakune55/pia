import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAttachments, snapshotExport } from "../src/attachments";
import type { Update } from "../src/channel";
import { formatReply } from "../src/format";
import { Inbox } from "../src/inbox";
import { channelRead } from "../src/serve";
import { Telegram, TelegramError, telegramConfig } from "../src/telegram";
import { collect } from "./collect";

const owner = 7123456789;
let dir: string;
let file: string;
let inbox: Inbox;

function message(
  id: number,
  text: string,
  overrides: Partial<NonNullable<Update["message"]>> = {},
): Update {
  return {
    update_id: id,
    message: {
      message_id: id,
      chat: { id: owner, type: "private" },
      from: { id: owner, is_bot: false },
      text,
      ...overrides,
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pia-inbox-"));
  file = join(dir, "telegram.sqlite");
  inbox = new Inbox(file, owner);
});

afterEach(() => {
  inbox.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Telegram drafts drop partial control markers, previous messages and stopped turns", async () => {
  const drafts: string[] = [];
  const api = new Telegram("offline", async (_, opts) => {
    drafts.push(JSON.parse(String(opts.body)).text);
    return Response.json({ ok: true, result: true });
  });
  for (const text of [" [Sil", "[silent]", "<function=read>", "cancelled"]) {
    const turn = api.beginReply(owner);
    turn.delta?.(text);
    if (text === "cancelled") turn.finish([]);
  }
  const turn = api.beginReply(owner);
  turn.delta?.("outdated");
  turn.reset?.();
  turn.delta?.("new text");
  await Bun.sleep(800);
  turn.finish([1]);
  expect(drafts).toEqual(["new text"]);
});

test("Telegram voice messages still request a resend", () => {
  const update = message(1, "");
  if (!update.message) throw Error("missing message");
  Object.assign(update.message, { voice: { file_id: "voice" } });
  inbox.accept([update], 0);
  expect(inbox.nextOutput()?.body).toContain("重发");
  expect(inbox.busy()).toBeUndefined();
});

test("delivery accepts regular paths and rejects links and pia credentials", async () => {
  const cwd = join(dir, "workspace");
  mkdirSync(cwd);
  writeFileSync(join(dir, "report"), "report data");
  writeFileSync(join(dir, "auth.json"), "private");
  symlinkSync(dir, join(cwd, "alias"));
  const id = await snapshotExport(inbox, cwd, "../report");
  expect(await Bun.file(join(inbox.spool, inbox.payload(id)?.snapshot ?? "")).text()).toBe(
    "report data",
  );
  for (const path of ["../auth.json", "alias/auth.json", join(dir, "auth.json")])
    await expect(snapshotExport(inbox, cwd, path)).rejects.toThrow("凭据");
});

test("exports reject links; a retry uses the original bytes after restart", async () => {
  const out = join(dir, "exports");
  mkdirSync(out);
  const secret = join(dir, "private");
  writeFileSync(secret, "not public");
  symlinkSync(secret, join(out, "link"));
  linkSync(secret, join(out, "hard"));
  for (const name of ["../private", "link", "hard", ".hidden", "sub/file"])
    await expect(snapshotExport(inbox, dir, name)).rejects.toThrow();
  writeFileSync(join(out, "test.txt"), "original");
  const id = await snapshotExport(inbox, dir, "test.txt", undefined, true);
  writeFileSync(join(out, "test.txt"), "updated");
  inbox.nextOutput();
  inbox.delivery(id, "unknown");
  inbox.close();
  inbox = new Inbox(file, owner);
  inbox.accept([message(1, `/resend ${id}`)]);
  expect(inbox.nextOutput()?.id).toBe(id);
  expect(inbox.payload(id)?.data).toBeNull();
  expect(inbox.payload(id)?.as_document).toBe(1);
  const path = await inbox.verifySnapshot(
    inbox.payload(id)?.snapshot ?? "",
    new AbortController().signal,
  );
  expect(await Bun.file(path).text()).toBe("original");
  inbox.delivery(id, "sent");
  expect(await Bun.file(path).exists()).toBe(false);
  expect(inbox.payload(id)).toBeNull();
});

test("private snapshots survive interrupted delivery; orphan cleanup is channel scoped", async () => {
  const source = join(dir, "large.bin");
  const data = Buffer.alloc(512 * 1024 + 19, 42);
  data[data.length - 1] = 96;
  writeFileSync(source, data);
  await expect(snapshotExport(inbox, dir, source, AbortSignal.abort())).rejects.toThrow();
  expect(readdirSync(inbox.spool)).toEqual([]);
  const id = await snapshotExport(inbox, dir, source);
  const key = inbox.payload(id)?.snapshot;
  if (!key) throw Error("missing snapshot");
  const path = join(inbox.spool, key);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(data));
  for (const ext of ["part", "upload", "a".repeat(64)])
    writeFileSync(join(inbox.spool, `${crypto.randomUUID()}.${ext}`), "orphan");
  const other = new Inbox(join(dir, "other.sqlite"), owner);
  const otherPath = join(other.spool, `${crypto.randomUUID()}.part`);
  writeFileSync(otherPath, "in progress");
  other.close();
  inbox.nextOutput();
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(readdirSync(inbox.spool)).toEqual([key]);
  expect(await Bun.file(otherPath).text()).toBe("in progress");
  const signal = new AbortController().signal;
  expect(await inbox.verifySnapshot(key, signal)).toBe(path);
  writeFileSync(path, "modified");
  await expect(inbox.verifySnapshot(key, signal)).rejects.toThrow("Modified");
  rmSync(path);
  symlinkSync(source, path);
  await expect(inbox.verifySnapshot(key, signal)).rejects.toThrow();
  await expect(inbox.verifySnapshot("../large.bin", signal)).rejects.toThrow();
});

test("existing BLOB attachments remain deliverable after schema upgrade", () => {
  inbox.close();
  const old = new Database(file);
  old.exec(`ALTER TABLE payloads DROP COLUMN snapshot;
    INSERT INTO outbox(id,body,state) VALUES(77,'old','pending');
    INSERT INTO payloads(message,name,data) VALUES(77,'old.txt',x'616263');`);
  old.close();
  inbox = new Inbox(file, owner);
  expect(inbox.nextOutput()?.id).toBe(77);
  expect(Buffer.from(inbox.payload(77)?.data ?? []).toString()).toBe("abc");
  inbox.delivery(77, "sent", 44);
  expect(inbox.payload(77)).toBeNull();
});

test("streamed batches remove partial and completed files together on failure", async () => {
  const files = [1, 2].map((messageId) => ({ messageId, photo: false, fileId: String(messageId) }));
  await expect(
    prepareAttachments(
      {
        async *download(id) {
          yield Buffer.from("abc");
          if (id === "2") throw Error("incomplete");
        },
      },
      dir,
      files,
      false,
      new AbortController().signal,
    ),
  ).rejects.toThrow("incomplete");
  expect(readdirSync(join(dir, "uploads"))).toEqual([]);
});

test("Markdown formatting keeps UTF-16 ranges, preserves code and ignores raw HTML", () => {
  const { text, entities } = formatReply(
    "## 🐈 标题\n\n**重点** 和 `x < y` [资料](https://example.org)\n\n```ts\n**literal**\n```\n<b>raw</b>",
  );
  expect(entities.map((e) => [e.type, text.slice(e.offset, e.offset + e.length)])).toEqual([
    ["bold", "🐈 标题"],
    ["bold", "重点"],
    ["code", "x < y"],
    ["text_link", "资料"],
    ["pre", "**literal**"],
  ]);
  expect(text).toContain("<b>raw</b>");
  expect(entities[3]?.url).toBe("https://example.org");
  inbox.accept([message(1, "test")], 0);
  inbox.nextBatch(5000);
  inbox.finish(1, `**${"a".repeat(3999)}👍ok**`);
  expect(JSON.parse(inbox.payload(1)?.entities ?? "[]")[0]).toMatchObject({ length: 3999 });
  expect(JSON.parse(inbox.payload(2)?.entities ?? "[]")[0]).toMatchObject({ offset: 0, length: 4 });
});

test("QQ keeps Markdown while WeChat renders readable plain text; both split on paragraphs", () => {
  for (const channel of ["qq", "wechat"] as const) {
    const chat = new Inbox(":memory:", owner, channel);
    try {
      chat.accept([message(1, "example")], 0);
      chat.nextBatch();
      const source =
        "## 资料\n\n[来源](https://example.org)\n\n|任务|日期|\n|---|---|\n|复查|**周一**|\n\n`x_y`";
      chat.finish(1, source);
      const out = chat.nextOutput();
      if (channel === "qq") {
        expect(out).toMatchObject({ body: source, markdown: 1 });
      } else {
        expect(out?.body).toContain("【资料】");
        expect(out?.body).toContain("来源（https://example.org）");
        expect(out?.body).toContain("• 任务：复查 · 日期：周一");
        expect(out?.body).toContain("x_y");
      }
      expect(chat.payload(1)).toBeNull();
      const first = `${"a".repeat(1600)}\n\n`;
      chat.notify(first + "b".repeat(300));
      expect(chat.nextOutput()?.body).toBe(first);
      expect(chat.nextOutput()?.body).toBe("b".repeat(300));
    } finally {
      chat.close();
    }
  }
});

test("Telegram accepts video captions and video notes, and uploads MP4 or the original document", async () => {
  inbox.accept(
    [
      message(1, "", {
        video: { file_id: "v", file_name: "clip.mp4", file_size: 12 },
        caption: "看看这个",
      }),
      message(2, "", { video_note: { file_id: "note" } }),
    ],
    0,
  );
  const batch = inbox.nextBatch();
  if (!batch || !("text" in batch)) throw Error("missing video");
  expect(batch.text).toContain("看看这个");
  expect(batch.attachments).toMatchObject([
    { video: true, fileId: "v", name: "clip.mp4", size: 12 },
    { video: true, fileId: "note" },
  ]);
  const fields: string[] = [];
  const api = new Telegram("fake", async (url, opts) => {
    const form = await new Response(opts.body, { headers: opts.headers }).formData();
    const field = url.endsWith("/sendVideo") ? "video" : "document";
    fields.push(`${field}:${(form.get(field) as File).name}`);
    return Response.json({ ok: true, result: { message_id: 10 } });
  });
  const mp4 = Buffer.from("000000186674797069736f6d", "hex");
  await api.sendDocument(owner, "clip.MP4", mp4);
  await api.sendDocument(owner, "clip.mp4", mp4, undefined, 1, true);
  await api.sendDocument(owner, "fake.mp4", Buffer.from("plain"));
  await api.sendDocument(owner, "audio.m4a", mp4);
  expect(fields).toEqual([
    "video:clip.MP4",
    "document:clip.mp4",
    "document:fake.mp4",
    "document:audio.m4a",
  ]);
});

test("Telegram sends photos by content and preserves original files on request or rejection", async () => {
  const calls: string[] = [];
  const api = new Telegram("fake", async (url, opts) => {
    const form = await new Response(opts.body, { headers: opts.headers }).formData();
    const photo = url.endsWith("/sendPhoto");
    const file = form.get(photo ? "photo" : "document") as File;
    const header = Buffer.from(await file.slice(0, 3).bytes()).toString("hex");
    calls.push(`${url.split("/").pop()}:${header}:${file.size}`);
    if (photo && file.type === "image/jpeg") return Response.json({ ok: false, error_code: 400 });
    return Response.json({ ok: true, result: { message_id: 5 } });
  });
  const path = join(dir, "snapshot");
  writeFileSync(path, Buffer.from("89504e470d0a1a0a", "hex"));
  await api.sendDocument(owner, "a.png", path);
  await api.sendDocument(owner, "a.png", path, undefined, 1, true);
  await api.sendDocument(owner, "a.jpg", Buffer.from("ffd8ff", "hex"));
  const large = Buffer.alloc(10 * 1024 * 1024 + 1);
  large.write("ffd8ff", 0, "hex");
  await api.sendDocument(owner, "big.jpg", large);
  expect(calls).toEqual([
    "sendPhoto:89504e:8",
    "sendDocument:89504e:8",
    "sendPhoto:ffd8ff:3",
    "sendDocument:ffd8ff:3",
    `sendDocument:ffd8ff:${large.length}`,
  ]);
});

test("Telegram never resends a photo on an uncertain delivery", async () => {
  const calls: string[] = [];
  const api = new Telegram("fake", async (url) => {
    calls.push(url);
    throw Error("timeout");
  });
  await expect(
    api.sendDocument(owner, "a.jpg", Buffer.from("ffd8ff", "hex")),
  ).rejects.toMatchObject({ code: 0 });
  expect(calls).toEqual(["https://api.telegram.org/botfake/sendPhoto"]);
});

test("Bot API sends multipart documents and falls back to plain text only for rejected formatting", async () => {
  const requests: RequestInit[] = [];
  const api = new Telegram("42:fake", async (_, opts) => {
    requests.push(opts);
    if (requests.length === 2)
      return Response.json({ ok: false, error_code: 400 }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 5 } });
  });
  const snapshot = join(dir, "snapshot");
  writeFileSync(snapshot, "sample");
  await api.sendDocument(owner, "结果.txt", snapshot);
  const response = new Response(requests[0]?.body, { headers: requests[0]?.headers });
  const bytes = await response.bytes();
  expect(bytes.length).toBe(Number(response.headers.get("content-length")));
  const body = await new Response(bytes, { headers: response.headers }).formData();
  expect((body.get("document") as File).name).toBe("结果.txt");
  expect(body.get("chat_id")).toBe(String(owner));
  expect(await (body.get("document") as File).text()).toBe("sample");
  await api.send(owner, "ok", [{ type: "bold", offset: 0, length: 2 }]);
  expect(JSON.parse(String(requests[1]?.body)).entities).toHaveLength(1);
  expect(JSON.parse(String(requests[2]?.body)).entities).toBeUndefined();
});

test("steering never skips attachments and restores an unconsumed late correction", () => {
  inbox.accept([message(1, "work")], 0);
  inbox.nextBatch(5000);
  inbox.accept([message(2, "correction")], 5100);
  const batch = inbox.claimSteering(2);
  if (!batch) throw Error("missing steering");
  inbox.restoreSteering(batch);
  inbox.finish(1, "done");
  expect(inbox.nextBatch(11000)).toMatchObject({ text: "[#2] correction" });
  inbox.accept([message(3, "", { document: { file_id: "file" } }), message(4, "note")]);
  expect(inbox.claimSteering(3)).toBeUndefined();
  expect(inbox.claimSteering(4)).toBeUndefined();
});

test("calendar weekdays use the configured IANA zone across weekends and DST", () => {
  const plan = {
    kind: "reminder" as const,
    body: "morning",
    cron: "0 9 * * MON-FRI",
    timezone: "America/New_York",
  };
  const now = Date.parse("2026-03-06T13:59Z");
  inbox.schedules.create(plan, "cron", now);
  expect(inbox.schedules.delay(now)).toBe(60000);
  expect(inbox.schedules.fire(now + 59999)).toBe(false);
  expect(inbox.schedules.fire(now + 60000)).toBe(true);
  expect(inbox.nextOutput()?.body).toContain("morning");
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.schedules.fire(Date.parse("2026-03-09T12:59Z"))).toBe(false);
  expect(inbox.schedules.fire(Date.parse("2026-03-09T13:00Z"))).toBe(true);
  expect(inbox.schedules.list()).toContain("America/New_York");
  for (const args of [
    { everyMinutes: 5 },
    { afterSeconds: 1 },
    { timezone: "Bad/Zone" },
    { cron: "0 0 31 2 *" },
    { cron: "* * * * *" },
  ]) {
    expect(() => inbox.schedules.create({ ...plan, ...args }, "bad", now)).toThrow();
  }
});

test("rescheduling preserves the reminder on invalid input and fires only at the new time", () => {
  const { id } = inbox.schedules.create(
    { kind: "reminder", body: "tea", afterSeconds: 10, everyMinutes: 5 },
    "a",
    0,
  );
  expect(() => inbox.schedules.rescheduleReminder(id, { at: "invalid" }, 0)).toThrow();
  expect(inbox.schedules.delay(0)).toBe(10000);
  const updated = inbox.schedules.rescheduleReminder(id, { afterSeconds: 20 }, 0);
  expect(updated).toMatchObject({ id, body: "tea", due: 20000, period: 0 });
  inbox.close();
  inbox = new Inbox(file, owner);
  inbox.schedules.fire(10000);
  expect(inbox.nextOutput()).toBeNull();
  inbox.schedules.fire(20000);
  expect(inbox.nextOutput()?.body).toEndWith("\ntea");
  expect(inbox.schedules.delay(20000)).toBeUndefined();
  expect(() => inbox.schedules.rescheduleReminder(id, { afterSeconds: 5 }, 20000)).toThrow();
  const check = inbox.schedules.create(
    { kind: "check", body: "disk", afterSeconds: 5 },
    "b",
    20000,
  );
  expect(() => inbox.schedules.rescheduleReminder(check.id, { afterSeconds: 30 }, 20000)).toThrow();
  expect(inbox.schedules.delay(20000)).toBe(5000);
});

test("reminders survive restart, coalesce missed intervals and advance atomically", () => {
  const plan = { kind: "reminder" as const, afterSeconds: 10, body: "tea", everyMinutes: 5 };
  const created = inbox.schedules.create(plan, "a", 0);
  expect(inbox.schedules.create(plan, "a", 100)).toEqual(created);
  inbox.schedules.create({ ...plan, body: "once", everyMinutes: undefined }, "b", 0);
  expect(inbox.schedules.fire(9999)).toBe(false);
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.schedules.fire(620000)).toBe(true);
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.schedules.fire(620000)).toBe(false);
  expect(inbox.nextOutput()?.body).toContain("tea");
  expect(inbox.nextOutput()?.body).toContain("once");
  expect(inbox.nextOutput()).toBeNull();
  expect(inbox.schedules.fire(909999)).toBe(false);
  expect(inbox.schedules.fire(910000)).toBe(true);
  expect(inbox.schedules.list()).not.toContain("once");
});

test("schedule controls are owner only, checks coalesce and cancellation preserves worker reports", () => {
  inbox.schedules.create({ kind: "check", afterSeconds: 1, body: "disk", everyMinutes: 5 }, "a", 0);
  inbox.accept([
    message(1, "/unschedule 1", { from: { id: 9, is_bot: false } }),
    message(2, "/schedules"),
  ]);
  expect(inbox.nextOutput()?.body).toContain("disk");
  inbox.report(1, "worker");
  inbox.schedules.fire(1000);
  inbox.schedules.fire(301000);
  expect(inbox.db.query("SELECT count(*) AS n FROM reports").get()).toEqual({ n: 2 });
  inbox.accept([message(3, "/unschedule 1")]);
  expect(inbox.nextOutput()?.body).toContain("已取消");
  expect(inbox.schedules.delay()).toBeUndefined();
  expect(inbox.claimReports().map((r) => r.body)).toEqual(["worker"]);
});

test("old read-only checks and new scoped checks never share a turn after restart", () => {
  inbox.db.run(
    `INSERT INTO schedules(request,kind,body,due,period) VALUES ('old','check','legacy',1000,0)`,
  );
  inbox.schedules.create({ kind: "check", body: "new check", afterSeconds: 1 }, "new", 0);
  inbox.schedules.fire(1000);
  inbox.close();
  inbox = new Inbox(file, owner);
  for (const scoped of [false, true]) {
    const batch = inbox.claimReports();
    expect(batch).toHaveLength(1);
    expect(JSON.parse(batch[0]?.body ?? "{}").scoped).toBe(scoped);
    inbox.finishReports("");
  }
});

test("worker reports stay separate from checks and interrupted checks are not replayed", () => {
  inbox.schedules.create({ kind: "check", body: "disk", afterSeconds: 2 }, "check", 0);
  inbox.schedules.fire(2000);
  inbox.report(1, "done");
  expect(inbox.claimReports().map((r) => r.taskId)).toEqual([-1]);
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.nextOutput()?.body).toContain("中断");
  expect(inbox.claimReports().map((r) => r.taskId)).toEqual([1]);
  inbox.finishReports("");
  expect(inbox.schedules.fire(3000)).toBe(false);
  expect(inbox.claimReports()).toHaveLength(0);
});

test("absolute times require an offset, invalid schedules never enter the queue", () => {
  const base = { kind: "reminder" as const, body: "test" };
  for (const args of [
    {},
    { at: "2027-01-01T12:00" },
    { afterSeconds: -1 },
    { afterSeconds: 1, everyMinutes: 1 },
    { afterSeconds: 2, at: "2027-01-01T12:00Z" },
  ]) {
    expect(() => inbox.schedules.create({ ...base, ...args }, "invalid", 0)).toThrow();
  }
  inbox.schedules.create({ ...base, at: "1970-01-01T08:01:00+08:00" }, "good", 0);
  expect(inbox.schedules.delay(1000)).toBe(59000);
});

test("only bound private messages enter Pi, including control commands", () => {
  expect(() => telegramConfig({})).toThrow("TOKEN");
  expect(() => telegramConfig({ PIA_TELEGRAM_TOKEN: "42:fake" })).toThrow("OWNER");
  expect(
    inbox.accept([
      message(10, "/stop", { from: { id: 21, is_bot: false } }),
      message(11, "/status", { chat: { id: owner, type: "group" } }),
      message(12, "test", { chat: { id: 99, type: "private" } }),
      message(13, "bot", { from: { id: owner, is_bot: true } }),
      { update_id: 14 },
    ]),
  ).toBe(false);
  expect(inbox.offset).toBe(15);
  expect(inbox.nextOutput()).toBeNull();
  expect(inbox.nextBatch()).toBeUndefined();
});

test("debounce settings apply per batch, including short waits and zero", () => {
  const save = (seconds: number) =>
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ pia: { messageDebounce: seconds } }),
    );
  save(1.5);
  inbox.accept([message(1, "one")], 0);
  expect(inbox.nextBatch(0)).toEqual({ delay: 1500 });
  save(0);
  inbox.accept([message(2, "two")], 1000);
  expect(inbox.nextBatch(2499)).toEqual({ delay: 1 });
  expect(inbox.nextBatch(2500)).toMatchObject({ id: 1 });
  inbox.finish(1, "ok");
  inbox.accept([message(3, "now")], 2600);
  expect(inbox.nextBatch(2600)).toMatchObject({ id: 3 });
  inbox.finish(3, "ok");
  save(12);
  inbox.accept([message(4, "long")], 2700);
  expect(inbox.nextBatch(2700)).toEqual({ delay: 12000 });
});

test("aggregation waits for 5s silence beyond the former 8s cap, preserving order and reply ID", () => {
  inbox.accept([message(1, "a")], 0);
  expect(inbox.nextBatch(4999)).toEqual({ delay: 1 });
  inbox.accept([message(2, "b")], 4000);
  inbox.accept([message(3, "c", { reply_to_message: { message_id: 1 } })], 7000);
  expect(inbox.nextBatch(8000)).toEqual({ delay: 4000 });
  expect(inbox.nextBatch(12000)).toEqual({ id: 1, text: "[#1] a\n\n[#2] b\n\n[#3，回复 #1] c" });
});

test("status and stop mention running work without cancelling it", () => {
  const tasks = {
    runningCount: () => 2,
    summary: () => "",
    cancel: () => {
      throw Error("unexpected cancellation");
    },
  };
  inbox.accept([message(1, "/status"), message(2, "/stop")], 0, tasks);
  expect(inbox.nextOutput()?.body).toContain("2 个后台任务运行中");
  expect(inbox.nextOutput()?.body).toBe("当前没有需要停止的回复。\n2 个后台任务运行中（/tasks）。");
});

test("stop drops the pending batch and discards late results without losing newer messages", () => {
  inbox.accept([message(1, "old")], 0);
  inbox.nextBatch(5000);
  expect(inbox.accept([message(2, "queued"), message(3, "/stop"), message(4, "new")], 6000)).toBe(
    true,
  );
  inbox.finish(1, "stale answer");
  expect(inbox.nextOutput()?.body).toContain("请求停止");
  expect(inbox.nextOutput()).toBeNull();
  expect(inbox.nextBatch(11000)).toEqual({ id: 4, text: "[#4] new" });
});

test("one poller owns the database; restart retains pending input and rejects replay and rebinding", () => {
  expect(() => new Inbox(file, owner)).toThrow("locked");
  inbox.accept([message(10, "original")], 0);
  inbox.close();
  expect(() => new Inbox(file, owner + 1)).toThrow("binding");
  inbox = new Inbox(file, owner);
  expect(inbox.offset).toBe(11);
  inbox.accept([message(10, "duplicate")], 1000);
  expect(inbox.nextBatch(5000)).toEqual({ id: 10, text: "[#10] original" });
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.nextBatch()).toBeUndefined();
  expect(inbox.nextOutput()?.body).toContain("中断");
});

test("restores unsent replies, splits emoji safely and avoids re-sending uncertain deliveries", () => {
  inbox.accept([message(1, "long")], 0);
  inbox.nextBatch(5000);
  inbox.finish(1, `${"a".repeat(3999)}👍`);
  inbox.close();
  inbox = new Inbox(file, owner);
  const first = inbox.nextOutput();
  expect(first?.body).toBe("a".repeat(3999));
  if (!first) throw Error("missing output");
  inbox.delivery(first.id, "sent");
  expect(inbox.nextOutput()?.body).toBe("👍");
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.nextOutput()?.body).toContain("未能确认");
  expect(inbox.nextOutput()).toBeNull();
});

test("network loss retries only reminders across restarts without delaying other messages", () => {
  inbox.schedules.create({ kind: "reminder", body: "tea", afterSeconds: 1 }, "tea", 0);
  inbox.schedules.fire(1000);
  const reminder = inbox.nextOutput(1000);
  if (!reminder) throw Error("missing reminder");
  expect(inbox.retryReminder(reminder.id, 1000)).toBe(true);
  expect(inbox.retryDelay(1000)).toBe(5000);
  inbox.close();
  inbox = new Inbox(file, owner);
  inbox.notify("hello");
  const ordinary = inbox.nextOutput(2000);
  if (!ordinary) throw Error("missing reply");
  expect(ordinary.body).toBe("hello");
  expect(inbox.retryReminder(ordinary.id, 2000)).toBe(false);
  inbox.delivery(ordinary.id, "unknown");
  expect(inbox.nextOutput(5999)).toBeNull();
  expect(inbox.nextOutput(6000)).toEqual(reminder);
  expect(inbox.retryReminder(reminder.id, 6000)).toBe(true);
  expect(inbox.nextOutput(35999)).toBeNull();
  expect(inbox.nextOutput(36000)).toEqual(reminder);
  expect(inbox.retryReminder(reminder.id, 36000)).toBe(false);
  inbox.delivery(reminder.id, "unknown");
  expect(inbox.schedules.history()).toContain("消息 #1 未确认送达");
  expect(inbox.retryDelay()).toBeUndefined();
  inbox.accept([message(1, "/resend 1")]);
  expect(inbox.nextOutput()).toEqual(reminder);
  inbox.delivery(reminder.id, "sent");
  expect(inbox.schedules.history()).toContain("Telegram 已确认接收");
  expect(inbox.schedules.history()).toContain("#2 未确认送达");
  expect(inbox.schedules.fire(50000)).toBe(false);
});

test("file status distinguishes Telegram acceptance, pending delivery and missing evidence", () => {
  const id = inbox.document("private.txt", Buffer.from("sample"));
  expect(inbox.deliveryStatus(id)).toBe("等待发送。");
  expect(inbox.nextOutput()?.id).toBe(id);
  expect(inbox.deliveryStatus(id)).toBe("正在发送。");
  inbox.delivery(id, "unknown");
  expect(inbox.deliveryStatus(id)).toBe("未确认送达。");
  const second = inbox.document("other.txt", Buffer.from("sample"));
  expect(inbox.nextOutput()?.id).toBe(second);
  inbox.delivery(second, "sent", 482);
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.deliveryStatus(second)).toContain(
    "（文件）：Telegram 已确认接收（消息 #482），不能确认用户已读或下载。",
  );
  const [text] = inbox.notify("test");
  expect(inbox.nextOutput()?.id).toBe(text);
  if (!text) throw Error("missing text");
  inbox.delivery(text, "sent", 483);
  expect(inbox.deliveryStatus(text)).toContain("文本消息");
  expect(inbox.deliveryStatus(482)).toContain("无法判断");
  expect(inbox.nextOutput()).toBeNull();
});

test("a rate limit survives restart, holds later messages and records only confirmed receipts", () => {
  inbox.notify("first");
  const item = inbox.nextOutput(100);
  if (!item) throw Error("missing message");
  inbox.rateLimited(item.id, 120, 100);
  inbox.close();
  inbox = new Inbox(file, owner);
  inbox.notify("second");
  expect(inbox.nextOutput(120099)).toBeNull();
  expect(inbox.retryDelay(119100)).toBe(1000);
  expect(inbox.connectionStatus(119100)).toContain("发送限流剩余 1 秒");
  expect(inbox.nextOutput(120100)).toEqual(item);
  inbox.delivery(item.id, "sent", 415);
  expect(inbox.nextOutput(120100)?.body).toBe("second");
  inbox.close();
  inbox = new Inbox(file, owner);
  expect(inbox.receipts()).toBe("发件箱 #1 → Telegram #415");
  expect(inbox.schedules.history()).toContain("#2 未确认送达");
});

test("malformed success responses cannot acknowledge a message, bind a bot or advance polling", async () => {
  const api = new Telegram("42:offline", async () => Response.json({ ok: true, result: {} }));
  const signal = new AbortController().signal;
  await expect(api.send(owner, "test")).rejects.toMatchObject({
    code: 0,
    reason: "missing receipt",
  });
  await expect(api.sendDocument(owner, "test.txt", Buffer.from("test"))).rejects.toMatchObject({
    code: 0,
  });
  await expect(api.me(signal)).rejects.toMatchObject({ code: 0 });
  await expect(api.poll(0, signal)).rejects.toMatchObject({ code: 0 });
});

test("resend approval requires a delivered prompt and one direct reply, and never survives restart", () => {
  inbox.notify("original");
  const id = inbox.nextOutput()?.id;
  if (!id) throw Error("missing original");
  inbox.delivery(id, "failed");
  const ask = () => {
    inbox.requestResend(id);
    inbox.askResend(id);
    const question = inbox.nextOutput();
    if (!question) throw Error("missing approval");
    return question.id;
  };
  const drain = () => {
    for (let o = inbox.nextOutput(); o; o = inbox.nextOutput()) {
      expect(o.id).not.toBe(id);
      inbox.delivery(o.id, "sent");
    }
  };
  const early = ask();
  inbox.accept([message(1, "确认补发")]);
  inbox.delivery(early, "sent");
  drain();
  inbox.delivery(ask(), "sent");
  inbox.accept([message(2, "/resend 1", { forward_origin: {} })]);
  drain();
  inbox.delivery(ask(), "sent");
  inbox.accept([message(3, "确认补发", { from: { id: 8, is_bot: false } })]);
  expect(inbox.nextOutput()).toBeNull();
  inbox.close();
  inbox = new Inbox(file, owner);
  inbox.accept([message(4, "确认补发")]);
  drain();
  inbox.delivery(ask(), "sent");
  inbox.accept([message(5, "确认补发"), message(6, "确认补发")]);
  expect(inbox.nextOutput()?.id).toBe(id);
  inbox.delivery(id, "failed");
  drain();
  expect(inbox.deliveryStatus(id)).toContain("失败");
});

test("old failed messages can be inspected and resent only by the owner without reusing IDs", () => {
  inbox.close();
  const db = new Database(file);
  db.exec(`DROP TABLE outbox;
    CREATE TABLE outbox(id INTEGER PRIMARY KEY,body TEXT,state TEXT);
    INSERT INTO outbox VALUES(7,'old reply','unknown')`);
  db.close();
  inbox = new Inbox(file, owner);
  inbox.accept([
    message(1, "/resend 7", { from: { id: 8, is_bot: false } }),
    message(2, "/outbox"),
  ]);
  const preview = inbox.nextOutput();
  expect(preview?.body).toContain("#7 未确认 · old reply");
  inbox.delivery(preview?.id ?? 0, "sent");
  inbox.accept([message(3, "/resend 7")]);
  expect(inbox.nextOutput()).toEqual({ id: 7, body: "old reply", markdown: 0 });
  inbox.delivery(7, "sent");
  inbox.notify("new");
  expect(inbox.nextOutput()?.id).toBeGreaterThan(8);
  expect(inbox.nextBatch()).toBeUndefined();
});

test("oversized batches fail before fetching and text-only models receive file paths", async () => {
  const small = { messageId: 1, fileId: "a", photo: true, size: 12 };
  let downloads = 0;
  const api = {
    async *download() {
      downloads++;
      yield Buffer.from("ffd8ff", "hex");
    },
  };
  const signal = new AbortController().signal;
  await expect(
    prepareAttachments(api, dir, [small, { ...small, size: 20 * 1024 * 1024 }], true, signal),
  ).rejects.toMatchObject({ code: 413 });
  expect(downloads).toBe(0);
  const result = await prepareAttachments(api, dir, [small], false, signal);
  expect(result.images).toEqual([]);
  expect(result.notes).toContain("1.jpeg");
  expect(result.notes).toContain("未附加视觉输入");
});

test("Telegram downloads use the proxy, bound streaming size and hide token-bearing URLs", async () => {
  let path = "documents/file_1.txt";
  const signal = new AbortController().signal;
  const paths: string[] = [];
  const api = new Telegram(
    "42:fake",
    async (url, options) => {
      expect(options.proxy).toBe("http://proxy:3128");
      expect(options.redirect).toBe("error");
      if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: path } });
      paths.push(url);
      if (path === "fail") throw Error(url);
      return new Response("hello");
    },
    "http://proxy:3128",
  );
  expect((await collect(api.download("x", 5, signal))).toString()).toBe("hello");
  expect(paths[0]).toBe("https://api.telegram.org/file/bot42:fake/documents/file_1.txt");
  await expect(collect(api.download("x", 4, signal))).rejects.toThrow("413");
  path = "../other";
  await expect(collect(api.download("x", 5, signal))).rejects.toThrow("transport failure");
  expect(paths.length).toBe(2);
  path = "fail";
  await expect(collect(api.download("x", 5, signal))).rejects.toThrow(
    /^Telegram transport failure: check DNS, TLS and PIA_TELEGRAM_PROXY$/,
  );
});

test("startup retries transient failures, respects shutdown and surfaces invalid credentials", async () => {
  const controller = new AbortController();
  let tries = 0;
  const result = await channelRead("getMe", controller.signal, async () => {
    if (++tries === 1) throw new TelegramError(0, 0, "timeout");
    return { id: 42 };
  });
  expect(result).toEqual({ id: 42 });
  expect(tries).toBe(2);
  await expect(
    channelRead("getMe", controller.signal, async () => {
      throw new TelegramError(401);
    }),
  ).rejects.toThrow("401");
  const waiting = channelRead("getMe", controller.signal, async () => {
    throw new TelegramError(429, 60);
  });
  await Promise.resolve();
  controller.abort();
  expect(await waiting).toBeUndefined();
});

test("Bot API uses long polling and keeps token-bearing URLs out of failures", async () => {
  const calls: unknown[] = [];
  const api = new Telegram("42:secret", async (url, options) => {
    calls.push(JSON.parse(String(options.body)));
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: [] });
    throw Error(url);
  });
  expect(await api.poll(50, new AbortController().signal)).toEqual([]);
  expect(calls[0]).toEqual({ offset: 50, timeout: 25, allowed_updates: ["message"] });
  await expect(api.send(owner, "text")).rejects.toThrow(
    /^Telegram transport failure: check DNS, TLS and PIA_TELEGRAM_PROXY$/,
  );
  expect(calls[1]).toMatchObject({ chat_id: owner, text: "text" });
});

test("only Telegram requests receive the optional proxy", async () => {
  const env = {
    PIA_TELEGRAM_TOKEN: "42:fake",
    PIA_TELEGRAM_OWNER: "42",
    PIA_TELEGRAM_PROXY: "http://proxy:8080",
  };
  const config = telegramConfig(env);
  const api = new Telegram(
    config.token,
    async (_, options) => {
      expect(options.proxy).toBe(env.PIA_TELEGRAM_PROXY);
      return Response.json({ ok: true, result: { id: 42 } });
    },
    config.proxy,
  );
  await api.me(new AbortController().signal);
  expect(() => telegramConfig({ ...env, PIA_TELEGRAM_PROXY: "invalid" })).toThrow("PROXY");
});
