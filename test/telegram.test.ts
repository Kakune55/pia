import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox } from "../src/inbox";
import { Telegram, telegramConfig, type Update } from "../src/telegram";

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

test("aggregation waits for 5s silence capped at 8s, preserving order and reply ID", () => {
  inbox.accept([message(1, "a")], 0);
  expect(inbox.nextBatch(4999)).toEqual({ delay: 1 });
  inbox.accept([message(2, "b")], 4000);
  inbox.accept([message(3, "c", { reply_to_message: { message_id: 1 } })], 7000);
  expect(inbox.nextBatch(7999)).toEqual({ delay: 1 });
  expect(inbox.nextBatch(8000)).toEqual({ id: 1, text: "[#1] a\n\n[#2] b\n\n[#3，回复 #1] c" });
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
