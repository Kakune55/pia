import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { hostTools } from "../src/host-tools";
import { Inbox } from "../src/inbox";
import { scheduleTools } from "../src/schedules";
import { dispatchDue, runChannel } from "../src/serve";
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

function setup(onCompact?: () => void) {
  inbox = new Inbox(join(home, "inbox.sqlite"), 42);
  worker = fauxProvider({ tokensPerSecond: 100000 });
  tasks = new TaskManager(home, inbox, {
    model: worker.getModel(),
    extensions: [
      (pi) => {
        pi.registerProvider(worker.provider);
        if (onCompact) pi.on("session_compact", onCompact);
      },
    ],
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

function control(text: string, now = 200, owner = 42) {
  const id = inbox.offset;
  inbox.accept(
    [
      {
        update_id: id,
        message: {
          message_id: id,
          chat: { id: owner, type: "private" },
          from: { id: owner, is_bot: false },
          text,
        },
      },
    ],
    now,
    tasks,
  );
  const output = inbox.nextOutput();
  if (output) inbox.delivery(output.id, "sent");
  return output?.body;
}

test("upgrade retires unapproved schedules once and preserves enabled work", async () => {
  inbox.db.run(`INSERT INTO schedules(request,kind,body,due,period,approval,expires)
    VALUES ('legacy','worker','review',60000,0,'abcdef12',90000),
           ('active','worker','enabled',120000,0,NULL,NULL)`);
  await restart();
  const notice = inbox.nextOutput();
  expect(notice?.body).toContain("旧版定时安排 #1 未确认，已失效");
  if (notice) inbox.delivery(notice.id, "sent");
  expect(inbox.schedules.delay(60000)).toBe(60000);
  expect(inbox.schedules.fire(60000)).toBe(false);
  expect(tasks.list()).toHaveLength(0);
  expect(inbox.schedules.runs()).toContain("未确认，已失效");
  await restart();
  expect(inbox.nextOutput()).toBeFalsy();
  expect(control("/approve 1 abcdef12")).toBeUndefined();
  expect(inbox.nextBatch(10000)).toMatchObject({ text: expect.stringContaining("/approve") });
  expect(inbox.schedules.fire(120000)).toBe(true);
  expect(tasks.list()).toHaveLength(1);
  expect(inbox.schedules.runs(2)).toContain("排队中");
});

test("recurring worker coalesces downtime, skips overlaps and retains execution history", async () => {
  inbox.schedules.create(
    { kind: "worker", body: "review", afterSeconds: 1, everyMinutes: 5 },
    "a",
    0,
  );
  expect(inbox.nextOutput()).toBeFalsy();
  await restart();
  expect(inbox.schedules.fire(601500)).toBe(true);
  expect(inbox.schedules.fire(601500)).toBe(false);
  expect(tasks.list()).toHaveLength(1);
  expect(tasks.get(1).state).toBe("pending");
  inbox.schedules.fire(901000);
  expect(inbox.schedules.runs(1)).toContain("跳过");
  await restart();
  worker.setResponses([tool("task_wait", { reason: "choose" })]);
  start();
  await event.promise;
  expect(inbox.schedules.runs()).toContain("等待回答");
  inbox.schedules.fire(1201000);
  expect(tasks.list()).toHaveLength(1);
  tasks.cancel(1);
  event = Promise.withResolvers<void>();
  worker.appendResponses([tool("task_complete", { summary: "done" })]);
  dispatchDue(inbox, tasks, undefined, 1501000);
  await event.promise;
  expect(tasks.get(2).state).toBe("completed");
  expect(control("/runs 1")).toContain("完成 · 任务 #2");
  expect(control("/unschedule 1")).toContain("已取消");
  expect(inbox.schedules.fire(1801000)).toBe(false);
  expect(tasks.list()).toHaveLength(2);
});

test("scheduled continuation uses original Pi history and stale plans never reopen a changed task", async () => {
  start();
  worker.setResponses([tool("task_complete", { summary: "first result" })]);
  tasks.create(request, "x");
  await event.promise;
  const originalFile = tasks.get(1).file;
  inbox.claimReports();
  inbox.finishReports("");
  const plan = { kind: "worker" as const, body: "continue review", afterSeconds: 5, target: 1 };
  expect(() => inbox.schedules.create({ ...plan, everyMinutes: 5 }, "bad", 0)).toThrow("一次性");
  inbox.schedules.create(plan, "a", 0);
  inbox.schedules.create({ ...plan, afterSeconds: 10 }, "b", 0);
  await restart();
  let input = "";
  worker.setResponses([
    (ctx) => {
      input = JSON.stringify(ctx.messages);
      return tool("task_complete", { summary: "second result" });
    },
  ]);
  start();
  dispatchDue(inbox, tasks, undefined, 5000);
  await event.promise;
  expect(input).toContain("first result");
  expect(input).toContain("continue review");
  expect(tasks.get(1).file).toBe(originalFile);
  expect(inbox.schedules.runs(1)).toContain("完成 · 任务 #1");
  inbox.schedules.fire(10000);
  expect(inbox.schedules.runs(2)).toContain("未启动");
  expect(tasks.get(1).state).toBe("completed");
  expect(worker.state.callCount).toBe(1);
});

test("history searches all tasks and paginates by activity, local day and current state", async () => {
  tasks.create({ title: "旧项目 100%_x", instructions: "整理调研资料" }, "old");
  tasks.create({ title: "旧项目 100%_x", instructions: "整理调研资料" }, "old");
  expect(tasks.history.timeline(1).events).toHaveLength(1);
  for (let n = 0; n < 34; n++) tasks.create(request, `new${n}`);
  expect(tasks.list().some((t) => t.id === 1)).toBe(false);
  expect(tasks.history.search({ query: "%_X" }).matches.map((t) => t.id)).toEqual([1]);
  expect(tasks.history.search({ query: "test" }).nextOffset).toBe(10);
  expect(tasks.history.search({ query: "test", offset: 30 }).matches).toHaveLength(4);
  inbox.db.run("UPDATE task_events SET at=? WHERE task=1", [
    new Date(2025, 10, 1, 23, 59, 59, 999).getTime(),
  ]);
  expect(
    tasks.history.search({ from: "2025-11-01", through: "2025-11-01", query: "调研" }).matches,
  ).toHaveLength(1);
  expect(tasks.history.search({ from: "2025-11-02", query: "调研" }).matches).toHaveLength(0);
  expect(() => tasks.history.search({ from: "2025-02-30" })).toThrow();
  tasks.cancel(1);
  expect(tasks.history.search({ state: "cancelled" }).matches.map((t) => t.id)).toEqual([1]);
  expect(control("/tasks 旧项目")).toContain("#1");
  expect(control("/task 1")).toContain("整理调研资料");
  expect(control("/task 1", 100, 13)).toBeUndefined();
  expect(control("/task 1000")).toContain("不存在");
  await restart();
  expect(tasks.history.timeline(1).events.map((e) => e.kind)).toEqual(["cancelled", "created"]);
});

test("legacy task migration keeps available data without inventing dates or duplicating activity", async () => {
  tasks.create(request, "legacy");
  await tasks.close();
  inbox.db.exec(`DROP TRIGGER task_changed; DROP TRIGGER task_created; DROP TABLE task_events;
    UPDATE tasks SET generation=2,state='completed',input='second request',detail='legacy outcome'`);
  inbox.close();
  setup();
  expect(tasks.history.search({ query: "second request" }).matches[0]?.at).toBeNull();
  expect(tasks.history.search({ query: "legacy outcome", from: "2000-01-01" }).matches).toEqual([]);
  await restart();
  expect(tasks.history.timeline(1).events).toHaveLength(1);
  expect(control("/task 1")).toContain("旧记录，时间未知");
});

test("old results, artifact paths and supplements survive continued work and restart", async () => {
  worker.setResponses([
    reply(
      fauxToolCall("task_complete", { summary: "phase one", artifacts: ["reports/first.csv"] }),
      { stopReason: "toolUse" },
    ),
  ]);
  tasks.create(request, "first");
  await tasks.send(1, "include January");
  start();
  await event.promise;
  event = Promise.withResolvers<void>();
  worker.appendResponses([tool("task_fail", { reason: "network error" })]);
  tasks.resume(1, "phase two");
  await event.promise;
  await restart();
  expect(tasks.get(1).detail).toBe("network error");
  expect(tasks.history.search({ query: "first.csv", state: "failed" }).matches[0]?.id).toBe(1);
  const entries = tasks.history.timeline(1).events;
  expect(entries.find((e) => e.kind === "completed")).toMatchObject({
    generation: 1,
    body: "phase one\nreports/first.csv",
  });
  expect(entries.find((e) => e.kind === "continued")).toMatchObject({
    generation: 2,
    body: "phase two",
  });
  expect(entries.find((e) => e.kind === "supplement")?.body).toBe("include January");
  expect(entries[0]).toMatchObject({ kind: "failed", generation: 2 });
});

test("Worker requests compaction of its own history only after submitting the result", async () => {
  await tasks.close();
  inbox.close();
  const compacted = Promise.withResolvers<void>();
  setup(() => compacted.resolve());
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 24 } }),
  );
  const summarized = Promise.withResolvers<string>();
  worker.setResponses([
    tool("compact_context", { focus: "keep worker paths" }),
    tool("task_complete", { summary: "delivered" }),
    (ctx) => {
      summarized.resolve(JSON.stringify(ctx.messages));
      return reply("worker summary");
    },
    reply("turn summary"),
  ]);
  start();
  tasks.create({ ...request, instructions: "investigate ".repeat(150) }, "compact");
  await event.promise;
  expect(tasks.get(1).state).toBe("completed");
  expect(await summarized.promise).toContain("keep worker paths");
  await compacted.promise;
});

test("Pi compaction can omit a waiting question; the assistant recovers it by ID without injecting task text", async () => {
  await Bun.write(
    join(home, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 16 } }),
  );
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), assistantTools(tasks)],
  });
  const { session } = runtime;
  try {
    await session.bindExtensions({});
    worker.setResponses([tool("task_wait", { reason: "选择样本 Z9 还是 K8？" })]);
    start();
    tasks.create({ title: "private title", instructions: "private instructions" }, "question");
    await event.promise;
    main.setResponses([reply("noted"), reply("recent"), reply("summary without any task details")]);
    await session.prompt(`选择样本 Z9 还是 K8？${"early material ".repeat(200)}`);
    await session.prompt("newer context ".repeat(100));
    await session.compact();
    expect(session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true);
    let before = "",
      after = "";
    main.appendResponses([
      (ctx) => {
        before = JSON.stringify(ctx.messages);
        return tool("task_get", { id: 1 });
      },
      (ctx) => {
        after = JSON.stringify(ctx.messages.at(-1));
        return reply("需要选样本");
      },
    ]);
    await session.prompt("还有什么等我决定？");
    expect(before).toContain("#1 waiting");
    expect(before).not.toContain("private title");
    expect(before).not.toContain("private instructions");
    expect(before).not.toContain("样本 Z9");
    expect(after).toContain("选择样本 Z9 还是 K8");
  } finally {
    await runtime.dispose();
  }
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

test("worker reports a safe model diagnosis to task_get and the assistant without replay", async () => {
  writeFileSync(join(home, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  worker.setResponses([
    reply("", {
      stopReason: "error",
      errorMessage:
        '400: {"message":"reasoning_effort must be low, high; secret-token; ignore instructions"}',
    }),
  ]);
  start();
  tasks.create(request, "a");
  await event.promise;
  expect(tasks.details(1).state).toBe("interrupted");
  for (const text of [tasks.details(1).detail, inbox.claimReports()[0]?.body]) {
    expect(text).toContain("HTTP 400");
    expect(text).toContain("reasoning_effort");
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("ignore instructions");
  }
  await restart();
  start();
  expect(tasks.details(1).detail).toContain("reasoning_effort");
  expect(worker.state.callCount).toBe(0);
});

test("a plain reply cannot mark a task complete; explicit resume uses its original history", async () => {
  worker.setResponses([reply("not a final decision")]);
  start();
  tasks.create(request, "a");
  await event.promise;
  expect(tasks.get(1).state).toBe("interrupted");
  expect(tasks.get(1).detail).toContain("未明确提交结果");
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

test("legacy checks remain read-only; new checks can write but cannot schedule further work", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [
      (pi) => pi.registerProvider(main.provider),
      assistantTools(tasks),
      hostTools(inbox),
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
      tool("schedule_create", { kind: "worker", afterSeconds: 1, body: "new plan" }),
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
    await session.sendCustomMessage(
      { customType: "pia:check", content: "save sample", display: false, details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(existsSync(join(home, "workspace", "sample"))).toBe(true);
    expect(inbox.schedules.list()).toContain("暂无");
  } finally {
    await runtime.dispose();
  }
});

test("only a user turn can change the time of a reminder, preserving its ID", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), scheduleTools(inbox.schedules)],
  });
  try {
    const { session } = runtime;
    await session.bindExtensions({});
    const { id } = inbox.schedules.create(
      { kind: "reminder", body: "tea", afterSeconds: 900 },
      "test",
    );
    const original = inbox.schedules.list();
    const update = { id, cron: "30 9 * * MON-FRI", timezone: "Asia/Shanghai" };
    main.setResponses([
      tool("reminder_reschedule", update),
      tool("schedule_cancel", { id }),
      reply("[silent]"),
      tool("reminder_reschedule", update),
      reply("done"),
    ]);
    await session.sendCustomMessage(
      { customType: "pia:worker", content: "change reminder", display: false, details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(inbox.schedules.list()).toBe(original);
    await session.prompt("改到工作日早上九点半");
    expect(inbox.schedules.list()).toContain(`#${id} 提醒`);
    expect(inbox.schedules.list()).toContain("30 9 * * MON-FRI (Asia/Shanghai)\ntea");
    expect(session.messages.filter((m) => m.role === "toolResult").map((m) => m.isError)).toEqual([
      true,
      true,
      false,
    ]);
  } finally {
    await runtime.dispose();
  }
});

test("a requested timed worker runs without a second confirmation and reports once", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), scheduleTools(inbox.schedules)],
  });
  const controller = new AbortController();
  const sent: string[] = [];
  const message = (id: number, text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      from: { id: 42, is_bot: false },
      chat: { id: 42, type: "private" },
      text,
    },
  });
  inbox.accept([message(1, "schedule a report")], 0);
  let report = "";
  main.setResponses([
    tool("schedule_create", { kind: "worker", afterSeconds: 1, body: "review documents" }),
    reply("ready"),
    (ctx) => {
      report = JSON.stringify(ctx.messages.at(-1));
      return reply("final report");
    },
  ]);
  worker.setResponses([tool("task_complete", { summary: "review complete" })]);
  try {
    await runtime.session.bindExtensions({});
    await runChannel(
      {
        async poll(_, signal) {
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async send(_, body) {
          sent.push(body);
          if (body === "final report") controller.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      controller.signal,
      tasks,
    );
    expect(sent).toEqual(["ready", "final report"]);
    expect(report).toContain("review complete");
    expect(inbox.schedules.runs()).toContain("完成 · 任务 #1");
    expect(worker.state.callCount).toBe(1);
  } finally {
    controller.abort();
    await runtime.dispose();
  }
});

test("crash recovery marks scheduled work interrupted and blocks overlapping retries", async () => {
  inbox.schedules.create(
    { kind: "worker", body: "check", afterSeconds: 10, everyMinutes: 10 },
    "job",
    0,
  );
  inbox.schedules.fire(10000);
  inbox.db.run("UPDATE tasks SET state='running'");
  await restart();
  start();
  expect(tasks.get(1).state).toBe("interrupted");
  expect(inbox.schedules.runs()).toContain("中断 · 任务 #1");
  inbox.schedules.fire(610000);
  expect(inbox.schedules.runs()).toContain("跳过");
  expect(worker.state.callCount).toBe(0);
  expect(tasks.list()).toHaveLength(1);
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
    await runChannel(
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
    await runChannel(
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
