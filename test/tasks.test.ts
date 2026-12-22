import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Inbox } from "../src/inbox";
import { scheduleTools } from "../src/schedules";
import { runTelegram } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { assistantTools } from "../src/task-tools";
import { TaskManager } from "../src/tasks";

const original = process.env.PI_CODING_AGENT_DIR;
let home: string;
let inbox: Inbox;
let tasks: TaskManager;
let worker: ReturnType<typeof fauxProvider>;
let event: PromiseWithResolvers<void>;
const request = { title: "test", instructions: "Read the sample." };

function tool(name: string, args: Record<string, string | number>) {
  return reply(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function setup() {
  inbox = new Inbox(join(home, "inbox.sqlite"), 42);
  worker = fauxProvider({ tokensPerSecond: 100000 });
  tasks = new TaskManager(home, inbox, {
    model: worker.getModel(),
    extensions: [(pi) => pi.registerProvider(worker.provider)],
  });
  event = Promise.withResolvers<void>();
}

function start() {
  tasks.start(() => event.resolve());
}

async function restart() {
  await tasks.close();
  inbox.close();
  setup();
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-tasks-"));
  process.env.PI_CODING_AGENT_DIR = home;
  prepareHome(home);
  setup();
});
afterEach(async () => {
  await tasks.close();
  inbox.close();
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  rmSync(home, { recursive: true, force: true });
});

test("idempotent creation, waiting, resume and durable result across restarts", async () => {
  tasks.create(request, "key");
  tasks.create(request, "key");
  expect(tasks.list()).toHaveLength(1);
  await restart();
  worker.setResponses([tool("task_wait", { reason: "Which sample?" })]);
  start();
  await event.promise;
  const waiting = tasks.get(1);
  expect(waiting.state).toBe("waiting");
  expect(worker.state.callCount).toBe(1);
  expect(inbox.claimReports()[0]?.body).toContain("Which sample?");
  inbox.finishReports("");
  await restart();
  let prompt = "";
  worker.setResponses([
    (ctx) => {
      prompt = JSON.stringify(ctx.messages);
      return tool("task_complete", { summary: "sample A checked" });
    },
  ]);
  start();
  expect(tasks.get(1).state).toBe("waiting");
  await tasks.send(1, "sample A");
  await event.promise;
  expect(tasks.get(1).file).toBe(waiting.file);
  expect(prompt).toContain("Which sample?");
  expect(prompt).toContain("sample A");
  expect(tasks.get(1).state).toBe("completed");
  await restart();
  start();
  expect(worker.state.callCount).toBe(0);
  expect(inbox.claimReports()[0]?.body).toContain("sample A checked");
  inbox.finishReports("done");
  expect(inbox.nextOutput()?.body).toBe("done");
});

test("mid-task messages do not block, and steering reaches the worker before it can finish", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let next = "";
  worker.setResponses([
    tool("task_message", { text: "found a sample" }),
    async () => {
      entered.resolve();
      await release.promise;
      return tool("task_complete", { summary: "stale" });
    },
    (ctx) => {
      next = JSON.stringify(ctx.messages);
      return tool("task_complete", { summary: "updated" });
    },
  ]);
  start();
  tasks.create(request, "a");
  await entered.promise;
  expect(inbox.claimReports()[0]?.body).toContain("found a sample");
  inbox.finishReports("");
  expect(tasks.get(1).state).toBe("running");
  event = Promise.withResolvers<void>();
  try {
    expect(await tasks.send(1, "also check B")).toBe("queued");
  } finally {
    release.resolve();
  }
  await event.promise;
  expect(next).toContain("also check B");
  expect(tasks.get(1).detail).toBe("updated");
  expect(inbox.claimReports()).toHaveLength(1);
});

test("cancelling through Telegram stops a busy worker and suppresses late reports", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  worker.setResponses([
    async () => {
      entered.resolve();
      await release.promise;
      return tool("task_complete", { summary: "stale" });
    },
  ]);
  start();
  tasks.create(request, "busy");
  await entered.promise;
  const command = (id: number, text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      from: { id: 42, is_bot: false },
      chat: { id: 42, type: "private" },
      text,
    },
  });
  inbox.accept([command(1, "/tasks"), command(2, "/cancel 1")], 0, tasks);
  release.resolve();
  expect(inbox.nextOutput()?.body).toContain("[running]");
  expect(inbox.nextOutput()?.body).toContain("已取消");
  await tasks.close();
  expect(tasks.get(1).state).toBe("cancelled");
  expect(inbox.claimReports()).toHaveLength(0);
  expect(() => tasks.resume(1, "retry")).toThrow();
});

test("crash recovery does not replay a worker with uncertain side effects", async () => {
  tasks.create(request, "a");
  inbox.db.run("UPDATE tasks SET state='running'");
  await restart();
  start();
  expect(tasks.get(1).state).toBe("interrupted");
  expect(worker.state.callCount).toBe(0);
  expect(inbox.claimReports()[0]?.body).toContain("中断");
});

test("at most two workers run and queued instructions reach the next free worker", async () => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const third = Promise.withResolvers<string>();
  let count = 0;
  async function hold() {
    if (++count === 2) entered.resolve();
    await release.promise;
    return tool("task_complete", { summary: "done" });
  }
  worker.setResponses([
    hold,
    hold,
    (ctx) => {
      third.resolve(JSON.stringify(ctx.messages));
      return tool("task_complete", { summary: "third" });
    },
  ]);
  start();
  for (const key of ["a", "b", "c"]) tasks.create(request, key);
  try {
    await entered.promise;
    expect(tasks.get(3).state).toBe("pending");
    expect(tasks.get(1).file).not.toBe(tasks.get(2).file);
    await tasks.send(3, "new priority");
  } finally {
    release.resolve();
  }
  expect(await third.promise).toContain("new priority");
});

test("a plain reply cannot mark a task complete; explicit resume uses its original history", async () => {
  worker.setResponses([reply("not a final decision")]);
  start();
  tasks.create(request, "a");
  await event.promise;
  expect(tasks.get(1).state).toBe("interrupted");
  const file = tasks.get(1).file;
  event = Promise.withResolvers<void>();
  worker.appendResponses([tool("task_complete", { summary: "confirmed" })]);
  tasks.resume(1, "verify current status");
  await event.promise;
  expect(tasks.get(1)).toMatchObject({ state: "completed", file, detail: "confirmed" });
});

test("terminal tool blocks further writes in the same model response", async () => {
  worker.setResponses([
    reply(
      [
        fauxToolCall("task_fail", { reason: "no data" }),
        fauxToolCall("write", { path: "unexpected", content: "late write" }),
      ],
      { stopReason: "toolUse" },
    ),
  ]);
  start();
  tasks.create(request, "a");
  await event.promise;
  expect(tasks.get(1).state).toBe("failed");
  expect(existsSync(join(home, "workspace", "unexpected"))).toBe(false);
  expect(worker.state.callCount).toBe(1);
});

test("scheduled checks block writes and delegation; ordinary turns regain tools", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [
      (pi) => pi.registerProvider(main.provider),
      assistantTools(tasks),
      scheduleTools(inbox.schedules),
    ],
  });
  const { session } = runtime;
  try {
    await session.bindExtensions({});
    const write = tool("write", { path: "sample", content: "ok" });
    main.setResponses([
      write,
      tool("task_create", request),
      tool("system_status", {}),
      reply("[silent]"),
      write,
      reply("done"),
    ]);
    await session.sendCustomMessage(
      { customType: "pia:scheduled", content: "check", display: false, details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(existsSync(join(home, "workspace", "sample"))).toBe(false);
    expect(tasks.list()).toHaveLength(0);
    const results = session.messages.filter((m) => m.role === "toolResult");
    expect(results.map((r) => r.isError)).toEqual([true, true, false]);
    expect(JSON.stringify(results[2])).toContain("usedPercent");
    await session.prompt("[pia:check] user supplied text");
    expect(existsSync(join(home, "workspace", "sample"))).toBe(true);
  } finally {
    await runtime.dispose();
  }
});

test("a timer created during a busy turn wakes delivery; a queued check waits for the assistant", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), scheduleTools(inbox.schedules)],
  });
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const sent: string[] = [];
  let check = "";
  try {
    await runtime.session.bindExtensions({});
    main.setResponses([
      tool("schedule_create", { kind: "reminder", afterSeconds: 1, body: "tea" }),
      async () => {
        inbox.schedules.create({ kind: "check", afterSeconds: 1, body: "disk" }, "check", 0);
        await release.promise;
        return reply("created");
      },
      (ctx) => {
        check = JSON.stringify(ctx.messages.at(-1));
        return reply("disk full");
      },
    ]);
    inbox.accept(
      [
        {
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 42, is_bot: false },
            chat: { id: 42, type: "private" },
            text: "tea please",
          },
        },
      ],
      0,
    );
    await runTelegram(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("shutdown"))),
          ),
        async send(_, body) {
          sent.push(body);
          release.resolve();
          if (sent.length === 3) controller.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      controller.signal,
    );
    expect(sent[0]).toContain("tea");
    expect(sent.slice(1)).toEqual(["created", "disk full"]);
    expect(check).toContain("[pia:check]");
    expect(check).toContain("disk");
    expect(inbox.claimReports()).toEqual([]);
  } finally {
    release.resolve();
    await runtime.dispose();
  }
});

test("Telegram user gets an immediate response and a later assistant-authored report", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), assistantTools(tasks)],
  });
  const release = Promise.withResolvers<void>();
  const sent: string[] = [];
  const controller = new AbortController();
  let workerInput = "";
  let reportInput = "";
  try {
    await runtime.session.bindExtensions({});
    main.setResponses([
      tool("task_create", request),
      reply("delegated"),
      (ctx) => {
        reportInput = JSON.stringify(ctx.messages.at(-1));
        return reply("your report is ready");
      },
    ]);
    worker.setResponses([
      async (ctx) => {
        workerInput = JSON.stringify(ctx);
        await release.promise;
        return tool("task_complete", { summary: "worker result" });
      },
    ]);
    inbox.accept(
      [
        {
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 42, is_bot: false },
            chat: { id: 42, type: "private" },
            text: "private chat: research",
          },
        },
      ],
      0,
    );
    await runTelegram(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("shutdown"))),
          ),
        async send(_, body) {
          sent.push(body);
          if (sent.length === 1) release.resolve();
          if (sent.length === 2) controller.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      controller.signal,
      tasks,
    );
    expect(sent).toEqual(["delegated", "your report is ready"]);
    expect(workerInput).not.toContain("private chat");
    expect(workerInput).not.toContain("task_create");
    expect(reportInput).toContain("[pia:worker]");
    expect(reportInput).toContain("worker result");
    expect(tasks.get(1).state).toBe("completed");
  } finally {
    release.resolve();
    await runtime.dispose();
  }
});
