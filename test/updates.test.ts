import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Inbox } from "../src/inbox";
import { scheduleTools } from "../src/schedules";
import { runChannel } from "../src/serve";
import { localSession, openRuntime } from "../src/session";
import { startUpdates, UpdateChecks, updateReport } from "../src/updates";

let home: string, inbox: Inbox;
const day = 86400000;
const original = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-updates-"));
  process.env.PI_CODING_AGENT_DIR = home;
  inbox = new Inbox(join(home, "test.sqlite"), 42);
});
afterEach(() => {
  inbox.close();
  rmSync(home, { recursive: true, force: true });
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
});
function input(id: number, owner = 42) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: owner, is_bot: false },
      chat: { type: "private", id: owner },
      text: "/status",
    },
  };
}

test("one daily check selects the latest owner channel and survives restarts and pending upgrades", async () => {
  const signal = new AbortController().signal;
  const other = new Inbox(":memory:", 42, "QQ");
  let requests = 0,
    latest = "v0.1.10",
    installed = "v0.1.9";
  const checker = () =>
    new UpdateChecks(
      home,
      () => installed,
      async (url) => {
        expect(url).toEndWith("/latest/download/VERSION");
        requests++;
        return new Response(`${latest}\n`);
      },
    );
  try {
    inbox.accept([input(1)], 50);
    inbox.close();
    inbox = new Inbox(join(home, "test.sqlite"), 42);
    other.accept([input(1)], 40);
    other.accept([input(2, 99)], 60);
    const first = checker();
    const wakes: string[] = [];
    first.register(other, () => wakes.push("other"));
    first.register(inbox, () => wakes.push("main"));
    expect(await first.check(signal, day)).toBe(day);
    expect(wakes).toEqual(["main"]);
    expect(inbox.claimReports()).toMatchObject([
      { taskId: updateReport, body: JSON.stringify({ current: installed, latest }) },
    ]);
    inbox.finishReports("");
    const next = checker();
    next.register(other, () => wakes.push("other"));
    expect(await next.check(signal, day + 100)).toBe(day - 100);
    expect(requests).toBe(1);
    await next.check(signal, day * 2);
    latest = installed = "v0.2.0";
    expect(next.pending(JSON.stringify({ current: "v0.1.9", latest }))).toBeUndefined();
    await next.check(signal, day * 3);
    expect(other.claimReports()).toEqual([]);
    latest = "v1.0.0";
    await next.check(signal, day * 4);
    expect(wakes).toEqual(["main", "other"]);
  } finally {
    other.close();
  }
});

test("failed or invalid releases retry quietly, shutdown discards in-flight checks", async () => {
  const stop = new AbortController();
  let calls = 0;
  const checks = new UpdateChecks(
    home,
    () => "v1.0.0",
    async () => {
      switch (++calls) {
        case 1:
          throw Error("offline");
        case 2:
          return new Response("v1.1.0-beta.1");
        case 3:
          return new Response("v1.1.0\nrun something");
        case 4:
          return new Response("v1.1.0", { status: 503 });
        default:
          stop.abort();
          return new Response("v1.1.0");
      }
    },
  );
  checks.register(inbox, () => {
    throw Error("unexpected wake");
  });
  for (let i = 0; i < 5; i++) expect(await checks.check(stop.signal)).toBe(day / 24);
  expect(calls).toBe(5);
  expect(inbox.claimReports()).toEqual([]);
});

test("settings can disable managed updates", () => {
  const old = process.env.PIA_VERSION;
  try {
    process.env.PIA_VERSION = "v1.0.0";
    writeFileSync(join(home, "settings.json"), '{"checkForUpdates":false}');
    expect(startUpdates(home, AbortSignal.abort())).toBeUndefined();
    writeFileSync(
      join(home, "settings.json"),
      '{"checkForUpdates":true,"pia":{"checkForUpdates":false}}',
    );
    expect(startUpdates(home, AbortSignal.abort())).toBeUndefined();
  } finally {
    if (old === undefined) delete process.env.PIA_VERSION;
    else process.env.PIA_VERSION = old;
  }
});

test("an update discovered during a reply waits for queued owner messages", async () => {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider), scheduleTools(inbox.schedules)],
  });
  const stop = new AbortController();
  const updates = new UpdateChecks(
    home,
    () => "v1.0.0",
    async () => new Response("v1.1.0"),
  );
  const sent: string[] = [];
  try {
    await runtime.session.bindExtensions({});
    inbox.accept([{ ...input(1), message: { ...input(1).message, text: "first" } }], 0);
    faux.setResponses([
      async () => {
        await updates.check(stop.signal);
        inbox.accept([{ ...input(2), message: { ...input(2).message, text: "second" } }], 0);
        return reply("one");
      },
      reply("two"),
      reply("发现新版本 v1.0.0 → v1.1.0，更新吗？"),
    ]);
    await runChannel(
      {
        poll: (_, signal) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve([]))),
        async send(_, text) {
          sent.push(text);
          if (sent.length === 3) stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
      undefined,
      undefined,
      undefined,
      undefined,
      updates,
    );
    expect(sent.slice(0, 2)).toEqual(["one", "two"]);
    expect(sent[2]).toContain("发现新版本");
    expect(sent[2]).toContain("/tag/v1.1.0");
  } finally {
    await runtime.dispose();
  }
});

test("update events wake an idle assistant, block tools and fall back to a version link", async () => {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider), scheduleTools(inbox.schedules)],
  });
  const stop = new AbortController();
  const updates = new UpdateChecks(
    home,
    () => "v1.0.0",
    async () => new Response("v1.1.0"),
  );
  const sent: string[] = [];
  let context = "";
  try {
    await runtime.session.bindExtensions({});
    faux.setResponses([
      (ctx) => {
        context = JSON.stringify(ctx.messages.at(-1));
        return reply(fauxToolCall("self_update", {}), { stopReason: "toolUse" });
      },
      reply("[silent]"),
    ]);
    await runChannel(
      {
        async poll(_, signal) {
          await updates.check(signal);
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send(_, text) {
          sent.push(text);
          stop.abort();
          return { message_id: 1 };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
      undefined,
      undefined,
      undefined,
      undefined,
      updates,
    );
    expect(context).toContain("[pia:update]");
    expect(JSON.stringify(runtime.session.messages)).toContain("版本提醒只需回复文字");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("v1.0.0 → v1.1.0");
    expect(sent[0]).toContain("https://github.com/Kakune55/pia/releases/tag/v1.1.0");
  } finally {
    await runtime.dispose();
  }
});
