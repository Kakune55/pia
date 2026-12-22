import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { Inbox } from "../src/inbox";
import { runTelegram } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { Telegram } from "../src/telegram";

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

async function open(role: "assistant" | "worker", manager: SessionManager) {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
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
    await runTelegram(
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
    await runTelegram(api, 42, session, inbox, controller.signal);
    expect(sent[0]).toContain("正在处理");
    expect(sent[1]).toContain("停止");
    expect(sent).toHaveLength(2);
    expect(session.isStreaming).toBe(false);
  } finally {
    release.resolve();
    inbox.close();
  }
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
  const { session, runtime } = await open("assistant", localSession(home));
  expect(session.systemPrompt).toStartWith("你是 pia，用户的个人助理");
  expect(session.systemPrompt).not.toContain("UNTRUSTED");
  expect(session.systemPrompt).toContain("my preferences");
  expect(session.systemPrompt).toContain("personal fact");
  expect(session.getActiveToolNames()).toContain("bash");
  expect(runtime.services.resourceLoader.getExtensions().errors).toEqual([]);
  expect(runtime.services.agentDir).toBe(home);
  const worker = await open("worker", SessionManager.create(cwd, join(home, "sessions")));
  expect(worker.session.systemPrompt).not.toContain("personal fact");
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
