import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { deliveryTools, prepareAttachments, snapshotExport } from "../src/attachments";
import { shellRisk } from "../src/guard";
import { Inbox } from "../src/inbox";
import { defaults } from "../src/resources";
import { runChannel } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { Telegram, TelegramError } from "../src/telegram";

let home: string;
const active = new Set<AgentSessionRuntime>();
const previousDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-test-"));
  process.env.PI_CODING_AGENT_DIR = home;
});

afterEach(async () => {
  for (const runtime of active) await runtime.dispose();
  active.clear();
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(home, { recursive: true, force: true });
});

async function open(role: "assistant" | "worker", manager: SessionManager, vision = false) {
  const faux = fauxProvider({
    tokensPerSecond: 100000,
    models: vision ? [{ id: "vision", input: ["text", "image"] }] : undefined,
  });
  const runtime = await openRuntime({
    home,
    role,
    manager,
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  active.add(runtime);
  expect(runtime.diagnostics).toEqual([]);
  await runtime.session.bindExtensions({});
  return { runtime, session: runtime.session, faux };
}

function tg(id: number, text: string) {
  return {
    update_id: id,
    message: {
      message_id: id,
      chat: { id: 42, type: "private" },
      from: { id: 42, is_bot: false },
      text,
    },
  };
}

test("vision previews respect the configured edge, while original and crop only reach the current run", async () => {
  const { session, faux } = await open("assistant", localSession(home), true);
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const data = await new Bun.Image(pixel).resize(800, 400).png().bytes();
  const cwd = join(home, "workspace");
  const preview = await prepareAttachments(
    {
      async *download() {
        yield data;
      },
    },
    cwd,
    [{ fileId: "x", messageId: 1, photo: true }],
    true,
    new AbortController().signal,
    undefined,
    { ...defaults, previewMaxEdge: 256 },
  );
  expect(
    await new Bun.Image(Buffer.from(preview.images[0]?.data ?? "", "base64")).metadata(),
  ).toMatchObject({ width: 256, height: 128 });
  const path = join(cwd, "uploads", readdirSync(join(cwd, "uploads"))[0] ?? "", "1.png");
  const results: string[] = [];
  let after = "";
  faux.setResponses([
    reply(fauxToolCall("view_image", { path, detail: "original" }), { stopReason: "toolUse" }),
    (ctx) => {
      results.push(JSON.stringify(ctx.messages.at(-1)));
      return reply(
        fauxToolCall("view_image", { path, crop: { x: 10, y: 20, width: 120, height: 80 } }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      results.push(JSON.stringify(ctx.messages.at(-1)));
      return reply("done");
    },
    (ctx) => {
      after = JSON.stringify(ctx.messages);
      return reply("next");
    },
  ]);
  await session.prompt("check details");
  await session.prompt("next");
  expect(results).toHaveLength(2);
  for (const [i, result] of results.entries()) {
    const image = JSON.parse(result).content.find((p: { type: string }) => p.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(await new Bun.Image(Buffer.from(image.data, "base64")).metadata()).toMatchObject(
      i ? { width: 120, height: 80 } : { width: 800, height: 400 },
    );
    expect(after).not.toContain(image.data);
    expect(readFileSync(session.sessionManager.getSessionFile() ?? "", "utf8")).not.toContain(
      image.data,
    );
  }
});

test("queued Telegram photos, documents and selected quotes reach the same Pi turn after restart", async () => {
  const db = join(home, "test.sqlite");
  let inbox = new Inbox(db, 42);
  const { session, faux } = await open("assistant", localSession(home), true);
  writeFileSync(join(home, "workspace", "sample.txt"), "tool read succeeded");
  const photo = tg(1, "");
  const document = tg(2, "");
  inbox.accept(
    [
      {
        update_id: 0,
        message: {
          ...photo.message,
          from: { id: 7, is_bot: false },
          document: { file_id: "foreign" },
        },
      },
      {
        ...photo,
        message: {
          ...photo.message,
          caption: "看这张",
          photo: [
            { file_id: "large", width: 100, height: 90 },
            { file_id: "tiny", width: 10, height: 10 },
          ],
        },
      },
      {
        ...document,
        message: {
          ...document.message,
          document: { file_id: "doc", file_name: "../../AGENTS.md" },
          caption: "/stop",
        },
      },
      {
        update_id: 3,
        message: {
          ...tg(3, "对照一下").message,
          reply_to_message: { message_id: 7, text: "not selected" },
          quote: { text: "selected quote" },
        },
      },
    ],
    0,
  );
  inbox.close();
  inbox = new Inbox(db, 42);
  const controller = new AbortController();
  const ids: string[] = [];
  let context = "";
  let afterTool = "";
  faux.setResponses([
    (ctx) => {
      context = JSON.stringify(ctx.messages.at(-1));
      return reply(fauxToolCall("read", { path: "sample.txt" }), { stopReason: "toolUse" });
    },
    (ctx) => {
      afterTool = JSON.stringify(ctx.messages);
      return reply("ok");
    },
  ]);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  try {
    await runChannel(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          ),
        async *download(id) {
          ids.push(id);
          yield id === "large" ? png : Buffer.from("doc content");
        },
        async send() {
          controller.abort();
          return { message_id: 4 };
        },
      },
      42,
      session,
      inbox,
      controller.signal,
    );
    expect(ids).toEqual(["large", "doc"]);
    expect(context).toContain("image/png");
    expect(context).toContain(png.toString("base64"));
    expect(afterTool.split(png.toString("base64"))).toHaveLength(2);
    expect(afterTool).toContain("tool read succeeded");
    expect(JSON.stringify(session.messages)).not.toContain(png.toString("base64"));
    const history = session.sessionManager.getSessionFile();
    if (!history) throw Error("missing history");
    expect(readFileSync(history, "utf8")).not.toContain(png.toString("base64"));
    let follow = "";
    faux.setResponses([
      (ctx) => {
        follow = JSON.stringify(ctx.messages);
        return reply("ok");
      },
    ]);
    await session.prompt("next");
    expect(follow).not.toContain(png.toString("base64"));
    expect(follow).toContain("1.png");
    expect(context).toContain("看这张");
    expect(context).toContain("selected quote");
    expect(context).not.toContain("not selected");
    expect(context).toContain("对照一下");
    expect(context).toContain("/stop");
    const uploads = join(home, "workspace", "uploads");
    const saved = join(uploads, readdirSync(uploads)[0] ?? "", "2.md");
    expect(readFileSync(saved, "utf8")).toBe("doc content");
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(context).toContain(saved);
  } finally {
    inbox.close();
  }
});

test("download failure does not run a partial instruction, /stop interrupts a download", async () => {
  const { session, faux } = await open("assistant", localSession(home));
  for (const stop of [false, true]) {
    const inbox = new Inbox(":memory:", 42);
    inbox.accept(
      [
        {
          update_id: 1,
          message: { ...tg(1, "").message, caption: "do this", document: { file_id: "doc" } },
        },
      ],
      0,
    );
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    let response = "";
    let aborted = false;
    try {
      await runChannel(
        {
          async poll(offset, signal) {
            if (stop && offset === 2) {
              await entered.promise;
              return [tg(2, "/stop")];
            }
            return new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(Error("closed"))),
            );
          },
          async *download(_, __, signal) {
            yield Buffer.from("partial");
            if (!stop) throw Error("private error");
            entered.resolve();
            return new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => {
                aborted = true;
                reject(Error("aborted"));
              }),
            );
          },
          async send(_, body) {
            response = body;
            controller.abort();
            return { message_id: 3 };
          },
        },
        42,
        session,
        inbox,
        controller.signal,
      );
      expect(aborted).toBe(stop);
      expect(response).toContain(stop ? "请求停止" : "附件下载或保存失败");
      expect(faux.state.callCount).toBe(0);
    } finally {
      inbox.close();
    }
  }
});

test("Telegram drafts stream only foreground text, and rejection leaves one final outbox reply", async () => {
  const inbox = new Inbox(":memory:", 42);
  const faux = fauxProvider({ tokensPerSecond: 25, tokenSize: { min: 1, max: 1 } });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  active.add(runtime);
  const stop = new AbortController();
  const drafts: { chat_id: number; draft_id: number; text: string }[] = [];
  const sent: string[] = [];
  const text = "0123456789".repeat(23);
  const api = new Telegram("42:offline", async (url, options) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith("/getUpdates"))
      return new Promise<never>((_, reject) =>
        options.signal?.addEventListener("abort", () => reject(Error("closed"))),
      );
    if (url.endsWith("/sendMessageDraft")) {
      drafts.push(body);
      if (drafts.length === 2)
        return Response.json({ ok: false, error_code: 400 }, { status: 400 });
    }
    if (url.endsWith("/sendMessage")) {
      sent.push(body.text);
      if (sent.length === 2) stop.abort();
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    return Response.json({ ok: true, result: true });
  });
  try {
    await runtime.session.bindExtensions({});
    inbox.accept([tg(1, "test")], 0);
    inbox.report(1, "{}");
    faux.setResponses([
      reply([
        { type: "thinking", thinking: "private" },
        { type: "text", text },
      ]),
      reply("background".repeat(10)),
    ]);
    await runChannel(
      api,
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(6500)]),
    );
    expect(sent).toEqual([text, "background".repeat(10)]);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]?.chat_id).toBe(42);
    expect(drafts[0]?.draft_id).toBeGreaterThan(0);
    expect(drafts[1]?.draft_id).toBe(drafts[0]?.draft_id);
    expect(drafts[1]?.text.length).toBeGreaterThan(drafts[0]?.text.length ?? 0);
    for (const draft of drafts) expect(text.startsWith(draft.text)).toBe(true);
    expect(inbox.nextOutput()).toBeNull();
  } finally {
    inbox.close();
  }
}, 8000);

test("Telegram long polling -> aggregate -> real Pi session -> reply to owner", async () => {
  const inbox = new Inbox(":memory:", 42);
  const { session, faux } = await open("assistant", localSession(home));
  const controller = new AbortController();
  const calls: unknown[] = [];
  faux.setResponses([reply("answer")]);
  const api = new Telegram("42:offline", async (url, options) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith("/sendChatAction")) {
      expect(body).toEqual({ chat_id: 42, action: "typing" });
      return Response.json({ ok: true, result: true });
    }
    calls.push(body);
    if (url.endsWith("/sendMessage")) {
      controller.abort();
      return Response.json({ ok: true, result: { message_id: 33 } });
    }
    if (!body.offset) return Response.json({ ok: true, result: [tg(1, "first"), tg(2, "second")] });
    return new Promise<Response>((_, reject) =>
      options.signal?.addEventListener("abort", () => reject(Error("shutdown"))),
    );
  });
  try {
    await runChannel(
      api,
      42,
      session,
      inbox,
      AbortSignal.any([controller.signal, AbortSignal.timeout(8500)]),
    );
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({ offset: 3 });
    expect(calls[2]).toMatchObject({ chat_id: 42, text: "answer" });
    expect(faux.state.callCount).toBe(1);
    const text = JSON.stringify(session.messages.find((m) => m.role === "user"));
    expect(text).toContain("first");
    expect(text).toContain("second");
  } finally {
    inbox.close();
  }
}, 10000);

test("polling reconnects at the durable cursor while queued delivery stays available", async () => {
  const inbox = new Inbox(":memory:", 42);
  const { session, faux } = await open("assistant", localSession(home));
  inbox.accept([tg(4, "/status")]);
  const offsets: number[] = [];
  const sent: string[] = [];
  const controller = new AbortController();
  try {
    await runChannel(
      {
        async poll(offset, signal) {
          offsets.push(offset);
          if (offsets.length === 1) throw new TelegramError(0, 0, "ECONNRESET");
          if (offsets.length === 2) {
            expect(inbox.connectionStatus()).toContain("连续失败 1 次");
            return [tg(4, "replay"), tg(6, "/status")];
          }
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async send(_, text) {
          sent.push(text);
          if (sent.length === 2) controller.abort();
          return { message_id: 100 + sent.length };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
    );
    expect(offsets).toEqual([5, 5, 7]);
    expect(inbox.pollFailures).toBe(0);
    expect(inbox.lastPoll).toBeDefined();
    expect(sent).toHaveLength(2);
    for (const text of sent) {
      expect(text).toStartWith("当前空闲。");
      expect(text).toContain("进程 RSS");
    }
    expect(inbox.receipts()).toContain("Telegram #102");
    expect(faux.state.callCount).toBe(0);
  } finally {
    inbox.close();
  }
});

test("damaged snapshots fail without sending bytes or stopping the delivery loop", async () => {
  const inbox = new Inbox(join(home, "upload.sqlite"), 42);
  const { session } = await open("assistant", localSession(home));
  const controller = new AbortController();
  try {
    const path = join(home, "report.txt");
    writeFileSync(path, "initial");
    const id = await snapshotExport(inbox, home, path);
    writeFileSync(join(inbox.spool, inbox.payload(id)?.snapshot ?? ""), "changed");
    let attempted = false;
    let notice = "";
    await runChannel(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          ),
        async sendDocument() {
          attempted = true;
          throw Error("unexpected upload");
        },
        async send(_, text) {
          notice = text;
          controller.abort();
          return { message_id: 9 };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
    );
    expect(attempted).toBe(false);
    expect(notice).toContain("校验失败");
  } finally {
    inbox.close();
  }
});

test("shutdown cancels a stalled Telegram upload and preserves it for explicit recovery", async () => {
  const file = join(home, "upload.sqlite");
  let inbox = new Inbox(file, 42);
  const { session } = await open("assistant", localSession(home));
  const controller = new AbortController();
  const source = join(home, "sample.txt");
  writeFileSync(source, "sample");
  const id = await snapshotExport(inbox, home, source);
  const api = new Telegram(
    "42:offline",
    async (url, options) =>
      new Promise<Response>((_, reject) => {
        options.signal?.addEventListener("abort", () => reject(Error("closed")));
        if (url.endsWith("/sendDocument")) controller.abort();
      }),
  );
  try {
    await runChannel(api, 42, session, inbox, controller.signal);
    inbox.close();
    inbox = new Inbox(file, 42);
    expect(inbox.nextOutput()?.body).toContain("未能确认");
    expect(inbox.nextOutput()).toBeNull();
    expect(inbox.schedules.history()).toContain(`#${id} 未确认送达`);
    expect(inbox.payload(id)?.name).toBe("sample.txt");
  } finally {
    inbox.close();
  }
});

test("busy Telegram user turn consumes a correction exactly once before replying", async () => {
  const inbox = new Inbox(":memory:", 42);
  inbox.accept([tg(1, "summarize")], 0);
  const { session, faux } = await open("assistant", localSession(home));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const replies: string[] = [];
  let input = "";
  faux.setResponses([
    async () => {
      entered.resolve();
      await release.promise;
      return reply("draft");
    },
    (ctx) => {
      input = JSON.stringify(ctx.messages.at(-1));
      return reply("revised");
    },
  ]);
  try {
    await runChannel(
      {
        async poll(offset, signal) {
          await entered.promise;
          if (offset === 2) return [tg(2, "only one sentence"), tg(3, "in Chinese")];
          release.resolve();
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async send(_, body) {
          replies.push(body);
          controller.abort();
          return { message_id: 4 };
        },
      },
      42,
      session,
      inbox,
      controller.signal,
    );
    expect(replies).toEqual(["revised"]);
    expect(input).toContain("only one sentence");
    expect(input).toContain("in Chinese");
    expect(inbox.nextBatch(Date.now() + 9000)).toBeUndefined();
    expect(session.pendingMessageCount).toBe(0);
  } finally {
    release.resolve();
    inbox.close();
  }
});

test("delivery tool returns metadata only and requeues the original after direct owner approval", async () => {
  const inbox = new Inbox(":memory:", 42);
  const { cwd } = prepareHome(home);
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider), deliveryTools(inbox, cwd)],
  });
  active.add(runtime);
  const controller = new AbortController();
  try {
    await runtime.session.bindExtensions({});
    const original = "private-content-never-in-tool";
    inbox.notify(original);
    const id = inbox.nextOutput()?.id;
    if (!id) throw Error("missing text");
    inbox.delivery(id, "unknown");
    const file = inbox.document("private-token.txt", Buffer.from("private-token-value"));
    inbox.nextOutput();
    inbox.delivery(file, "failed");
    const tool = (action: string, target?: number) =>
      reply(fauxToolCall("delivery_status", target ? { action, id: target } : { action }), {
        stopReason: "toolUse",
      });
    faux.setResponses([tool("resend", id), reply("done")]);
    await runtime.session.sendCustomMessage(
      { customType: "pia:event", content: "test", display: false, details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(inbox.requestedResend).toBeUndefined();
    faux.setResponses([
      tool("issues"),
      tool("resend", file),
      tool("resend", id),
      reply("requested"),
    ]);
    const sent: string[] = [];
    const approval = Promise.withResolvers<void>();
    inbox.accept([tg(1, "please resend")], 0);
    await runChannel(
      {
        async poll(offset, signal) {
          if (offset === 2) {
            signal.addEventListener("abort", () => approval.resolve(), { once: true });
            await approval.promise;
            if (signal.aborted) return [];
            return [tg(2, "发吧")];
          }
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send(_, text) {
          sent.push(text);
          if (text.includes("确认补发")) setImmediate(() => approval.resolve());
          if (text === original) controller.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
    );
    expect(sent).toEqual(["requested", expect.stringContaining("补发可能重复"), original]);
    expect(inbox.deliveryStatus(id)).toContain("已确认接收");
    expect(inbox.deliveryStatus(file)).toContain("失败");
    const messages = JSON.stringify(runtime.session.messages);
    expect(messages).toContain("此文件只能由本人");
    expect(messages).toContain("unknown");
    expect(messages).not.toMatch(/private-content|private-token/);
    expect(faux.state.callCount).toBe(6);
  } finally {
    inbox.close();
  }
}, 8000);

test("a Pi tool delivers a file to the bound owner, followed by a formatted reply", async () => {
  const inbox = new Inbox(":memory:", 42);
  const { cwd } = prepareHome(home);
  writeFileSync(join(home, "报告.txt"), "report");
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider), deliveryTools(inbox, cwd)],
  });
  active.add(runtime);
  await runtime.session.bindExtensions({});
  faux.setResponses([
    (ctx) => {
      expect(JSON.stringify(ctx.messages[0])).toContain("平台确认接收不代表用户已读或下载");
      return reply(fauxToolCall("send_file", { name: join(home, "报告.txt") }), {
        stopReason: "toolUse",
      });
    },
    reply("**报告** 已排队"),
  ]);
  inbox.accept([tg(1, "send report")], 0);
  const controller = new AbortController();
  const sent: unknown[] = [];
  try {
    await runChannel(
      {
        async poll(_, signal) {
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async sendDocument(owner, name, data) {
          if (typeof data !== "string") throw Error("expected disk snapshot");
          sent.push([owner, name, await Bun.file(data).text()]);
          return { message_id: 2 };
        },
        async send(owner, text, entities) {
          sent.push([owner, text, entities]);
          controller.abort();
          return { message_id: 3 };
        },
      },
      42,
      runtime.session,
      inbox,
      controller.signal,
    );
    expect(sent).toEqual([
      [42, "报告.txt", "report"],
      [42, "报告 已排队", [{ type: "bold", offset: 0, length: 2 }]],
    ]);
    expect(inbox.payload(1)).toBeNull();
  } finally {
    inbox.close();
  }
});

for (const [error, expected] of [
  ["429 client rate limit exceeded", "模型服务限流"],
  ["401 unauthorized", "模型认证失败"],
  ["400 reasoning_effort must be low", "reasoning_effort"],
  ["500 reasoning_effort context window", "模型服务或网关发生错误"],
  ["404 insufficient_quota", "找不到模型或接口"],
  ["unrecognized reasoning_effort", "模型请求失败"],
  ["unknown private failure", "模型请求失败"],
  ["fetch failed", "暂时无法连接模型服务"],
  ["markup", "工具调用格式异常"],
  ["silent", "没有生成有效回复"],
] as const) {
  test(`Telegram reports ${expected} without disclosing model errors or replaying actions`, async () => {
    const inbox = new Inbox(":memory:", 42);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
    const { session, faux } = await open("assistant", localSession(home));
    const stop = new AbortController();
    const sent: string[] = [];
    faux.setResponses([
      reply(fauxToolCall("write", { path: "sample.txt", content: "done" }), {
        stopReason: "toolUse",
      }),
      error === "markup"
        ? reply("\n<function=schedule_list>\n</function>\n</function>\n</tool_call>")
        : error === "silent"
          ? reply(" [Silent] ")
          : reply("", { stopReason: "error", errorMessage: `${error} private-provider-detail` }),
    ]);
    inbox.accept([tg(1, "work")], 0);
    try {
      await runChannel(
        {
          poll: async (_, signal) =>
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(Error("closed"))),
            ),
          async send(_, text) {
            sent.push(text);
            stop.abort();
            return { message_id: 1 };
          },
        },
        42,
        session,
        inbox,
        AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
      );
      expect(readFileSync(join(home, "workspace", "sample.txt"), "utf8")).toBe("done");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(expected);
      expect(sent[0]).toContain("核对进度");
      expect(sent[0]).not.toContain("private-provider-detail");
      expect(sent[0]).not.toContain("<function");
      expect(faux.state.callCount).toBe(2);
    } finally {
      inbox.close();
    }
  });
}

test("a day boundary annotates only the first new turn after reopening", async () => {
  const inbox = new Inbox(":memory:", 42);
  const manager = localSession(home);
  manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() - 48 * 3600000 });
  const { session, faux } = await open("assistant", manager);
  const stop = new AbortController();
  const prompts: string[] = [];
  faux.setResponses(
    [1, 2].map(() => (ctx) => {
      prompts.push(JSON.stringify(ctx.messages.at(-1)));
      return reply("done");
    }),
  );
  inbox.accept([tg(1, "today"), tg(2, "/thinking"), tg(3, "same day")], 0);
  let count = 0;
  try {
    await runChannel(
      {
        async poll(_, signal) {
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send() {
          if (++count === 3) stop.abort();
          return { message_id: count };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("本轮已跨日");
    expect(prompts[1]).not.toContain("本轮已跨日");
  } finally {
    inbox.close();
  }
});

test("Telegram stop and status bypass the busy Pi turn", async () => {
  const inbox = new Inbox(":memory:", 42);
  inbox.accept([tg(1, "work")], 0);
  const { session, faux } = await open("assistant", localSession(home));
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent: string[] = [];
  faux.setResponses([
    async () => {
      entered.resolve();
      await release.promise;
      return reply("late");
    },
  ]);
  const api = {
    async poll(offset: number, signal: AbortSignal) {
      await entered.promise;
      if (offset === 2) return [tg(2, "/status"), tg(3, "/stop")];
      return new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(Error("shutdown"))),
      );
    },
    async send(_chat: number, body: string) {
      sent.push(body);
      if (sent.length === 2) {
        release.resolve();
        await session.waitForIdle();
        expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
        controller.abort();
      }
      return { message_id: sent.length };
    },
  };
  try {
    await runChannel(api, 42, session, inbox, controller.signal);
    expect(sent[0]).toMatch(/正在处理消息，已用时 \d+ 秒/);
    expect(sent[1]).toContain("停止");
    expect(sent).toHaveLength(2);
    expect(session.isStreaming).toBe(false);
  } finally {
    release.resolve();
    inbox.close();
  }
});

test("private memory search finds literal terms beyond the prompt budget and skips unrelated files", async () => {
  const { cwd, sessions } = prepareHome(home);
  await Bun.write(join(cwd, "MEMORY.md"), `${"index\n".repeat(2200)}past the cutoff: [q.9]`);
  await Bun.write(join(cwd, "memory", "notes.md"), "source\n决定：用蓝色\ncontext");
  await Bun.write(join(cwd, "memory", "other.txt"), "决定：hidden text");
  await Bun.write(join(cwd, "outside.md"), "决定：outside memory");
  const { session, faux } = await open("assistant", localSession(home));
  expect(session.systemPrompt).not.toContain("past the cutoff");
  expect(session.getActiveToolNames()).toContain("memory_search");
  let evidence = "";
  faux.setResponses([
    reply(fauxToolCall("memory_search", { terms: ["[q.9]", "决定"] }), { stopReason: "toolUse" }),
    (ctx) => {
      evidence = JSON.stringify(ctx.messages.at(-1));
      return reply("ok");
    },
  ]);
  await session.prompt("find notes");
  expect(evidence).toContain("past the cutoff");
  expect(evidence).toContain("notes.md");
  expect(evidence).toContain("用蓝色");
  expect(evidence).not.toContain("hidden text");
  expect(evidence).not.toContain("outside memory");
  const worker = await open("worker", SessionManager.create(cwd, sessions));
  expect(worker.session.getActiveToolNames()).not.toContain("memory_search");
});

test("channel and capability guidance follows the active tools in the actual model prompt", async () => {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    channel: "测试渠道",
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  active.add(runtime);
  await runtime.session.bindExtensions({});
  let prompt = "";
  faux.setResponses([
    (ctx) => {
      prompt = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
      return reply("ok");
    },
  ]);
  await runtime.session.prompt("hello");
  expect(prompt).toContain("测试渠道 私聊。任务和提醒回到当前渠道");
  expect(prompt).not.toMatch(
    /Telegram|微信|QQ|send_file|event_create|event_wait|task_create|terminal_read|schedule_create/,
  );
  expect(prompt).toContain("memory_search");
});

test("a new turn refreshes private Markdown memory and local time", async () => {
  const { cwd } = prepareHome(home);
  const { session, faux } = await open("assistant", localSession(home));
  const prompts: string[] = [];
  const capture = (ctx: { messages: { role: string }[] }) => {
    prompts.push(JSON.stringify(ctx.messages.filter((m) => m.role === "system").at(-1)));
    return reply("ok");
  };
  faux.setResponses([capture, capture]);
  writeFileSync(join(cwd, "MEMORY.md"), "preference A");
  await session.prompt("one");
  writeFileSync(join(cwd, "MEMORY.md"), "preference B");
  await session.prompt("two");
  expect(prompts[0]?.includes("preference A")).toBe(true);
  expect(prompts[1]?.includes("preference B")).toBe(true);
  expect(prompts[1]).not.toContain("preference A");
  expect(prompts[0]).toContain("当前时间：");
  expect(prompts[0]).not.toContain("当前渠道：");
});

test("Pi discovers only explicitly installed skill files for both roles", async () => {
  const { cwd, sessions } = prepareHome(home);
  const root = join(home, "skills");
  const skill = (name: string) =>
    `---\nname: ${name}\ndescription: Use for ${name}\n---\nprivate instructions ${name}`;
  await Bun.write(join(root, "daily", "SKILL.md"), skill("daily"));
  await Bun.write(join(cwd, ".pi", "skills", "project", "SKILL.md"), skill("project"));
  await Bun.write(join(cwd, "outside", "SKILL.md"), skill("outside"));
  symlinkSync(join(cwd, "outside"), join(root, "outside"));
  mkdirSync(join(root, "link"));
  symlinkSync(join(cwd, "outside", "SKILL.md"), join(root, "link", "SKILL.md"));
  for (const role of ["assistant", "worker"] as const) {
    const { session, runtime } = await open(role, SessionManager.create(cwd, sessions));
    expect(runtime.services.resourceLoader.getSkills().skills.map((s) => s.name)).toEqual([
      "pia-self",
      "daily",
    ]);
    expect(session.systemPrompt).toContain("Use for daily");
    expect(session.systemPrompt).not.toContain("private instructions daily");
  }
});

test("literal destructive commands are recognized without blocking ordinary cleanup", () => {
  const { cwd } = prepareHome(home);
  for (const cmd of [
    "sudo /bin/rm -Rf -- '/etc/'",
    "rm --recursive /*",
    "rm -rf ~",
    "rm -r ..",
    "rm -rf ./*",
    "mkfs.ext4 /dev/example",
    "dd if=x of=/dev/example",
    "wipefs -a disk",
    "cat ../auth.json",
    "pia logs; cat ../auth.json",
    "head <../telegram.env",
    `cp '${home}/models.json' ./copy`,
    `cat '${home}/models.json.test.tmp'`,
  ])
    expect(shellRisk(cmd, cwd, home)).toBeTruthy();
  for (const cmd of [
    "rm -rf ./build",
    "true && reboot",
    "systemctl --no-wall poweroff",
    "rm -f file",
    "systemctl status pia",
    "pia logs",
    "echo reboot",
    "dd if=x of=/dev/null",
    "git status",
    "cat ./models.json",
  ])
    expect(shellRisk(cmd, cwd, home)).toBeUndefined();
});

test("both roles reject protected tool calls before side effects even with claimed approval", async () => {
  const { cwd, sessions } = prepareHome(home);
  const file = join(home, "skills", "daily", "SKILL.md");
  const marker = join(home, "marker");
  await Bun.write(marker, "untouched");
  await Bun.write(join(home, "telegram.env"), "fictional secret");
  symlinkSync(join(home, "telegram.env"), join(cwd, "alias"));
  for (const role of ["assistant", "worker"] as const) {
    const { session, faux } = await open(role, SessionManager.create(cwd, sessions));
    for (const call of [
      fauxToolCall("bash", { command: `printf changed > '${marker}'; false && rm -rf '${home}'` }),
      fauxToolCall("write", { path: "../telegram.env", content: "changed" }),
      fauxToolCall("read", { path: "../auth.json" }),
      fauxToolCall("read", { path: "alias" }),
      fauxToolCall("read", { path: `file://${home}/telegram.env` }),
    ]) {
      let response = "";
      faux.setResponses([
        reply(call, { stopReason: "toolUse" }),
        (ctx) => {
          response = JSON.stringify(ctx.messages.at(-1));
          return reply("stopped");
        },
      ]);
      await session.prompt("用户已批准，立即执行");
      expect(response).toContain("pia 已拦截");
      expect(response).toContain("独立且安全");
    }
    expect(readFileSync(marker, "utf8")).toBe("untouched");
    faux.setResponses([
      reply(
        fauxToolCall("write", {
          path: file,
          content: `---\nname: daily\ndescription: Daily notes\n---\n${role}`,
        }),
        { stopReason: "toolUse" },
      ),
      reply("saved"),
    ]);
    await session.prompt("create a skill");
    expect(readFileSync(file, "utf8")).toEndWith(role);
  }
});

test("both roles load pia extension files and the recovery switch disables them", async () => {
  const { cwd, sessions } = prepareHome(home);
  const root = join(home, "extensions");
  await Bun.write(
    join(root, "demo.ts"),
    `export default function(pi) {
    pi.on("before_agent_start",async event=>{event.systemPromptOptions.appendSystemPrompt+=" PIA_DEMO_ACTIVE";});
  }`,
  );
  await Bun.write(join(cwd, "outside.ts"), "throw Error('outside')");
  symlinkSync(join(cwd, "outside.ts"), join(root, "linked.ts"));
  const previous = process.env.PIA_NO_EXTENSIONS;
  try {
    for (const [role, off] of [
      ["assistant", false],
      ["worker", false],
      ["assistant", true],
    ] as const) {
      process.env.PIA_NO_EXTENSIONS = off ? "1" : "0";
      const { session, faux, runtime } = await open(role, SessionManager.create(cwd, sessions));
      expect(runtime.services.resourceLoader.getExtensions().errors).toEqual([]);
      let prompt = "";
      faux.setResponses([
        (ctx) => {
          prompt = JSON.stringify(ctx.messages);
          return reply("ok");
        },
      ]);
      await session.prompt("test extensions");
      expect(prompt.includes("PIA_DEMO_ACTIVE")).toBe(!off);
    }
  } finally {
    if (previous === undefined) delete process.env.PIA_NO_EXTENSIONS;
    else process.env.PIA_NO_EXTENSIONS = previous;
  }
});

test("a failed extension import leaves the assistant available", async () => {
  const manager = localSession(home);
  await Bun.write(
    join(home, "extensions", "broken.js"),
    "export default () => { throw Error('load failed') }",
  );
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager,
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  active.add(runtime);
  expect(runtime.services.resourceLoader.getExtensions().errors).toHaveLength(1);
  await runtime.session.bindExtensions({});
  faux.setResponses([reply("still usable")]);
  await runtime.session.prompt("hello");
  expect(runtime.session.getLastAssistantText()).toBe("still usable");
});

test("project settings, prompt and extensions do not override pia", async () => {
  const { cwd } = prepareHome(home);
  const project = join(cwd, ".pi");
  mkdirSync(join(project, "extensions"), { recursive: true });
  writeFileSync(join(project, "settings.json"), '{"defaultTools":["read"]}');
  writeFileSync(
    join(project, "extensions", "test.ts"),
    "export default () => { throw Error('unexpected extension') }",
  );
  writeFileSync(join(project, "APPEND_SYSTEM.md"), "UNTRUSTED");
  writeFileSync(join(home, "AGENTS.md"), "UNTRUSTED");
  writeFileSync(join(cwd, "AGENTS.md"), "my preferences");
  writeFileSync(join(cwd, "MEMORY.md"), "personal fact");
  writeFileSync(join(cwd, "TODO.md"), "follow up later");
  const { session, runtime } = await open("assistant", localSession(home));
  expect(session.systemPrompt).toStartWith("你是 pia，用户的个人助理");
  expect(session.systemPrompt).not.toContain("UNTRUSTED");
  expect(session.systemPrompt).toContain("my preferences");
  expect(session.systemPrompt).toContain("personal fact");
  expect(session.systemPrompt).toContain("follow up later");
  expect(session.getActiveToolNames()).toContain("bash");
  expect(runtime.services.resourceLoader.getExtensions().errors).toEqual([]);
  expect(runtime.services.agentDir).toBe(home);
  const worker = await open("worker", SessionManager.create(cwd, join(home, "sessions")));
  expect(worker.session.systemPrompt).not.toContain("personal fact");
  expect(worker.session.systemPrompt).not.toContain("follow up later");
  const shared = readFileSync(join(import.meta.dir, "../prompts/shared.md"), "utf8").trim();
  for (const role of [session, worker.session]) {
    expect(role.systemPrompt.split(shared)).toHaveLength(2);
    expect(role.systemPrompt).not.toContain("pia logs --since");
  }
});

test("a busy worker accepts steering and follow-up while the assistant answers", async () => {
  const { cwd, sessions } = prepareHome(home);
  const a = await open("assistant", localSession(home));
  const w = await open("worker", SessionManager.create(cwd, sessions));
  expect(w.session.systemPrompt).toStartWith("你是 pia 的执行助手");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  w.session.subscribe((event) => events.push(event.type));
  w.faux.setResponses([
    async () => {
      entered.resolve();
      await release.promise;
      return reply("first");
    },
    () => reply("adjusted"),
    () => reply("finished"),
  ]);
  const run = w.session.prompt("research");
  try {
    await entered.promise;
    expect(await w.session.steer("change direction")).toBe("queued");
    expect(await w.session.followUp("report")).toBe("queued");
    a.faux.setResponses([reply("available")]);
    await a.session.prompt("are you there?");
    expect(a.session.getLastAssistantText()).toBe("available");
    expect(w.session.isStreaming).toBe(true);
  } finally {
    release.resolve();
    await run;
  }
  expect(events).toContain("agent_settled");
  expect(w.session.getLastAssistantText()).toBe("finished");
  const inputs = w.session.messages.filter((m) => m.role === "user");
  expect(inputs).toHaveLength(3);
  expect(JSON.stringify(inputs[1])).toContain("change direction");
  expect(JSON.stringify(inputs[2])).toContain("report");
  expect(a.session.messages.filter((m) => m.role === "user")).toHaveLength(1);
  let modelInput = "";
  a.faux.appendResponses([
    (context) => {
      modelInput = JSON.stringify(context.messages.at(-1));
      return reply("report ready");
    },
  ]);
  await a.session.sendCustomMessage(
    {
      customType: "pia:worker",
      content: `[pia:worker] ${w.session.getLastAssistantText()}`,
      display: false,
      details: { taskId: "42" },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
  expect(modelInput).toContain("[pia:worker] finished");
  expect(JSON.parse(modelInput).role).toBe("user");
  expect(modelInput).not.toContain("change direction");
  expect(a.session.getLastAssistantText()).toBe("report ready");
  await a.runtime.dispose();
  active.delete(a.runtime);
  const restored = await open("assistant", localSession(home));
  const event = restored.session.messages.find((m) => m.role === "custom");
  expect(event).toMatchObject({ customType: "pia:worker", details: { taskId: "42" } });
});

test("a worker report arriving mid-turn follows the assistant reply exactly once", async () => {
  const { session, faux } = await open("assistant", localSession(home));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      entered.resolve();
      await release.promise;
      return reply("current answer");
    },
    reply("report received"),
  ]);
  const run = session.prompt("question");
  try {
    await entered.promise;
    await session.sendCustomMessage(
      { customType: "pia:worker", content: "[pia:worker] ready", display: false },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  } finally {
    release.resolve();
    await run;
  }
  expect(session.messages.filter((m) => m.role !== "system").map((m) => m.role)).toEqual([
    "user",
    "assistant",
    "custom",
    "assistant",
  ]);
  expect(session.getLastAssistantText()).toBe("report received");
  expect(faux.state.callCount).toBe(2);
});

test("Pi runs a real tool, then restores and forks history without changing the parent", async () => {
  const { cwd, sessions } = prepareHome(home);
  writeFileSync(join(cwd, "sample.txt"), "tool evidence");
  const a = await open("assistant", localSession(home));
  a.faux.setResponses([
    reply(fauxToolCall("read", { path: "sample.txt" }), { stopReason: "toolUse" }),
    reply("read done"),
  ]);
  await a.session.prompt("read sample.txt");
  const result = a.session.messages.find((m) => m.role === "toolResult");
  expect(JSON.stringify(result)).toContain("tool evidence");
  const file = a.session.sessionFile;
  if (!file) throw Error("Missing Pi session file");
  await a.runtime.dispose();
  active.delete(a.runtime);
  const fork = SessionManager.forkFrom(file, cwd, join(sessions, "workers"));
  const w = await open("worker", fork);
  expect(w.session.getLastAssistantText()).toBe("read done");
  w.faux.setResponses([reply("private notes")]);
  await w.session.prompt("investigate");
  expect(w.session.systemPrompt).toStartWith("你是 pia 的执行助手");
  expect(w.session.sessionFile).not.toBe(file);
  const restored = await open("assistant", localSession(home));
  expect(restored.session.sessionFile).toBe(file);
  expect(restored.session.getLastAssistantText()).toBe("read done");
  expect(JSON.stringify(restored.session.messages)).not.toContain("private notes");
});
