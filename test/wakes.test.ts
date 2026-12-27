import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Events } from "../src/events";
import { Inbox } from "../src/inbox";
import { wakeReport } from "../src/reports";
import { dispatchDue, runChannel } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { wakeCommand } from "../src/settings";
import { TaskManager } from "../src/tasks";
import { buildReport } from "../src/usage-index";
import { wakeTool } from "../src/wakes";

const prev = process.env.PI_CODING_AGENT_DIR;
let home: string, inbox: Inbox, tasks: TaskManager, faux: ReturnType<typeof fauxProvider>;
let tools: string[];
const at = "2030-01-01T10:00:00+08:00";
const start = Date.parse(at) - 300000;
function setup() {
  inbox = new Inbox(join(home, "test.sqlite"), 42);
  faux = fauxProvider({ tokensPerSecond: 100000 });
  tools = [];
  tasks = new TaskManager(home, inbox, {
    model: faux.getModel(),
    extensions: [
      (pi) => {
        pi.registerProvider(faux.provider);
        pi.on("before_agent_start", async () => {
          tools = pi.getActiveTools();
        });
      },
    ],
  });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-wakes-"));
  process.env.PI_CODING_AGENT_DIR = home;
  prepareHome(home);
  setup();
});
afterEach(async () => {
  await tasks.close();
  inbox.close();
  if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prev;
  rmSync(home, { recursive: true, force: true });
});
function due(note: string) {
  tasks.wakes.save(
    note,
    { note, at: "2020-01-01T10:00:00Z" },
    undefined,
    Date.parse("2020-01-01T09:00:00Z"),
  );
}
test("one-shot wake management, global pause, explicit time zone and owner cancellation", () => {
  const w = tasks.wakes;
  expect(w.list().enabled).toBe(true);
  expect(w.delay()).toBeUndefined();
  expect(() => w.save("k", { note: "n", at }, undefined, start + 1)).toThrow("5 分钟");
  expect(() => w.save("k", { note: "n", at: at.slice(0, 19) }, undefined, start)).toThrow("时区");
  const first = w.save("k", { note: "one", at }, undefined, start);
  expect(w.save("k", { note: "duplicate", at }, undefined, start)).toEqual(first);
  w.save("u", { note: "edited" }, first.id, start);
  w.save("u", { at: "2030-01-02T10:00:00+08:00" }, first.id, start);
  expect(w.list().items[0]?.note).toBe("edited");
  due("two");
  wakeCommand(home, ["off"]);
  tasks.start(() => {});
  dispatchDue(inbox, tasks);
  expect(w.running).toBe(0);
  expect(w.list().items).toHaveLength(2);
  expect(() => due("three")).toThrow("关闭");
  const message = (id: number, owner: number, text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      from: { id: owner, is_bot: false },
      chat: { type: "private", id: owner },
      text,
    },
  });
  inbox.accept([message(1, 7, "/unwake 2"), message(2, 42, "/wakes")], 0, tasks);
  expect(inbox.nextOutput()?.body).toContain("two");
  inbox.accept([message(3, 42, "/unwake 2")], 0, tasks);
  expect(w.list().recent[0]?.state).toBe("cancelled");
  expect(wakeCommand(home, ["on"])).toContain("开启");
  expect(faux.state.callCount).toBe(0);
});

test("late wake after restart sees shared context, can reschedule and finish silently without durable history", async () => {
  due("check release");
  await tasks.close();
  inbox.close();
  setup();
  const { cwd, sessions } = prepareHome(home);
  writeFileSync(join(cwd, "TODO.md"), "pending report");
  writeFileSync(join(cwd, "MEMORY.md"), "known fact");
  const done = Promise.withResolvers<void>();
  let prompt = "";
  faux.setResponses([
    (ctx) => {
      prompt = JSON.stringify(ctx.messages);
      return reply(fauxToolCall("wake", { action: "create", note: "check later", at }), {
        stopReason: "toolUse",
      });
    },
    reply("[silent]"),
  ]);
  tasks.start(() => done.resolve());
  dispatchDue(inbox, tasks);
  await done.promise;
  expect(prompt).toContain("pending report");
  expect(prompt).toContain("known fact");
  expect(prompt).toContain("check release");
  expect(prompt).toContain("下一次 Wake 看不到本次会话");
  expect(prompt).not.toContain("## 自主跟进");
  expect(tools).toContain("wake");
  expect(tools).not.toContain("task_create");
  expect(tools).not.toContain("send_file");
  expect(tasks.wakes.list().recent[0]?.state).toBe("completed");
  expect(tasks.wakes.list().items[0]?.note).toBe("check later");
  expect(inbox.claimReports()).toEqual([]);
  expect(inbox.nextOutput()).toBeNull();
  expect(readFileSync(join(home, "usage-wake.jsonl"), "utf8")).not.toMatch(
    /check later|silent|known fact/,
  );
  expect(buildReport(home, { role: "wake" }).summary.records).toBe(2);
  expect(buildReport(home, { role: "assistant" }).summary.records).toBe(0);
  expect(
    readdirSync(sessions, { recursive: true, encoding: "utf8" }).filter((x) =>
      x.endsWith(".jsonl"),
    ),
  ).toEqual([]);
});

test("scheduled and event workers both precede overdue wakes on startup", async () => {
  due("first");
  due("second");
  const events = new Events(inbox, tasks);
  events.create("build", "worker", "check", false);
  events.receiver("build")?.({}, "one");
  inbox.db.run("UPDATE arrivals SET received=0");
  inbox.schedules.create({ kind: "worker", body: "scheduled", afterSeconds: 10 }, "timer", 0);
  tasks.start(() => {});
  dispatchDue(inbox, tasks, events);
  expect(tasks.runningCount()).toBe(2);
  expect(tasks.wakes.running).toBe(0);
  await tasks.close();
});

test("a second due batch for the same event also precedes Wake", async () => {
  const events = new Events(inbox, tasks);
  events.create("build", "worker", "check", false);
  const emit = events.receiver("build");
  for (let n = 0; n < 11; n++) expect(emit?.({}, String(n))).toBe(true);
  due("later");
  tasks.start(() => {});
  dispatchDue(inbox, tasks, events, Date.now() + 3000);
  expect(tasks.runningCount()).toBe(2);
  expect(tasks.wakes.running).toBe(0);
  await tasks.close();
});

test("queued workers take priority over overdue wakes within the shared limit", async () => {
  due("first");
  due("second");
  tasks.create({ title: "worker", instructions: "check" }, "job");
  tasks.start(() => {});
  dispatchDue(inbox, tasks);
  expect(tasks.runningCount()).toBe(1);
  expect(tasks.wakes.running).toBe(1);
  expect(
    tasks.wakes
      .list()
      .items.map((w) => w.state)
      .sort(),
  ).toEqual(["pending", "running"]);
  await tasks.close();
});

test("wake shares the two worker slots and cancellation frees a slot", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    finished = Promise.withResolvers<void>();
  const hold = async () => {
    entered.resolve();
    await release.promise;
    return reply("[silent]");
  };
  faux.setResponses([hold, hold, reply("[silent]")]);
  due("first");
  due("second");
  due("third");
  tasks.start(() => {
    if (!tasks.wakes.list().items.length) finished.resolve();
  });
  tasks.wakes.onChange = () => dispatchDue(inbox, tasks);
  dispatchDue(inbox, tasks);
  await entered.promise;
  expect(tasks.wakes.running).toBe(2);
  expect(tasks.wakeDelay()).toBeUndefined();
  tasks.wakes.cancel(1);
  release.resolve();
  await finished.promise;
  expect(tasks.wakes.list().recent.filter((r) => r.state === "cancelled")).toHaveLength(1);
  expect(inbox.claimReports()).toEqual([]);
});

test("an interrupted wake is reported once, and model errors do not replay or leak details", async () => {
  due("interrupted");
  inbox.db.run("UPDATE wakes SET state='running'");
  await tasks.close();
  inbox.close();
  setup();
  expect(inbox.claimReports()[0]).toMatchObject({ taskId: wakeReport });
  inbox.finishReports("");
  due("fail");
  const done = Promise.withResolvers<void>();
  faux.setResponses([reply("", { stopReason: "error", errorMessage: "private-error" })]);
  tasks.start(() => done.resolve());
  dispatchDue(inbox, tasks);
  await done.promise;
  const reports = inbox.claimReports();
  expect(reports).toHaveLength(1);
  expect(reports[0]?.body).toContain("failed");
  expect(reports[0]?.body).not.toContain("private-error");
  expect(faux.state.callCount).toBe(1);
  expect(tasks.wakes.list().items).toEqual([]);
});

test("foreground stays responsive during wake; only the assistant decides what gets sent", async () => {
  writeFileSync(join(home, "settings.json"), '{"pia":{"messageDebounce":0}}');
  const enter = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), wakeTool(tasks.wakes)],
  });
  const stop = new AbortController(),
    sent: string[] = [];
  let report = "";
  try {
    await runtime.session.bindExtensions({});
    due("check news");
    faux.setResponses([
      async () => {
        enter.resolve();
        await release.promise;
        return reply("private progress");
      },
    ]);
    main.setResponses([
      (ctx) => {
        const prompt = JSON.stringify(ctx.messages[0]);
        expect(prompt).toContain("## 自主跟进");
        expect(prompt).toContain("不另设唤醒轮询");
        expect(prompt).not.toContain("[silent]");
        return reply("foreground");
      },
      (ctx) => {
        report = JSON.stringify(ctx.messages);
        return reply("final");
      },
    ]);
    await runChannel(
      {
        async poll(offset, signal) {
          if (offset)
            return new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(Error("closed"))),
            );
          await enter.promise;
          return [
            {
              update_id: 1,
              message: {
                message_id: 1,
                chat: { type: "private", id: 42 },
                from: { id: 42, is_bot: false },
                text: "hello",
              },
            },
          ];
        },
        async send(_, text) {
          sent.push(text);
          if (sent.length === 1) release.resolve();
          else stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]),
      tasks,
    );
    expect(sent).toEqual(["foreground", "final"]);
    expect(report).toContain("pia:wake");
    expect(report).toContain("不会自动补发");
    expect(report).toContain("private progress");
  } finally {
    release.resolve();
    await runtime.dispose();
  }
}, 10000);
