import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Inbox } from "../src/inbox";
import { scheduleTools } from "../src/schedules";
import { runChannel } from "../src/serve";
import { localSession, openRuntime } from "../src/session";
import { Terminal, terminalTools } from "../src/terminal";

let dir: string;
let inbox: Inbox;
let terminal: Terminal;
let event: PromiseWithResolvers<void>;
const original = process.env.PI_CODING_AGENT_DIR;
function setup() {
  inbox = new Inbox(join(dir, "test.sqlite"), 42);
  terminal = new Terminal(inbox, dir);
  event = Promise.withResolvers<void>();
  terminal.onReport = () => event.resolve();
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pia-terminal-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  setup();
});
afterEach(async () => {
  await terminal.close();
  inbox.close();
  rmSync(dir, { recursive: true, force: true });
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
});
function message(id: number, text: string, owner = 42) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: owner, is_bot: false },
      chat: { id: owner, type: "private" },
      text,
    },
  };
}

test("unverified installation never asks for a restart based on command output", async () => {
  await terminal.close();
  terminal = new Terminal(inbox, dir, () => undefined);
  terminal.onReport = () => event.resolve();
  await terminal.start("pia-update:1", { command: "printf '目标：v999.0.0'", background: true });
  await event.promise;
  expect(inbox.nextOutput()?.body).toContain("无法核实已安装版本，未安排重启");
  expect(inbox.claimReports()).toEqual([]);
});

test("short commands return once, keep a bounded tail and do not repeat side effects", async () => {
  const args = {
    command: "printf x >> marker; head -c 90000 /dev/zero | tr '\\0' z; printf err >&2; exit 7",
  };
  const result = await terminal.start("a", args);
  expect(result).toMatchObject({ state: "failed", exitCode: 7, truncated: true });
  expect(terminal.read(1).output.length).toBe(32768);
  expect(terminal.read(1).output.endsWith("err")).toBe(true);
  expect(await terminal.start("a", args)).toEqual(result);
  expect(readFileSync(join(dir, "marker"), "utf8")).toBe("x");
  expect(inbox.claimReports()).toEqual([]);
});

test("busy command offers partial output, owner controls and cancellation exactly once", async () => {
  const result = await terminal.start("b", { command: "printf started; sleep 30", title: "slow" });
  expect(result).toMatchObject({ background: true, id: 1 });
  expect(terminal.read(1).output).toBe("started");
  expect(terminal.read(1).startedAt).toContain("GMT");
  expect(terminal.read(1).endedAt).toBeNull();
  expect(terminal.read(1).elapsedSeconds).toBeGreaterThanOrEqual(0);
  inbox.accept(
    [message(1, "/kill 1", 7), message(2, "/jobs"), message(3, "/stop")],
    0,
    undefined,
    terminal,
  );
  expect(inbox.nextOutput()?.body).toContain("slow");
  expect(terminal.read(1).state).toBe("running");
  inbox.accept([message(4, "/kill 1")], 0, undefined, terminal);
  await event.promise;
  expect(terminal.read(1).state).toBe("cancelled");
  expect(terminal.read(1).endedAt).toContain("GMT");
  expect(inbox.claimReports().map((r) => JSON.parse(r.body).state)).toEqual(["cancelled"]);
  inbox.finishReports("");
  expect(inbox.claimReports()).toEqual([]);
});

test("timeouts and service shutdown persist distinct outcomes; stale jobs never relaunch", async () => {
  await terminal.start("a", { command: "sleep 30", timeout: 1 });
  await event.promise;
  expect(terminal.read(1).state).toBe("timeout");
  await terminal.start("b", { command: "sleep 30" });
  await terminal.close();
  inbox.db.run("INSERT INTO jobs(request,title,state) VALUES ('c','lost','running')");
  inbox.close();
  setup();
  expect(inbox.claimReports().map((r) => JSON.parse(r.body).state)).toEqual([
    "timeout",
    "interrupted",
    "interrupted",
  ]);
  expect(terminal.stop(3)).toContain("已结束");
  expect(await terminal.start("c", { command: "exit 2" })).toMatchObject({ state: "interrupted" });
});

test("blocked Telegram Bash never enters the job queue", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home: dir,
    role: "assistant",
    manager: localSession(dir),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), terminalTools(terminal)],
  });
  try {
    await runtime.session.bindExtensions({});
    let result = "";
    main.setResponses([
      reply(fauxToolCall("bash", { command: `false && rm -rf '${dir}'` }), {
        stopReason: "toolUse",
      }),
      (ctx) => {
        result = JSON.stringify(ctx.messages.at(-1));
        return reply("stopped");
      },
    ]);
    await runtime.session.prompt("run");
    expect(result).toContain("pia 已拦截");
    expect(inbox.db.query("SELECT id FROM jobs").all()).toEqual([]);
    expect(inbox.claimReports()).toEqual([]);
  } finally {
    await runtime.dispose();
  }
});

test("a foreground answer consumes only its own already-read successful completion", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home: dir,
    role: "assistant",
    manager: localSession(dir),
    model: main.getModel(),
    extensions: [(pi) => pi.registerProvider(main.provider), terminalTools(terminal)],
  });
  const stop = new AbortController();
  const sent: string[] = [];
  let callback = "";
  try {
    await runtime.session.bindExtensions({});
    main.setResponses([
      reply(
        fauxToolCall("bash", {
          command: "until test -f release; do sleep .05; done; printf found",
          timeout: 3,
        }),
        { stopReason: "toolUse" },
      ),
      async () => {
        const wake = terminal.onReport;
        terminal.onReport = () => {
          wake?.();
          event.resolve();
        };
        writeFileSync(join(dir, "release"), "");
        await event.promise;
        return reply(fauxToolCall("terminal_read", { id: 1 }), { stopReason: "toolUse" });
      },
      () => {
        inbox.report(0, JSON.stringify({ id: 2, state: "failed", output: "other failure" }));
        return reply("found");
      },
      (ctx) => {
        callback = JSON.stringify(ctx.messages.at(-1));
        return reply("other failure");
      },
    ]);
    inbox.accept([message(1, "search")], 0);
    await runChannel(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          ),
        async send(_, text) {
          sent.push(text);
          if (sent.length === 2) stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
      undefined,
      terminal,
    );
    expect(terminal.read(1).state).toBe("completed");
    expect(sent).toEqual(["found", "other failure"]);
    expect(callback).toContain("other failure");
    expect(callback).not.toContain("found");
    expect(inbox.claimReports()).toEqual([]);
  } finally {
    await runtime.dispose();
  }
});

test("a silent foreground turn keeps its completed job report and never sends the marker", async () => {
  const main = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home: dir,
    role: "assistant",
    manager: localSession(dir),
    model: main.getModel(),
    extensions: [
      (pi) => pi.registerProvider(main.provider),
      terminalTools(terminal),
      scheduleTools(inbox.schedules),
    ],
  });
  const stop = new AbortController();
  const sent: string[] = [];
  const prompts: string[] = [];
  try {
    await runtime.session.bindExtensions({});
    main.setResponses([
      (ctx) => {
        prompts.push(JSON.stringify(ctx.messages.findLast((m) => m.role === "system")));
        return reply(fauxToolCall("bash", { command: "sleep .45; printf found" }), {
          stopReason: "toolUse",
        });
      },
      () => reply(" [silent] "),
      (ctx) => {
        prompts.push(JSON.stringify(ctx.messages.findLast((m) => m.role === "system")));
        inbox.report(0, JSON.stringify({ id: 2, state: "completed", output: "found" }));
        return reply("[silent]");
      },
      reply("found"),
    ]);
    inbox.accept([message(1, "search")], 0);
    await runChannel(
      {
        poll: (_, signal) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve([]))),
        async send(_, text) {
          sent.push(text);
          if (text === "found") stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
      undefined,
      terminal,
    );
    expect(sent).toEqual(["found"]);
    expect(prompts[0]).not.toContain("[silent]");
    expect(prompts[1]).toContain("[silent]");
    expect(main.state.callCount).toBe(4);
    expect(inbox.busy()).toBeUndefined();
  } finally {
    await runtime.dispose();
  }
});

const longRun = process.env.PIA_LONG_TEST === "1";
test(
  "Telegram Bash returns before exit, answers another message, then reports completion",
  async () => {
    const main = fauxProvider({ tokensPerSecond: 100000 });
    const runtime = await openRuntime({
      role: "assistant",
      home: dir,
      manager: localSession(dir),
      model: main.getModel(),
      extensions: [
        (pi) => pi.registerProvider(main.provider),
        scheduleTools(inbox.schedules),
        terminalTools(terminal),
      ],
    });
    const controller = new AbortController();
    let report = "";
    const sent: string[] = [];
    try {
      await runtime.session.bindExtensions({});
      main.setResponses([
        reply(
          fauxToolCall("bash", {
            command: longRun
              ? "printf partial; sleep 120; printf finished"
              : "printf partial; until test -f release; do sleep .05; done; printf finished",
            title: "wait",
            timeout: longRun ? 130 : 3,
          }),
          { stopReason: "toolUse" },
        ),
        () => {
          inbox.accept([message(2, "are you there?")], 0);
          return reply("started");
        },
        reply("still here"),
        (ctx) => {
          report = JSON.stringify(ctx.messages.at(-1));
          return reply("done");
        },
      ]);
      inbox.accept([message(1, "run")], 0);
      await runChannel(
        {
          poll: async (_, signal) =>
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(Error("closed"))),
            ),
          async send(_, text) {
            sent.push(text);
            if (sent.length === 2) {
              expect(terminal.read(1)).toMatchObject({ state: "running", output: "partial" });
              if (!longRun) writeFileSync(join(dir, "release"), "");
            }
            if (sent.length === 3) controller.abort();
            return { message_id: sent.length };
          },
        },
        42,
        runtime.session,
        inbox,
        AbortSignal.any([controller.signal, AbortSignal.timeout(longRun ? 135000 : 4300)]),
        undefined,
        terminal,
      );
      expect(sent).toEqual(["started", "still here", "done"]);
      expect(report).toContain("[pia:terminal]");
      expect(report).toContain("finished");
      expect(terminal.read(1).state).toBe("completed");
      if (longRun) expect(terminal.read(1).elapsedSeconds).toBeGreaterThanOrEqual(120);
      expect(inbox.claimReports()).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  },
  longRun ? 140000 : 5000,
);
