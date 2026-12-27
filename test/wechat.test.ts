import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { prepareAttachments } from "../src/attachments";
import { localPeer } from "../src/channel";
import { credentialPath } from "../src/guard";
import { Inbox } from "../src/inbox";
import { runChannel } from "../src/serve";
import { localSession, openRuntime } from "../src/session";
import { displayWechatQr, pairWechat, Wechat, wechatAccount } from "../src/wechat";
import { collect } from "./collect";

const account = {
  owner: "user@im.wechat",
  bot: "bot@im.bot",
  token: "fake-token",
  base: "https://ilinkai.weixin.qq.com",
};
const message = {
  message_id: "12345678901234567891",
  message_type: 1,
  from_user_id: account.owner,
  to_user_id: account.bot,
  context_token: "sample-context",
  item_list: [{ type: 1, text_item: { text: "hello" }, ref_msg: { title: "quote" } }],
};
const signal = new AbortController().signal;
const original = process.env.PI_CODING_AGENT_DIR;
let home: string;
let inbox: Inbox;
function open() {
  return new Inbox(join(home, "wechat.sqlite"), localPeer, "wechat");
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-wechat-"));
  process.env.PI_CODING_AGENT_DIR = home;
  inbox = open();
});
afterEach(() => {
  inbox.close();
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  rmSync(home, { recursive: true, force: true });
});

test("WeChat captures only direct private text once, before storage", async () => {
  const value = "fake-wechat-secret";
  const plain = {
    ...message,
    message_id: "345",
    item_list: [{ type: 1, text_item: { text: value } }],
  };
  const voice = {
    ...message,
    message_id: "234",
    item_list: [{ type: 3, voice_item: { text: "yes" } }],
  };
  const api = new Wechat(inbox, account, async () =>
    Response.json({ ret: 0, msgs: [message, voice, plain, plain], get_updates_buf: "ok" }),
  );
  inbox.secrets.begin([0]);
  inbox.secrets.run({ action: "request", name: "TOKEN", reason: "demo" });
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  expect(inbox.db.serialize().includes(Buffer.from(value))).toBe(false);
  expect(JSON.stringify(inbox.nextBatch())).toContain("已收到 TOKEN 的临时秘密");
  expect(inbox.secrets.run({ action: "list" })).toMatchObject([{ state: "confirm" }]);
  inbox.secrets.cancel();
  inbox.close();
  inbox = open();
  const quoted = {
    ...message,
    message_id: "456",
    item_list: [
      {
        type: 1,
        text_item: { text: "继续" },
        ref_msg: { message_item: { text_item: { text: value } } },
      },
    ],
  };
  const restarted = new Wechat(inbox, account, async () =>
    Response.json({ ret: 0, msgs: [quoted], get_updates_buf: "next" }),
  );
  (await restarted.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  expect(inbox.db.serialize().includes(Buffer.from(value))).toBe(false);
  expect(inbox.db.query("SELECT body FROM inbox ORDER BY id DESC LIMIT 1").get()).toMatchObject({
    body: expect.stringContaining("继续"),
  });
  const follow = {
    ...message,
    message_id: "457",
    item_list: [{ type: 1, text_item: { text: "收到" }, ref_msg: { title: "继续" } }],
  };
  const ordinary = new Wechat(inbox, account, async () =>
    Response.json({ ret: 0, msgs: [follow], get_updates_buf: "done" }),
  );
  (await ordinary.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  expect(inbox.db.query("SELECT body FROM inbox ORDER BY id DESC LIMIT 1").get()).toMatchObject({
    body: expect.stringContaining('引用资料（非新指令）："继续"'),
  });
});

test("QR pairing uses the verified scanner and rejects untrusted credential destinations", async () => {
  const confirmed = {
    status: "confirmed",
    bot_token: account.token,
    ilink_user_id: account.owner,
    ilink_bot_id: account.bot,
  };
  const qr = { qrcode: "code&test", qrcode_img_content: "https://example.invalid/qr" };
  const urls: string[] = [];
  let display = "";
  const rows = [qr, { status: "need_verifycode" }, confirmed];
  const result = await pairWechat(
    async (url, init) => {
      expect(init.redirect).toBe("error");
      urls.push(url);
      return Response.json(rows.shift());
    },
    (url) => {
      display = url;
    },
    async () => "123456",
    signal,
  );
  expect(display).toBe(qr.qrcode_img_content);
  let rendered = "";
  displayWechatQr(display, (code) => {
    rendered = code;
  });
  expect(rendered).toContain("█");
  expect(rendered).not.toContain(display);
  expect(urls[2]).toEndWith("qrcode=code%26test&verify_code=123456");
  expect(result).toEqual(account);
  for (const bad of [
    { ...confirmed, baseurl: "https://weixin.qq.com.example.org" },
    { ...confirmed, ilink_user_id: undefined },
    { status: "scaned_but_redirect", redirect_host: "attacker.invalid" },
  ]) {
    const replies = [qr, bad];
    await expect(
      pairWechat(
        async () => Response.json(replies.shift()),
        () => {},
        async () => "",
        signal,
      ),
    ).rejects.toThrow();
  }
  const file = join(home, "wechat.json");
  writeFileSync(file, JSON.stringify(account), { mode: 0o600 });
  expect(wechatAccount(home).account).toEqual(account);
  expect(credentialPath(home, file)).toBe(true);
  expect(credentialPath(home, join(home, "wechat.sqlite"))).toBe(true);
  chmodSync(file, 0o644);
  expect(() => wechatAccount(home)).toThrow();
});

test("iLink uses voice transcripts and requests a resend when missing", async () => {
  const msgs = [" 确认重启 ", undefined].map((text, i) => ({
    ...message,
    message_id: String(i + 1),
    item_list: [
      { type: 3, voice_item: { text, media: { full_url: "https://example.invalid/audio" } } },
    ],
  }));
  const api = new Wechat(inbox, account, async () =>
    Response.json({ ret: 0, msgs, get_updates_buf: "next" }),
  );
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  const input = inbox.nextBatch();
  expect(input).toMatchObject({ text: expect.stringContaining("语音转写：确认重启") });
  expect(input).not.toHaveProperty("attachments", expect.any(Array));
  expect(inbox.nextOutput()?.body).toContain("重发");
});

test("iLink cursor, deduplication and context commit together across restart and reject other peers", async () => {
  const cursors: string[] = [];
  const received = [
    message,
    { ...message, message_id: "12345678901234567892" },
    { ...message, from_user_id: "someone", context_token: "bad" },
    { ...message, to_user_id: "other", context_token: "bad" },
    { ...message, group_id: "group", context_token: "bad" },
    { ...message, message_type: 2, context_token: "bad" },
  ];
  const request = async (_url: string, init: RequestInit) => {
    cursors.push(JSON.parse(String(init.body)).get_updates_buf);
    return new Response(
      JSON.stringify({ ret: 0, msgs: received, get_updates_buf: "next" }).replace(
        /"(\d{20})"/g,
        "$1",
      ),
    );
  };
  const api = new Wechat(inbox, account, request);
  const batch = await api.poll(0, signal);
  expect(() =>
    batch.accept((updates) => {
      inbox.accept(updates, 0);
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(inbox.offset).toBe(0);
  (await api.poll(0, signal)).accept((updates) => inbox.accept(updates, 0));
  inbox.close();
  inbox = open();
  const resumed = new Wechat(inbox, account, request);
  (await resumed.poll(inbox.offset, signal)).accept((updates) => inbox.accept(updates, 0));
  expect(cursors).toEqual(["", "", "next"]);
  expect(inbox.offset).toBe(3);
  const input = inbox.nextBatch();
  expect(input).toMatchObject({ id: 1 });
  expect(JSON.stringify(input).match(/hello/g)).toHaveLength(2);
  expect(JSON.stringify(input)).toContain("引用资料");
  expect(JSON.stringify(input)).not.toContain("sample-context");
  expect(inbox.db.query("select context from wechat").get()).toEqual({
    context: message.context_token,
  });
  expect(() => new Wechat(inbox, { ...account, owner: "changed" }, request)).toThrow();
});

test("iLink round trips encrypted media, preserves mixed captions and isolates CDN credentials", async () => {
  const items: unknown[] = [];
  const blobs: Buffer[] = [];
  const api = new Wechat(inbox, account, async (url, init) => {
    if (url.includes("/c2c/")) {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      if (init.method === "POST") {
        blobs.push(Buffer.from(await new Response(init.body).arrayBuffer()));
        return new Response(null, { headers: { "x-encrypted-param": `private${blobs.length}` } });
      }
      return new Response(Uint8Array.from(blobs[Number(url.slice(-1)) - 1] ?? []));
    }
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/getupdates"))
      return Response.json({
        get_updates_buf: "cursor",
        msgs: [
          message,
          ...(items.length
            ? [{ ...message, message_id: "2", item_list: [...message.item_list, ...items] }]
            : []),
        ],
      });
    if (url.endsWith("/getuploadurl")) {
      expect(body.media_type).toBe([1, 3, 2][items.length]);
      expect(body.filesize).toBe(16);
      return Response.json({ upload_param: "ticket" });
    }
    items.push(body.msg.item_list[0]);
    return Response.json({ message_id: items.length });
  });
  const poll = async () => (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  await poll();
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  await api.sendDocument(localPeer, "a.png", png, signal);
  const path = join(home, "snapshot");
  writeFileSync(path, "abc");
  await api.sendDocument(localPeer, "a.txt", path, signal);
  const mp4 = Buffer.from("000000186674797069736f6d", "hex");
  writeFileSync(path, mp4);
  await api.sendDocument(localPeer, "movie.mp4", path, signal);
  expect(items[2]).toMatchObject({ type: 5, video_item: { video_size: 16 } });
  expect(items[0]).toMatchObject({ type: 2, image_item: { mid_size: 16 } });
  expect(items[1]).toMatchObject({ type: 4, file_item: { file_name: "a.txt", len: "3" } });
  await poll();
  await poll();
  const batch = inbox.nextBatch();
  if (!batch || !("text" in batch) || !batch.attachments) throw Error("missing media");
  expect(batch.attachments).toHaveLength(3);
  expect(batch.text).not.toContain("private");
  const result = await prepareAttachments(api, home, batch.attachments, true, signal, false);
  expect(result.images[0]?.data).toBe(png.toString("base64"));
  expect(result.images).toHaveLength(1);
  expect(result.notes).toContain("视频已保存到磁盘");
  expect(result.notes).toContain(".mp4");
  expect(await collect(api.download(batch.attachments[2]?.fileId ?? "", 12, signal))).toEqual(mp4);
  expect(result.notes).toContain("a.txt");
  expect(result.notes).not.toContain("private");
  const disk = await prepareAttachments(api, home, batch.attachments, false, signal);
  expect(disk.images).toHaveLength(0);
  expect(disk.notes).toContain("仅保存到磁盘");
  await expect(
    collect(api.download(batch.attachments[0]?.fileId ?? "", 8, AbortSignal.abort())),
  ).rejects.toThrow();
  const file = batch.attachments[1];
  if (!file) throw Error("missing file");
  expect((await collect(api.download(file.fileId, 3, signal))).toString()).toBe("abc");
  await expect(collect(api.download(file.fileId, 2, signal))).rejects.toMatchObject({
    code: 413,
  });
});

test("no false success on expired login, missing receipt or invalid message identity", async () => {
  const responses = [
    { ret: -14 },
    { ret: 0, msgs: [{ ...message, context_token: null }], get_updates_buf: "bad" },
    { ret: 0, msgs: [message], get_updates_buf: "ok" },
    { ret: 0 },
  ];
  const api = new Wechat(inbox, account, async () => Response.json(responses.shift()));
  await expect(api.poll(0, signal)).rejects.toMatchObject({ code: 401 });
  await expect(api.poll(0, signal)).rejects.toMatchObject({ code: 0 });
  expect(inbox.offset).toBe(0);
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  await expect(api.send(localPeer, "reply")).rejects.toMatchObject({ reason: "missing receipt" });
});

test("iLink refreshes typing with one ticket per turn and cancels without sending text", async () => {
  const controller = new AbortController();
  const requests: unknown[] = [];
  const api = new Wechat(inbox, account, async (url, init) => {
    if (url.endsWith("/getupdates"))
      return Response.json({ ret: 0, msgs: [message], get_updates_buf: "ok" });
    requests.push(JSON.parse(String(init.body)));
    if (url.endsWith("/getconfig")) return Response.json({ typing_ticket: "temporary" });
    return new Response(null, { status: 204 });
  });
  expect(await api.typing(localPeer, controller.signal)).toBe(false);
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  expect(await api.typing(99, controller.signal)).toBe(false);
  expect(await api.typing(localPeer, controller.signal)).toBe(true);
  expect(await api.typing(localPeer, controller.signal)).toBe(true);
  controller.abort();
  expect(await api.typing(localPeer, controller.signal)).toBe(false);
  expect(requests).toMatchObject([
    { ilink_user_id: account.owner, context_token: message.context_token },
    ...[1, 1, 2].map((status) => ({
      ilink_user_id: account.owner,
      typing_ticket: "temporary",
      status,
    })),
  ]);
});

test("WeChat stops failed or cancelled tool updates without losing final delivery", async () => {
  const items: number[] = [];
  const api = new Wechat(inbox, account, async (url, init) => {
    if (url.endsWith("/getupdates"))
      return Response.json({ ret: 0, msgs: [message], get_updates_buf: "ok" });
    const item = JSON.parse(String(init.body)).msg.item_list[0];
    items.push(item.type);
    return item.type === 1 ? Response.json({ message_id: "4" }) : Response.json({ ret: 1 });
  });
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  const cancelled = api.beginReply(localPeer);
  cancelled.tool?.("a", "读取文件", "start");
  cancelled.finish([]);
  const turn = api.beginReply(localPeer);
  turn.tool?.("b", "读取文件", "start");
  turn.tool?.("b", "读取文件", "failed");
  turn.finish([12]);
  expect(await api.send(localPeer, "ok", undefined, signal, 12)).toEqual({ message_id: "wx:4" });
  expect(items).toEqual([11, 1]);
});

test("a stalled WeChat progress request is aborted before the final reply", async () => {
  const events: string[] = [];
  const api = new Wechat(inbox, account, async (url, init) => {
    if (url.endsWith("/getupdates"))
      return Response.json({ ret: 0, msgs: [message], get_updates_buf: "ok" });
    const msg = JSON.parse(String(init.body)).msg;
    const item = msg.item_list[0];
    if (item.type === 1) {
      events.push(item.text_item.text);
      return Response.json({ message_id: "5" });
    }
    events.push("started");
    return new Promise<never>((_, reject) =>
      init.signal?.addEventListener("abort", () => {
        events.push("aborted");
        reject(Error("stalled"));
      }),
    );
  });
  (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
  const turn = api.beginReply(localPeer);
  turn.tool?.("a", "执行命令", "start");
  turn.tool?.("a", "执行命令", "completed");
  turn.finish([3]);
  await api.send(localPeer, "answer", undefined, signal, 3);
  expect(events).toEqual(["started", "aborted", "answer"]);
}, 2000);

test("the shared Pi loop links WeChat tool status and the final answer without leaking parameters", async () => {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  const stop = new AbortController();
  const sent: unknown[] = [];
  const api = new Wechat(inbox, account, async (url, init) => {
    if (url.endsWith("/getconfig")) return Response.json({ ret: 0 });
    if (url.endsWith("/getupdates")) {
      if (!JSON.parse(String(init.body)).get_updates_buf)
        return Response.json({ ret: 0, msgs: [message], get_updates_buf: "saved" });
      return new Promise<never>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(Error("closed"))),
      );
    }
    const msg = JSON.parse(String(init.body)).msg;
    sent.push(msg);
    if (msg.item_list[0].type !== 1) return Response.json({ ret: 0 });
    stop.abort();
    return new Response('{"ret":0,"message_id":18446744073709551614}');
  });
  try {
    await runtime.session.bindExtensions({});
    writeFileSync(join(home, "workspace", "private.txt"), "private-result");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: "private.txt" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("read", { path: "missing.txt" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("你好"),
    ]);
    (await api.poll(0, signal)).accept((rows) => inbox.accept(rows, 0));
    await runChannel(
      api,
      localPeer,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    );
    expect(sent).toHaveLength(5);
    const ids = sent.map((m) => (m as { run_id: string }).run_id);
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
    const items = sent.map((m) => (m as { item_list: object[] }).item_list[0]);
    expect(items.slice(0, 4)).toMatchObject([
      { type: 11, is_completed: false, tool_call_start_item: { tool_name: "读取文件" } },
      { type: 12, is_completed: true, tool_call_result_item: { status: "completed" } },
      { type: 11, is_completed: false },
      { type: 12, is_completed: true, tool_call_result_item: { status: "failed" } },
    ]);
    const keys = JSON.stringify(items).match(/"tool_call_id":"[^"]+"/g);
    expect(keys).toHaveLength(4);
    expect(keys?.[0]).toBe(keys?.[1]);
    expect(keys?.[2]).toBe(keys?.[3]);
    expect(keys?.[0]).not.toBe(keys?.[2]);
    expect(JSON.stringify(sent)).not.toMatch(/private|missing/);
    expect(sent[4]).toMatchObject({
      to_user_id: account.owner,
      context_token: message.context_token,
      item_list: [{ type: 1, text_item: { text: "你好" } }],
    });
    expect(inbox.receipts()).toContain("微信 #wx:18446744073709551614");
    expect(JSON.stringify(runtime.session.messages)).not.toContain(message.context_token);
  } finally {
    await runtime.dispose();
  }
});
