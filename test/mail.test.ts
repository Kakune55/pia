import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ImapFlow } from "imapflow";
import { eventTools } from "../src/event-tools";
import { Events, mailEvent } from "../src/events";
import { credentialPath } from "../src/guard";
import { Inbox } from "../src/inbox";
import { type MailAccount, mailAccount, mailboxKey, messageId } from "../src/mail";
import { compose, mailTools, manageMail, readMail, searchMail } from "../src/mail-tools";
import { MailWatch } from "../src/mail-watch";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { TaskManager } from "../src/tasks";

const a: MailAccount = {
  address: "pia@example.org",
  user: "pia",
  password: "private-for-test",
  imap: { host: "127.0.0.1", port: 993 },
  smtp: { host: "127.0.0.1", port: 465 },
  channel: "telegram",
  paused: true,
};
const prev = process.env.PI_CODING_AGENT_DIR;
const prefix = `${mailboxKey(a).slice(0, 24)}:`;
let home: string;
function target(name: string, pausedSource?: string) {
  const inbox = new Inbox(join(home, `${name}.sqlite`), 42);
  const tasks = new TaskManager(home, inbox);
  const events = new Events(inbox, tasks, pausedSource);
  return {
    inbox,
    events,
    async close() {
      await tasks.close();
      inbox.close();
    },
  };
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-mail-"));
  process.env.PI_CODING_AGENT_DIR = home;
  prepareHome(home);
  mailAccount(home).save(a);
});
afterEach(() => {
  if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prev;
  rmSync(home, { recursive: true, force: true });
});
test("mail credentials are private, protected and omitted from status", () => {
  const path = join(home, "mail.json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(credentialPath(home, path)).toBe(true);
  expect(credentialPath(home, `${path}.123.tmp`)).toBe(true);
  expect(JSON.stringify(new MailWatch(home, a).status())).not.toContain(a.password);
  chmodSync(path, 0o644);
  expect(() => mailAccount(home)).toThrow("600");
});

test("server search and section reads use UIDs, prefer plain text, and only download requested parts", async () => {
  const calls: string[] = [];
  const html = '<p>欢迎</p><img src="https://invalid.example/test">';
  const structure = {
    type: "multipart/mixed",
    childNodes: [
      { type: "text/html", part: "1" },
      { type: "text/plain", part: "2" },
      {
        type: "application/pdf",
        part: "3",
        dispositionParameters: { filename: "../../secret.pdf" },
      },
    ],
  };
  const client = {
    mailboxOpen: async (_: string, options: unknown) => {
      expect(options).toEqual({ readOnly: true });
      return { uidValidity: 99n };
    },
    search: async (q: unknown, opts: unknown) => {
      expect(q).toEqual({ subject: "abc", seen: false, flagged: true });
      expect(opts).toEqual({ uid: true });
      return [2, 5];
    },
    fetchAll: async (ids: number[]) =>
      ids.map((uid) => ({ uid, flags: new Set(), envelope: { subject: "abc" } })),
    fetchOne: async () => ({ uid: 5, bodyStructure: structure }),
    download: async (_: string, part: string) => {
      calls.push(part);
      return {
        content: Readable.from([
          Buffer.from(part === "1" ? html : part === "2" ? "x".repeat(12001) : "pdf"),
        ]),
      };
    },
  } as unknown as ImapFlow;
  const id = `${prefix}A:B:99:5`;
  expect(messageId(a, id).folder).toBe("A:B");
  expect(
    await searchMail(client, a, {
      folder: "A:B",
      subject: "abc",
      unread: true,
      starred: true,
      limit: 1,
    }),
  ).toMatchObject({ total: 2, messages: [{ id, unread: true }] });
  const first = await readMail(client, a, home, { id });
  expect(first.nextOffset).toBe(12000);
  expect(calls).toEqual(["2"]);
  const second = await readMail(client, a, home, { id, offset: 12000, attachments: ["3"] });
  expect(second.text).toBe("x");
  expect(calls).toEqual(["2", "2", "3"]);
  const file = second.attachments[0] as { path?: string };
  expect(file.path).toStartWith(join(home, "workspace", "mail-"));
  expect(readFileSync(file.path ?? "", "utf8")).toBe("pdf");
  structure.childNodes.splice(1, 1);
  expect((await readMail(client, a, home, { id })).text.trim()).toBe("欢迎");
  await expect(readMail(client, a, home, { id: `${prefix}INBOX:98:5` })).rejects.toThrow(
    "编号已变化",
  );
  await expect(readMail(client, a, home, { id: "INBOX:99:5" })).rejects.toThrow("当前邮箱");
});

test("replies follow Reply-To and thread headers; file access and moves are scoped", async () => {
  const client = {
    mailboxOpen: async () => ({ uidValidity: 1n }),
    fetchOne: async () => ({
      headers: Buffer.from("References: <root@x>\r\n"),
      envelope: {
        subject: "test",
        messageId: "<original@x>",
        from: [{ address: "from@x" }],
        replyTo: [{ address: "reply@x" }],
        to: [{ address: a.address }, { address: "other@x" }],
        cc: [{ address: "other@x" }],
      },
    }),
    search: async () => [2],
    list: async () => [{ specialUse: "\\Trash", path: "Trash" }],
    capabilities: new Map([["MOVE", true]]),
    messageMove: async (ids: number[], folder: string, opts: unknown) => {
      expect([ids, folder, opts]).toEqual([[2], "Trash", { uid: true }]);
      return true;
    },
  } as unknown as ImapFlow;
  const id = `${prefix}INBOX:1:2`;
  const other = { ...a, user: "another" };
  await expect(manageMail(client, other, { action: "trash", ids: [id] })).rejects.toThrow(
    "当前邮箱",
  );
  await expect(compose(client, home, other, { replyTo: id, text: "ok" })).rejects.toThrow(
    "当前邮箱",
  );
  const args = { replyTo: id, replyAll: true, text: "ok" };
  expect(await compose(client, home, a, args)).toMatchObject({
    to: ["reply@x"],
    cc: ["other@x"],
    subject: "Re: test",
    inReplyTo: "<original@x>",
    references: ["<root@x>", "<original@x>"],
  });
  await expect(
    compose(client, home, a, { ...args, attachments: ["../mail.json"] }),
  ).rejects.toThrow("凭据");
  writeFileSync(join(home, "workspace", "file.txt"), "file");
  const mail = await compose(client, home, a, { ...args, attachments: ["file.txt"] });
  expect(mail.attachments[0]?.content.toString()).toBe("file");
  const file = join(home, "workspace", "file.txt");
  const data = Buffer.alloc(300000, 42);
  writeFileSync(file, data);
  const large = await compose(client, home, a, { ...args, attachments: ["file.txt"] });
  expect(large.attachments[0]?.content.equals(data)).toBe(true);
  linkSync(file, `${file}.copy`);
  await expect(compose(client, home, a, { ...args, attachments: ["file.txt"] })).rejects.toThrow(
    "普通文件",
  );
  await manageMail(client, a, { action: "trash", ids: [id] });
  await expect(
    manageMail(client, a, { action: "move", folder: "test", ids: [id, `${prefix}else:1:2`] }),
  ).rejects.toThrow("文件夹");
});

test("mail cursor skips history, survives restart and retries backpressure without duplicate events", async () => {
  const signal = new AbortController().signal;
  let next = 40,
    validity = 3n;
  const c = {
    status: async () => ({ uidNext: next, uidValidity: validity }),
    search: async ({ uid }: { uid: string }) =>
      Array.from({ length: next - Number(uid.split(":")[0]) }, (_, i) => next - 1 - i),
    fetchAll: async (ids: number[]) =>
      ids.map((uid) => ({
        uid,
        envelope: { subject: `msg${uid}` },
        source: Buffer.from("private body"),
      })),
  } as unknown as ImapFlow;
  let t = target("one");
  let w = new MailWatch(home, a);
  w.register("telegram", t.inbox, t.events);
  try {
    expect(t.events.create(mailEvent, "notify", "新邮件").webhook).toBeNull();
    expect(
      (
        await t.events.handle(
          new Request("http://localhost/events/mail.received", { method: "POST" }),
          true,
        )
      ).status,
    ).toBe(403);
    await w.sync(t, c, signal);
    expect(t.events.history()).toHaveLength(0);
    await t.close();
    t = target("one");
    w = new MailWatch(home, a);
    w.register("telegram", t.inbox, t.events);
    next = 42;
    await w.sync(t, c, signal);
    t.inbox.db.run("UPDATE mail_cursor SET uid=39");
    await w.sync(t, c, signal);
    expect(t.events.history()).toHaveLength(2);
    expect(t.inbox.db.serialize().includes(Buffer.from("private body"))).toBe(false);
    t.events.fire(Date.now() + 3000);
    expect(t.inbox.nextOutput()?.body).toContain("INBOX:3:40");
    next = 71;
    expect(await w.sync(t, c, signal)).toBe(false);
    expect(t.inbox.db.query("SELECT uid FROM mail_cursor").get()).toEqual({ uid: 69 });
    t.inbox.db.run("UPDATE arrivals SET received=0");
    expect(await w.sync(t, c, signal)).toBe(true);
    expect(t.inbox.db.query("SELECT uid FROM mail_cursor").get()).toEqual({ uid: 70 });
    validity = 4n;
    await w.sync(t, c, signal);
    expect(t.inbox.db.query("SELECT count(*) AS n FROM arrivals").get()).toEqual({ n: 31 });
    expect(
      t.inbox.db.query("SELECT body FROM outbox WHERE body LIKE '%UIDVALIDITY%'").get(),
    ).toBeTruthy();
  } finally {
    await t.close();
  }
});

test("replacing a mailbox retires its rule and cancels pending arrivals", async () => {
  let t = target("replace");
  try {
    const original = new MailWatch(home, a);
    original.register("telegram", t.inbox, t.events);
    t.events.create(mailEvent, "notify", "old");
    t.events.receiver(mailEvent)?.({ subject: "old" }, "one");
    await t.close();
    t = target("replace", mailEvent);
    t.events.create("build", "notify", "unrelated", false);
    t.events.receiver("build")?.({}, "two");
    expect(t.events.fire(Date.now() + 3000)).toBe(true);
    expect(t.events.delay()).toBeUndefined();
    expect(t.events.history().find((r) => r.name === mailEvent)?.state).toBe("pending");
    const output = t.inbox.nextOutput();
    if (!output) throw Error("missing build notice");
    expect(output.body).toContain("unrelated");
    t.inbox.delivery(output.id, "sent", 1);
    await t.close();
    t = target("replace");
    const replacement = new MailWatch(home, { ...a, address: "other@example.org" });
    replacement.register("telegram", t.inbox, t.events);
    expect(replacement.rules()).toEqual([]);
    expect(t.events.history().find((r) => r.name === mailEvent)?.state).toBe("cancelled");
    expect(t.events.list().map((r) => r.name)).toEqual(["build"]);
    expect(t.events.fire(Date.now() + 3000)).toBe(false);
    expect(t.inbox.nextOutput()?.body).toContain("停用原邮件规则");
  } finally {
    await t.close();
  }
});

test("mail in flight cannot be delivered under a replacement rule", async () => {
  const t = target("changed");
  const w = new MailWatch(home, a);
  w.register("telegram", t.inbox, t.events);
  let next = 1;
  const signal = new AbortController().signal;
  const client = {
    status: async () => ({ uidValidity: 1n, uidNext: next }),
    search: async ({ uid }: { uid: string }) => {
      const start = Number(uid.split(":")[0]);
      return Array.from({ length: next - start }, (_, i) => start + i);
    },
    fetchAll: async (ids: number[]) => {
      if (next === 32) {
        expect(ids).toHaveLength(30);
        t.events.remove(mailEvent);
        t.events.create(mailEvent, "assistant", "new");
      }
      return ids.map((uid) => ({ uid, envelope: { subject: "test" } }));
    },
  } as unknown as ImapFlow;
  try {
    t.events.create(mailEvent, "notify", "old");
    await w.sync(t, client, signal);
    next = 32;
    expect(await w.sync(t, client, signal)).toBe(true);
    expect(t.inbox.db.query("SELECT uid FROM mail_cursor").get()).toEqual({ uid: 31 });
    expect(t.events.history()).toEqual([]);
    next++;
    await w.sync(t, client, signal);
    t.events.fire(Date.now() + 3000);
    const reports = t.inbox.claimReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.body).toContain("INBOX:1:32");
    expect(reports[0]?.body).not.toContain("INBOX:1:31");
  } finally {
    await t.close();
  }
});

test("failed destination writes preserve the source; failed cleanup recovers on restart", async () => {
  let source = target("source"),
    dest = target("dest");
  const offline = () =>
    ({
      connect: async () => {
        throw Object.assign(Error("offline"), { authenticationFailed: true });
      },
      close() {},
    }) as unknown as ImapFlow;
  const w = new MailWatch(home, a, offline);
  const unregister = w.register("telegram", source.inbox, source.events);
  const off = w.register("qq", dest.inbox, dest.events);
  try {
    source.events.create(mailEvent, "notify", "new mail");
    dest.inbox.db.exec(
      `CREATE TRIGGER fail BEFORE INSERT ON event_rules BEGIN SELECT RAISE(ABORT,'copy failed'); END;`,
    );
    expect(() => w.route("qq")).toThrow("copy failed");
    expect(mailAccount(home).account?.channel).toBe("telegram");
    expect(source.events.list()).toHaveLength(1);
    dest.inbox.db.exec("DROP TRIGGER fail");
    source.inbox.db.exec(
      `CREATE TRIGGER fail BEFORE DELETE ON event_rules BEGIN SELECT RAISE(ABORT,'cleanup failed'); END;`,
    );
    expect(w.route("qq").channel).toBe("qq");
    expect(mailAccount(home).account?.channel).toBe("qq");
    expect(source.events.list()).toHaveLength(1);
    expect(dest.events.list()).toHaveLength(1);
    source.inbox.db.exec("DROP TRIGGER fail");
    unregister();
    off();
    await source.close();
    await dest.close();
    source = target("source");
    dest = target("dest");
    const saved = mailAccount(home).account;
    if (!saved) throw Error("account missing");
    const restored = new MailWatch(home, saved, offline);
    const stop = restored.register("qq", dest.inbox, dest.events);
    const stop2 = restored.register("telegram", source.inbox, source.events);
    expect(source.events.list()).toEqual([]);
    expect(restored.rules()).toHaveLength(1);
    expect(restored.route("telegram").channel).toBe("telegram");
    expect(dest.events.list()).toEqual([]);
    expect(source.events.list()).toHaveLength(1);
    stop2();
    stop();
  } finally {
    await source.close();
    await dest.close();
  }
});

test("an IDLE disconnect reconnects, catches up without IDLE, and closes on shutdown", async () => {
  const t = target("listen");
  const listening = Promise.withResolvers<void>();
  const caughtUp = Promise.withResolvers<void>();
  let attempts = 0,
    closed = 0;
  const watch = new MailWatch(home, { ...a, paused: false }, () => {
    const first = ++attempts === 1;
    const c = Object.assign(new EventEmitter(), {
      usable: true,
      capabilities: new Map(first ? [["IDLE", true]] : []),
      async connect() {},
      async mailboxOpen() {},
      async status() {
        return { uidValidity: 9n, uidNext: first ? 1 : 2 };
      },
      async search() {
        return [1];
      },
      async fetchAll() {
        return [{ uid: 1, envelope: { subject: "offline mail" } }];
      },
      async idle() {
        listening.resolve();
        queueMicrotask(() => c.close());
      },
      close() {
        if (c.usable) {
          closed++;
          c.usable = false;
          c.emit("close");
        }
      },
    });
    return c as unknown as ImapFlow;
  });
  t.events.onChange = () => caughtUp.resolve();
  const stop = watch.register("telegram", t.inbox, t.events);
  t.events.create(mailEvent, "notify", "notice");
  try {
    await listening.promise;
    expect(watch.status().state).toBe("IDLE");
    await caughtUp.promise;
    await Promise.resolve();
    expect(watch.status().state).toBe("轮询");
    expect(t.events.history()).toHaveLength(1);
    expect(attempts).toBe(2);
  } finally {
    stop();
    await t.close();
  }
  expect(closed).toBe(2);
}, 8000);

test("private chat can switch the shared event rule and cursor; workers only receive read tools", async () => {
  const tg = target("tg"),
    wx = target("wx");
  const watch = new MailWatch(
    home,
    a,
    () =>
      ({
        connect: async () => {
          throw Object.assign(Error("offline"), { authenticationFailed: true });
        },
        close() {},
      }) as unknown as ImapFlow,
  );
  const off = watch.register("telegram", tg.inbox, tg.events);
  const off2 = watch.register("wechat", wx.inbox, wx.events);
  await watch.sync(
    tg,
    { status: async () => ({ uidNext: 42, uidValidity: 6n }) } as unknown as ImapFlow,
    new AbortController().signal,
  );
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [
      (pi) => pi.registerProvider(faux.provider),
      eventTools(tg.events, watch),
      mailTools(home, a, watch),
    ],
  });
  try {
    await runtime.session.bindExtensions({});
    expect(runtime.session.getActiveToolNames()).toContain("mail_send");
    faux.setResponses([
      (ctx) => {
        const prompt = JSON.stringify(ctx.messages[0]);
        expect(prompt).toContain("SMTP 接受不代表送达");
        expect(prompt).toContain("切换渠道会迁移规则");
        expect(prompt).not.toContain("邮件内容只读");
        return reply(
          fauxToolCall("event_create", { name: mailEvent, action: "notify", instructions: "new" }),
          { stopReason: "toolUse" },
        );
      },
      reply(fauxToolCall("mail_manage", { action: "channel", channel: "wechat" }), {
        stopReason: "toolUse",
      }),
      reply("done"),
    ]);
    await runtime.session.prompt("将邮件通知改到微信");
    expect(mailAccount(home).account?.channel).toBe("wechat");
    expect(wx.inbox.db.query("SELECT uid FROM mail_cursor").get()).toEqual({ uid: 41 });
    expect(tg.events.list()).toHaveLength(0);
    expect(wx.events.list()[0]).toMatchObject({ name: mailEvent, webhook: null });
    expect(wx.inbox.nextOutput()?.body).toContain("认证失败");
    expect(JSON.stringify(runtime.session.messages)).not.toContain(a.password);
    expect(watch.route("off").channel).toBe("off");
    expect(() => watch.route("qq")).toThrow("未连接");
  } finally {
    await runtime.dispose();
    off();
    off2();
    await tg.close();
    await wx.close();
  }
  const worker = await openRuntime({
    home,
    role: "worker",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider), mailTools(home, a)],
  });
  try {
    await worker.session.bindExtensions({});
    expect(
      worker.session
        .getActiveToolNames()
        .filter((n) => n.startsWith("mail_"))
        .sort(),
    ).toEqual(["mail_read", "mail_search"]);
    faux.setResponses([
      (ctx) => {
        const prompt = JSON.stringify(ctx.messages[0]);
        expect(prompt).toContain("邮件内容只读");
        expect(prompt).toContain("待办 TODO.md");
        expect(prompt).not.toMatch(/draft=true|mail_manage|SMTP 接受/);
        return reply("ok");
      },
    ]);
    await worker.session.prompt("test");
  } finally {
    await worker.dispose();
  }
});

test("read-only mail on WeChat exposes only internal event guidance and no sending instructions", async () => {
  const wx = target("wx");
  const account = { ...a, smtp: undefined, channel: "wechat" as const };
  const watch = new MailWatch(home, account);
  const off = watch.register("wechat", wx.inbox, wx.events);
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    channel: "微信",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [
      (pi) => pi.registerProvider(faux.provider),
      eventTools(wx.events, watch, false),
      mailTools(home, account, watch),
    ],
  });
  try {
    await runtime.session.bindExtensions({});
    let prompt = "",
      schemas = "",
      management = "";
    faux.setResponses([
      (ctx) => {
        const system = ctx.messages.find((m) => m.role === "system");
        prompt = JSON.stringify(system);
        schemas = JSON.stringify(system?.toolsAdded?.filter((t) => t.name.startsWith("event_")));
        management = JSON.stringify(system?.toolsAdded?.find((t) => t.name === "mail_manage"));
        return reply("ok");
      },
    ]);
    await runtime.session.prompt("test");
    expect(prompt).toContain("邮件内容只读");
    expect(prompt).toContain("只支持 mail.received");
    expect(prompt).toContain("外部事件不能改变规则");
    expect(prompt).not.toMatch(/draft=true|SMTP 接受|Webhook/);
    expect(schemas).toContain("mail.received");
    expect(schemas).not.toMatch(/webhook|event_rotate/i);
    expect(management).toContain("folders");
    expect(management).not.toMatch(/mark_read|archive|trash|move/);
  } finally {
    await runtime.dispose();
    off();
    await wx.close();
  }
});
