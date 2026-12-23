import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { localPeer } from "../src/channel";
import { credentialPath } from "../src/guard";
import { Inbox } from "../src/inbox";
import { QQ, qqAccount, verifyPeer } from "../src/qq";
import { runChannel } from "../src/serve";
import { localSession, openRuntime } from "../src/session";

const account = { appId: "123", appSecret: "test", userOpenid: "owner" };
const original = process.env.PI_CODING_AGENT_DIR;
let home: string;
let inbox: Inbox;
const open = () => new Inbox(join(home, "qq.sqlite"), localPeer, "QQ");
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-qq-"));
  process.env.PI_CODING_AGENT_DIR = home;
  inbox = open();
});
afterEach(() => {
  inbox.close();
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  rmSync(home, { recursive: true, force: true });
});

test("QQ credentials require private permissions and a stable bot and peer", () => {
  const file = join(home, "qq.json");
  expect(qqAccount(home)).toBeUndefined();
  writeFileSync(file, JSON.stringify(account), { mode: 0o600 });
  expect(credentialPath(home, file)).toBe(true);
  expect(qqAccount(home)).toEqual(account);
  chmodSync(file, 0o644);
  expect(() => qqAccount(home)).toThrow();
  new QQ(inbox, account);
  expect(() => new QQ(inbox, { ...account, userOpenid: "other" })).toThrow();
  expect(() => new QQ(inbox, { ...account, appId: "456" })).toThrow();
});

// Exercise the pinned SDK over loopback, including its actual event normalization and RESUME.
function gateway(
  onLogin: (send: (packet: object) => void, op: number) => void,
  post: (body: { content: string; msg_id?: string }) => Response,
) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, server) {
      if (server.upgrade(req)) return;
      switch (new URL(req.url).pathname) {
        case "/app/getAppAccessToken":
          return Response.json({ access_token: "local", expires_in: 7200 });
        case "/gateway":
          return Response.json({ url: `ws://127.0.0.1:${server.port}` });
        case "/v2/users/owner/messages":
          return post(await req.json());
        default:
          return new Response(null, { status: 404 });
      }
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
      },
      message(ws, data) {
        const { op } = JSON.parse(data.toString());
        if (op !== 2 && op !== 6) return;
        const send = (packet: object) => {
          ws.send(JSON.stringify(packet));
        };
        send({ op: 0, t: op === 2 ? "READY" : "RESUMED", s: 1, d: { session_id: "session" } });
        onLogin(send, op);
      },
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const create = () =>
    new QQBot({
      ...account,
      baseUrl,
      tokenBaseUrl: baseUrl,
      reconnect: { delays: [10] },
    });
  return { bot: create(), create, close: () => server.stop(true) };
}
function input(id: string, content: string, owner = "owner", group = false) {
  return {
    op: 0,
    s: 2,
    t: group ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
    d: {
      id,
      content,
      timestamp: new Date().toISOString(),
      author: { user_openid: owner, member_openid: owner },
    },
  };
}

test("QQ scanner fallback accepts the private terminal challenge only", async () => {
  let code = "";
  let push: ((packet: object) => void) | undefined;
  const g = gateway(
    (send) => {
      push = send;
    },
    () => Response.error(),
  );
  try {
    const peer = await verifyPeer(g.bot, AbortSignal.timeout(2000), (value) => {
      code = value;
      push?.(input("1", code, "group", true));
      push?.(input("2", "hello", "stranger"));
      push?.(input("3", code));
    });
    expect(peer).toBe("owner");
  } finally {
    await g.close();
  }
});

test("QQ reconnect, duplicate delivery, rollback and restart preserve one foreground reply; reports and reminders send proactively", async () => {
  const ops: number[] = [];
  const sent: unknown[] = [];
  const stop = new AbortController();
  const g = gateway(
    (send, op) => {
      ops.push(op);
      send(input("a", "ignore", "other"));
      send(input("b", "ignore", "owner", true));
      send(input("c", "hello"));
      if (ops.length === 1) send({ op: 7 });
    },
    (body) => {
      sent.push(body);
      if (sent.length === 3) stop.abort();
      return Response.json({ id: String(sent.length) });
    },
  );
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  try {
    const api = new QQ(inbox, account, g.bot);
    const done = new AbortController();
    g.bot.on("resumed", () => {
      expect(inbox.connectionStatus()).toContain("connected");
      done.abort();
    });
    await api.connect(AbortSignal.any([done.signal, AbortSignal.timeout(2000)]));
    expect(ops).toEqual([2, 6]);
    const batch = await api.poll(0, AbortSignal.timeout(500));
    if (Array.isArray(batch)) throw Error("missing input");
    expect(() =>
      batch.accept((rows) => {
        inbox.accept(rows);
        throw Error("rollback");
      }),
    ).toThrow("rollback");
    expect(inbox.offset).toBe(0);
    inbox.close();
    inbox = open();
    const resumed = new QQ(inbox, account, g.create());
    const saved = await resumed.poll(0, AbortSignal.timeout(500));
    if (Array.isArray(saved)) throw Error("not persisted");
    saved.accept((rows) => inbox.accept(rows, 0));
    inbox.notify("提醒", { id: 1, due: Date.now() });
    inbox.report(1, "{}");
    inbox.claimReports();
    inbox.finishReports("汇报");
    await runtime.session.bindExtensions({});
    faux.setResponses([fauxAssistantMessage("你好")]);
    await runChannel(
      resumed,
      localPeer,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
    );
    expect(inbox.offset).toBe(2);
    expect(sent).toMatchObject([
      { content: "提醒" },
      { content: "汇报" },
      { content: "你好", msg_id: "c" },
    ]);
    expect(sent.slice(0, 2).every((x) => !Object.hasOwn(x as object, "msg_id"))).toBe(true);
    expect(inbox.receipts()).toContain("qq:3");
  } finally {
    stop.abort();
    await runtime.dispose();
    await g.close();
  }
});

test("QQ missing receipts, proactive permission errors and rate limits are distinct", async () => {
  const g = gateway(
    () => {},
    ({ content }) => Response.json({}, { status: Number(content) }),
  );
  try {
    const api = new QQ(inbox, account, g.bot);
    await expect(api.send(1, "200")).rejects.toMatchObject({ reason: "missing receipt" });
    await expect(api.send(1, "403")).rejects.toMatchObject({ code: 400 });
    await expect(api.send(1, "429")).rejects.toMatchObject({ code: 429, retryAfter: 60 });
  } finally {
    await g.close();
  }
});
