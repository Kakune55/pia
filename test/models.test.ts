import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { queryChannels, reloadChannels, requestModel, startAdmin } from "../src/admin";
import { hostTools } from "../src/host-tools";
import { Inbox } from "../src/inbox";
import { catalog, ModelControl, selectWorker, updateCatalog } from "../src/models";
import { Restarts } from "../src/restart";
import { scheduleTools } from "../src/schedules";
import { runChannel } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { TaskManager } from "../src/tasks";
import { Terminal } from "../src/terminal";

let home: string, inbox: Inbox;
const original = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-models-"));
  process.env.PI_CODING_AGENT_DIR = home;
  prepareHome(home);
  inbox = new Inbox(join(home, "test.sqlite"), 42);
});
afterEach(() => {
  inbox.close();
  rmSync(home, { recursive: true, force: true });
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
});
function provider() {
  return fauxProvider({
    provider: "example",
    tokensPerSecond: 100000,
    models: [{ id: "small" }, { id: "org/large", reasoning: true }],
  });
}
async function open(faux: ReturnType<typeof provider>, resume = false) {
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: resume ? undefined : faux.getModel(),
    extensions: [
      (pi) => pi.registerProvider(faux.provider),
      hostTools(inbox),
      scheduleTools(inbox.schedules),
    ],
  });
  await runtime.session.bindExtensions({});
  return runtime;
}
function input(id: number, text: string, owner = 42, forward = false) {
  return {
    update_id: id,
    message: {
      message_id: id,
      chat: { id: owner, type: "private" },
      from: { id: owner, is_bot: false },
      text,
      forward_origin: forward ? {} : undefined,
    },
  };
}

test("model-requested compaction waits for the answer and usage stays local", async () => {
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 256 } }),
  );
  const faux = provider();
  const runtime = await open(faux);
  const session = runtime.session;
  const stop = new AbortController();
  const sent: string[] = [];
  let summary = "";
  const compacted = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (event.type === "compaction_end") compacted.resolve();
  });
  try {
    faux.setResponses([
      reply("old"),
      reply("recent"),
      reply(fauxToolCall("compact_context", { focus: "preserve XYZ" }), { stopReason: "toolUse" }),
      reply("done"),
      (ctx) => {
        summary = JSON.stringify(ctx.messages);
        return reply("summary XYZ");
      },
      reply("turn summary"),
    ]);
    await session.prompt("early material ".repeat(200));
    await session.prompt("recent notes ".repeat(100));
    inbox.accept([input(1, "finish")], 0);
    await runChannel(
      {
        async poll(offset, signal) {
          if (offset === 2) {
            await compacted.promise;
            return [input(2, "/usage")];
          }
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async send(_, text) {
          sent.push(text);
          if (sent.length === 2) stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    );
    expect(sent[0]).toBe("done");
    expect(sent[1]).toContain("Token");
    expect(summary).toContain("preserve XYZ");
    expect(session.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(
      true,
    );
    expect([5, 6]).toContain(faux.state.callCount);
  } finally {
    await runtime.dispose();
  }
});

test("new input interrupts requested compaction, remains queued and is answered once", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const session = runtime.session;
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  const sent: string[] = [];
  let aborted = false;
  session.compact = async () => {
    started.resolve();
    return new Promise<never>((_, reject) => {
      session.abortCompaction = () => {
        aborted = true;
        reject(Error("cancelled"));
      };
    });
  };
  try {
    faux.setResponses([
      reply(fauxToolCall("compact_context", {}), { stopReason: "toolUse" }),
      reply("first"),
      reply("second"),
    ]);
    inbox.accept([input(1, "finish")], 0);
    await runChannel(
      {
        async poll(offset, signal) {
          if (offset === 2) {
            await started.promise;
            return [input(2, "next"), input(3, "/status")];
          }
          return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          );
        },
        async send(_, text) {
          sent.push(text);
          if (text === "second") stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]),
    );
    expect(aborted).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain("正在压缩上下文");
    expect(sent[2]).toBe("second");
    expect(faux.state.callCount).toBe(3);
  } finally {
    await runtime.dispose();
  }
}, 10000);

test("authorized model commands separate turns, preserve history, and stay out of model context", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const seen: string[] = [];
  faux.setResponses(
    ["first", "last"].map((text) => (_ctx, _opts, _state, model) => {
      seen.push(model.id);
      return reply(text);
    }),
  );
  const id = runtime.session.sessionId;
  inbox.accept(
    [
      input(1, "/model example/org/large", 9),
      input(2, "/model example/org/large", 42, true),
      input(3, "before"),
      input(4, "/model example/org/large"),
      input(5, "/thinking high"),
      input(6, "/reload"),
      input(7, "after"),
    ],
    0,
  );
  expect(inbox.claimSteering(0)).toBeUndefined();
  const stop = new AbortController();
  const replies: string[] = [];
  try {
    await runChannel(
      {
        async poll(_, signal) {
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send(_, text) {
          replies.push(text);
          if (text === "last") stop.abort();
          return { message_id: replies.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    );
    expect(replies).toHaveLength(6);
    expect(replies[4]).toContain("已重载");
    expect(replies[0]).toContain("本人");
    expect(replies[2]).toContain("example/org/large");
    expect(replies[3]).toContain("high");
    expect(seen).toEqual(["small", "org/large"]);
    expect(runtime.session.thinkingLevel).toBe("high");
    expect(JSON.stringify(runtime.session.messages.filter((m) => m.role === "user"))).not.toContain(
      "/model",
    );
  } finally {
    await runtime.dispose();
  }
  const again = await open(faux, true);
  try {
    expect(again.session.sessionId).toBe(id);
    expect(again.session.model?.id).toBe("org/large");
    expect(again.session.thinkingLevel).toBe("high");
    expect(JSON.stringify(again.session.messages)).toContain("before");
  } finally {
    await again.dispose();
  }
});

test("local socket changes a single channel, rejects busy/unknown choices, and restores pre-chat settings", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const tasks = new TaskManager(home, inbox);
  const terminal = new Terminal(inbox, home);
  const root = join(home, "qq");
  inbox.models = new ModelControl(runtime.session, inbox);
  const close = startAdmin(root, runtime.session, inbox, tasks, terminal);
  try {
    expect((await queryChannels(home, "status")).text).toContain("[qq]");
    expect((await queryChannels(home, "/model status")).text).toContain("example/small");
    expect((await queryChannels(home, "/model worker auto")).ok).toBe(true);
    const stop = startAdmin(home, runtime.session, inbox, tasks, terminal);
    try {
      for (const command of ["tasks", "jobs", "schedules", "runs", "outbox", "/model status"]) {
        const result = await queryChannels(home, command);
        expect(result.ok).toBe(true);
        expect(result.text).toContain("[telegram]");
        expect(result.text).toContain("[qq]");
      }
      expect((await queryChannels(home, "/model worker example/org/large")).text).toContain(
        "--channel",
      );
      expect(inbox.modelPreference("worker")).toBeNull();
    } finally {
      await stop();
    }
    const cli = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "src/cli.ts",
        "model",
        "use",
        "example/org/large",
        "--channel",
        "qq",
        "--role",
        "worker",
      ],
      { env: { ...process.env, PIA_HOME: home }, stdout: "pipe", stderr: "pipe" },
    );
    expect(await cli.exited).toBe(0);
    expect(await new Response(cli.stdout).text()).toContain("example/org/large");
    expect(inbox.modelPreference("worker")?.model).toBe("example/org/large");
    const result = await requestModel(root, "/model list large");
    expect(result.text).toContain("example/org/large");
    expect((await requestModel(root, "/model nonexistent/abc")).ok).toBe(false);
    expect(runtime.session.model?.id).toBe("small");
    expect((await requestModel(root, "/thinking high")).ok).toBe(false);
    expect((await requestModel(root, "/model example/org/large")).ok).toBe(true);
    expect((await requestModel(root, "/thinking high")).ok).toBe(true);
    expect((await reloadChannels(home)).text).toContain("qq · 已重载");
    inbox.accept([input(1, "hello")]);
    expect((await reloadChannels(home)).ok).toBe(false);
    expect((await requestModel(root, "/model example/small")).ok).toBe(false);
    expect((await requestModel(root, "/model status")).text).toContain("example/org/large");
  } finally {
    await close();
    await terminal.close();
    await tasks.close();
    await runtime.dispose();
  }
  const again = await open(faux);
  try {
    await new ModelControl(again.session, inbox).restore();
    expect(again.session.model?.id).toBe("org/large");
    expect(again.session.thinkingLevel).toBe("high");
  } finally {
    await again.dispose();
  }
});

test("a switch received during generation waits for that turn and blocks subsequent steering", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stop = new AbortController();
  const output: string[] = [];
  faux.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return reply("done");
    },
  ]);
  inbox.accept([input(1, "hello")], 0);
  let calls = 0;
  try {
    await runChannel(
      {
        async poll(_, signal) {
          if (calls++ === 0) {
            await started.promise;
            return [input(2, "/model example/org/large"), input(3, "next")];
          }
          release.resolve();
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send(_, text) {
          output.push(text);
          if (output.length === 2) stop.abort();
          return { message_id: output.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    );
    expect(output[0]).toBe("done");
    expect(output[1]).toContain("example/org/large");
    expect(runtime.session.model?.id).toBe("org/large");
    expect(inbox.nextBatch(Date.now() + 10000)).toMatchObject({ text: "[#3] next" });
  } finally {
    release.resolve();
    await runtime.dispose();
  }
});

const call = (name: string, args: Record<string, string | boolean> = {}) =>
  reply(fauxToolCall(name, args), { stopReason: "toolUse" });

test("session stats and thinking apply on the next model request without changing defaults", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const s = runtime.session;
  const control = new ModelControl(s, inbox);
  inbox.models = control;
  try {
    await control.run("/model example/org/large");
    s.setThinkingLevel("low");
    const original = s.settingsManager.getDefaultThinkingLevel();
    const seen: unknown[] = [];
    faux.setResponses([
      call("set_thinking", { level: "high" }),
      (_, opts) => {
        seen.push(opts?.reasoning);
        return call("system_status", { models: "large", service: true });
      },
      call("set_thinking", { level: "invalid" }),
      reply("done"),
    ]);
    await s.prompt("test");
    expect(seen).toEqual(["high"]);
    expect(s.thinkingLevel).toBe("high");
    expect(s.settingsManager.getDefaultThinkingLevel()).toBe(original);
    const status = control.status("large");
    expect(status.models?.map((m) => m.model)).toEqual(["example/org/large"]);
    expect(status.context?.tokens).toBeGreaterThan(0);
    expect(status.tokens.total).toBeGreaterThan(0);
    const messages = JSON.stringify(s.messages.filter((m) => m.role === "toolResult"));
    expect(messages).toContain("cacheRead");
    expect(messages).toContain("dataDisk");
    expect(messages).toContain("wakeEnabled");
    expect(messages).toContain("maxReceiveMiB");
    expect(messages).not.toContain("baseUrl");
    expect(messages).toContain("当前模型可选");
    faux.setResponses([
      call("set_thinking", { level: "low" }),
      call("self_reload"),
      call("system_status", { models: "", service: true }),
      reply("done"),
    ]);
    const start = s.messages.length;
    await s.sendCustomMessage(
      { customType: "pia:scheduled", display: false, content: "test", details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(control.reloadRequested).toBe(false);
    expect(s.thinkingLevel).toBe("high");
    expect(JSON.stringify(s.messages.slice(start))).not.toContain('cacheRead\\"');
    expect(JSON.stringify(s.messages.slice(start))).not.toContain('dataDisk\\"');
    const leaf = s.sessionManager.getLeafId();
    if (!leaf) throw Error("missing history");
    s.sessionManager.appendCompaction("summary", leaf, 123);
    expect(control.status().context?.tokens).toBeNull();
    expect(control.status().tokens.total).toBeGreaterThanOrEqual(status.tokens.total);
  } finally {
    await runtime.dispose();
  }
});

test("service queues count local activity without exposing private content", async () => {
  const tasks = new TaskManager(home, inbox);
  const terminal = new Terminal(inbox, home);
  try {
    tasks.create({ title: "private", instructions: "private" }, "one");
    tasks.wakes.save(
      "wake",
      { at: "2030-01-01T10:00:00Z", note: "private" },
      undefined,
      Date.parse("2029-12-01T00:00:00Z"),
    );
    inbox.notify("private");
    const row = inbox.nextOutput();
    if (!row) throw Error("no output");
    inbox.delivery(row.id, "unknown");
    inbox.notify("private");
    const counts = inbox.queueStatus();
    expect(counts).toMatchObject({
      workers: 0,
      queuedWorkers: 1,
      jobs: 0,
      wakes: 0,
      queuedWakes: 1,
      pending: 1,
      issues: 1,
    });
    expect(counts.nextWake).toContain("2030");
    expect(JSON.stringify(counts)).not.toContain("private");
  } finally {
    await terminal.close();
    await tasks.close();
  }
});

test("set_model defers each role independently, rejects background changes and supports auto", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const stop = new AbortController();
  const sent: string[] = [];
  inbox.saveModel("wake", "example/small");
  const s = runtime.session;
  try {
    inbox.models = new ModelControl(s, inbox);
    faux.setResponses([call("set_model", { role: "wake", model: "auto" }), reply("done")]);
    await s.sendCustomMessage(
      { customType: "pia:event", display: false, content: "test", details: {} },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(inbox.models.requestedModels.size).toBe(0);
    faux.setResponses([
      call("set_model", { role: "worker", model: "example/small" }),
      reply("", { stopReason: "error", errorMessage: "failed" }),
      call("set_model", { role: "worker", model: "example/small" }),
      call("set_model", { role: "worker", model: "example/org/large" }),
      call("set_model", { role: "wake", model: "auto" }),
      () => {
        expect(inbox.modelPreference("worker")).toBeNull();
        expect(inbox.modelPreference("wake")?.model).toBe("example/small");
        return reply("queued");
      },
    ]);
    inbox.accept([input(1, "fail"), input(2, "/thinking"), input(3, "switch")], 0);
    await runChannel(
      {
        poll: async (_, signal) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve([]))),
        async send(_, text) {
          sent.push(text);
          if (text.includes("新 Wake 已恢复")) stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      s,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(4500)]),
    );
    expect(sent.slice(-3)).toEqual([
      "queued",
      expect.stringContaining("新 Worker：example/org/large"),
      expect.stringContaining("新 Wake 已恢复"),
    ]);
    expect(sent.filter((x) => x.includes("新 Worker："))).toHaveLength(1);
    expect(inbox.modelPreference("worker")?.model).toBe("example/org/large");
    expect(inbox.modelPreference("wake")).toBeNull();
    expect(s.model?.id).toBe("small");
  } finally {
    await runtime.dispose();
  }
}, 8000);

test("expired restart approval cannot be reused", () => {
  const service = new Restarts(() => {
    throw Error("unexpected restart");
  });
  const remove = service.register(inbox, () => undefined);
  try {
    inbox.restart?.ask();
    const question = inbox.nextOutput();
    if (!question) throw Error("missing question");
    inbox.delivery(question.id, "sent", question.id);
    inbox.restart?.delivered(question.id, Date.now() - 120001);
    inbox.accept([input(1, "确认重启")]);
    inbox.restart?.flush();
    expect(inbox.nextOutput()?.body).toContain("没有有效");
  } finally {
    remove();
  }
});

test("restart needs fresh direct owner consent and checks other channels again after delivery", () => {
  let stops = 0;
  let busy = false;
  const service = new Restarts(() => {
    stops++;
  });
  const other = new Inbox(":memory:", 42, "qq");
  const remove = service.register(inbox, () => undefined);
  const close = service.register(other, () => (busy ? "有任务" : undefined));
  const send = () => {
    const row = inbox.nextOutput();
    if (!row) throw Error("missing reply");
    inbox.delivery(row.id, "sent", row.id);
    inbox.restart?.delivered(row.id);
    return row.body;
  };
  const ask = () => {
    inbox.restart?.ask();
    expect(send()).toContain("重启 pia");
  };
  try {
    ask();
    inbox.accept([input(1, "可以", 7), input(2, "确认重启", 42, true)]);
    inbox.restart?.flush();
    expect(inbox.nextOutput()).toBeNull();
    ask();
    busy = true;
    inbox.accept([input(3, "好的")]);
    inbox.restart?.flush();
    expect(send()).toContain("QQ 有任务");
    busy = false;
    inbox.accept([input(4, "确认重启")]);
    inbox.restart?.flush();
    expect(send()).toContain("没有有效");
    ask();
    inbox.accept([input(5, "可以")]);
    inbox.restart?.flush();
    busy = true;
    expect(send()).toContain("准备重启");
    expect(send()).toContain("QQ 有任务");
    expect(stops).toBe(0);
    busy = false;
    ask();
    inbox.accept([input(6, "确认重启")]);
    inbox.restart?.flush();
    expect(stops).toBe(0);
    send();
    expect(stops).toBe(1);
    remove();
    service.register(inbox, () => undefined);
    expect(send()).toContain("已重新启动");
  } finally {
    close();
    other.close();
    remove();
  }
});

test("model changes and updates wait for a successful private reply, run once and report back", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const terminal = new Terminal(inbox, home, () => "v999.0.0");
  const start = terminal.start.bind(terminal);
  const scope = process.env.PIA_SERVICE_SCOPE;
  process.env.PIA_SERVICE_SCOPE = "user";
  const calls: string[] = [];
  terminal.start = async (key, args) => {
    calls.push(args.command);
    return start(key, { ...args, command: "printf '目标：v0.0.1'" });
  };
  const sent: string[] = [];
  const stop = new AbortController();
  const seen: string[] = [];
  faux.setResponses([
    call("self_update"),
    call("set_model", { model: "example/org/large" }),
    reply("", { stopReason: "error", errorMessage: "failure" }),
    call("self_update"),
    call("self_update"),
    call("set_model", { model: "example/org/large" }),
    () => {
      seen.push(runtime.session.model?.id ?? "", String(calls.length));
      return reply("queued");
    },
  ]);
  inbox.accept([input(1, "fail"), input(2, "/thinking"), input(3, "go")], 0);
  try {
    await runChannel(
      {
        poll: async (_, signal) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve([]))),
        async send(_, text) {
          sent.push(text);
          if (
            sent.some((t) => t.includes("example/org/large")) &&
            sent.some((t) => t.includes("现在重启"))
          )
            stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
      undefined,
      terminal,
      undefined,
      new Restarts(() => {
        throw Error("unexpected restart");
      }),
    );
    expect(seen).toEqual(["small", "0"]);
    expect(calls).toEqual(['"$HOME/.local/bin/pia" update']);
    expect(runtime.session.model?.id).toBe("org/large");
    expect(sent.join("\n")).toContain("已安装v999.0.0");
    expect(sent.join("\n")).toContain("现在重启");
  } finally {
    if (scope === undefined) delete process.env.PIA_SERVICE_SCOPE;
    else process.env.PIA_SERVICE_SCOPE = scope;
    await terminal.close();
    await runtime.dispose();
  }
});

test("deferred reload runs once after reply, before queued input; failed turns discard it", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const s = runtime.session;
  const stop = new AbortController();
  const output: string[] = [];
  const reload = s.reload.bind(s);
  let calls = 0;
  s.reload = async () => {
    calls++;
    if (calls === 2) throw Error("private failure");
    await reload();
  };
  faux.setResponses([
    call("self_reload"),
    call("self_reload"),
    reply("first"),
    call("self_reload"),
    reply("second"),
    call("self_reload"),
    reply("", { stopReason: "error", errorMessage: "invalid" }),
    reply("last"),
  ]);
  inbox.accept(
    [
      input(1, "start"),
      input(2, "/thinking"),
      input(3, "more"),
      input(4, "/thinking"),
      input(5, "error"),
      input(6, "/thinking"),
      input(7, "next"),
    ],
    0,
  );
  try {
    await runChannel(
      {
        async poll(_, signal) {
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve([])));
        },
        async send(_, text) {
          output.push(text);
          if (text === "last") stop.abort();
          return { message_id: output.length };
        },
      },
      42,
      s,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
    );
    expect(output[0]).toBe("first");
    expect(output[1]).toContain("已重载");
    expect(output[3]).toBe("second");
    expect(output[4]).toContain("重载失败");
    expect(output.at(-1)).toBe("last");
    expect(calls).toBe(2);
  } finally {
    await runtime.dispose();
  }
});

test("Worker selection checks the provider when the cached snapshot is stale", async () => {
  const runtime = await open(provider());
  const registry = runtime.session.modelRuntime;
  const snapshot = registry.getAvailableSnapshot;
  try {
    registry.getAvailableSnapshot = () => [];
    expect((await selectWorker(runtime.session, "example/org/large")).model).toBe(
      "example/org/large",
    );
    await expect(selectWorker(runtime.session, "example/missing")).rejects.toThrow(
      "Worker model unavailable",
    );
  } finally {
    registry.getAvailableSnapshot = snapshot;
    await runtime.dispose();
  }
});

test("queued Worker selection and usage survive reopen and continuation, invalid choices never prompt", async () => {
  const faux = provider();
  const openTasks = () =>
    new TaskManager(home, inbox, {
      model: faux.getModel(),
      extensions: [(pi) => pi.registerProvider(faux.provider)],
    });
  let tasks = openTasks();
  const request = {
    title: "work",
    instructions: "test",
    model: "example/org/large",
    thinking: "high",
  };
  tasks.create(request, "a");
  await tasks.close();
  const seen: string[] = [];
  faux.setResponses(
    [1, 2].map(() => (_c, o, _s, m) => {
      seen.push(`${m.id}:${o?.reasoning}`);
      return call("task_complete", { summary: "ok" });
    }),
  );
  for (let i = 0; i < 2; i++) {
    tasks = openTasks();
    inbox.saveModel("worker", "example/small");
    if (i) tasks.resume(1, "more");
    const done = Promise.withResolvers<void>();
    tasks.start(() => done.resolve());
    await done.promise;
    await tasks.close();
    expect(tasks.details(1)).toMatchObject({
      state: "completed",
      model: request.model,
      thinking: "high",
    });
    expect(tasks.details(1).usage.tokens.total).toBeGreaterThan(0);
  }
  tasks = openTasks();
  tasks.create({ ...request, model: "missing/id" }, "b");
  tasks.create({ ...request, thinking: "invalid" }, "c");
  const done = Promise.withResolvers<void>();
  tasks.start(() => {
    if (tasks.list().filter((t) => t.state === "interrupted").length === 2) done.resolve();
  });
  await done.promise;
  await tasks.close();
  expect(seen).toEqual(["org/large:high", "org/large:high"]);
  expect(faux.state.callCount).toBe(2);
});

test("wake follows new worker selection until independently overridden", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const control = new ModelControl(runtime.session, inbox);
  const tasks = new TaskManager(home, inbox, {
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  try {
    const seen: string[] = [];
    faux.setResponses(
      [1, 2].map(() => (_ctx, _opts, _signal, m) => {
        seen.push(m.id);
        return reply("[silent]");
      }),
    );
    let done = Promise.withResolvers<void>();
    tasks.start(() => done.resolve());
    expect((await control.run("/model worker example/org/large")).ok).toBe(true);
    for (const n of [1, 2]) {
      if (n === 2) expect((await control.run("/model wake example/small")).ok).toBe(true);
      tasks.wakes.save(
        String(n),
        { at: "2020-01-01T10:00:00Z", note: "check" },
        undefined,
        Date.parse("2020-01-01T09:00:00Z"),
      );
      tasks.runWakes();
      await done.promise;
      done = Promise.withResolvers<void>();
    }
    expect(seen).toEqual(["org/large", "small"]);
    expect((await control.run("/model wake auto")).ok).toBe(true);
    expect(inbox.modelPreference("wake")).toBeNull();
    expect(inbox.modelPreference("worker")?.model).toBe("example/org/large");
  } finally {
    await tasks.close();
    await runtime.dispose();
  }
});

test("worker overrides persist independently and apply to actual new tasks", async () => {
  const faux = provider();
  const runtime = await open(faux);
  const control = new ModelControl(runtime.session, inbox);
  const tasks = new TaskManager(home, inbox, {
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  try {
    expect((await control.run("/model worker example/org/large")).ok).toBe(true);
    expect(runtime.session.model?.id).toBe("small");
    const done = Promise.withResolvers<void>();
    let modelUsed = "";
    faux.setResponses([
      (_c, _o, _s, m) => {
        modelUsed = m.id;
        return reply(fauxToolCall("task_complete", { summary: "done" }), { stopReason: "toolUse" });
      },
    ]);
    tasks.start(() => done.resolve());
    tasks.create({ title: "demo", instructions: "test" }, "a");
    await done.promise;
    expect(tasks.get(1).state).toBe("completed");
    expect(modelUsed).toBe("org/large");
    expect((await control.run("/model worker auto")).ok).toBe(true);
    expect(inbox.modelPreference("worker")).toBeNull();
  } finally {
    await tasks.close();
    await runtime.dispose();
  }
});

test("custom providers use Pi's thinking level defaults and per-model mappings", async () => {
  const efforts: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      efforts.push((await req.json()).reasoning_effort);
      return Response.json({ error: { message: "fixture" } }, { status: 400 });
    },
  });
  const id = "deepseek-v4.1-flash-1214";
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: `${server.url.origin}/v1`,
          apiKey: "fictional",
          models: [
            { id, reasoning: true },
            { id: "mapped", reasoning: true, thinkingLevelMap: { medium: "low" } },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      defaultProvider: "fixture",
      defaultModel: id,
      retry: { enabled: false },
    }),
  );
  const runtime = await openRuntime({ home, role: "worker", manager: localSession(home) });
  try {
    const { session } = runtime;
    await session.bindExtensions({});
    for (const [model, level] of [
      [id, "medium"],
      [id, "minimal"],
      [id, "high"],
      ["mapped", "medium"],
      ["mapped", "high"],
    ] as const) {
      await selectWorker(session, `fixture/${model}`, level);
      await session.prompt("local fixture");
      expect(session.thinkingLevel).toBe(level);
    }
    expect(efforts).toEqual(["medium", "minimal", "high", "low", "high"]);
  } finally {
    await runtime.dispose();
    server.stop(true);
  }
});

test("public catalog checks reuse Pi's cache and respect offline mode", async () => {
  const offline = process.env.PI_OFFLINE;
  const authPath = join(home, "auth.json");
  writeFileSync(authPath, JSON.stringify({ "kimi-coding": { type: "api_key", key: "fictional" } }));
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls++;
      expect(request.headers.has("authorization")).toBe(false);
      return Response.json(
        [{ ...runtime.getModels("kimi-coding")[0], id: "new-test", name: "New Test" }],
        { headers: { "Last-Modified": "Sat, 01 Jan 2050 00:00:00 GMT" } },
      );
    },
  });
  delete process.env.PI_OFFLINE;
  const runtime = await ModelRuntime.create({
    authPath,
    modelsPath: join(home, "models.json"),
    catalogBaseUrl: server.url.origin,
  });
  try {
    process.env.PI_OFFLINE = "1";
    await updateCatalog(runtime, "kimi-coding");
    expect(calls).toBe(0);
    delete process.env.PI_OFFLINE;
    await updateCatalog(runtime, "kimi-coding");
    await updateCatalog(runtime, "kimi-coding");
    expect(calls).toBe(1);
    process.env.PI_OFFLINE = "1";
    expect((await catalog(home, "list", "New Test")).text).toContain("kimi-coding/new-test");
  } finally {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
    server.stop(true);
    await runtime.dispose();
  }
});

test("Pi catalog lists configured IDs and saves a new default without exposing keys or clobbering settings", async () => {
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        demo: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "fictional-secret",
          models: [{ id: "org/v2", name: "Preview Two" }],
        },
      },
    }),
  );
  const file = join(home, "settings.json");
  writeFileSync(file, JSON.stringify({ theme: "dark" }));
  const listed = await catalog(home, "list", "demo/");
  expect(listed.text).toContain("demo/org/v2");
  expect(listed.text).not.toContain("fictional-secret");
  expect((await catalog(home, "list", "preview two")).text).toContain("demo/org/v2 · Preview Two");
  expect((await catalog(home, "refresh", "unknown-provider")).ok).toBe(false);
  expect((await catalog(home, "default", "demo/org/v2")).ok).toBe(true);
  expect((await catalog(home, "default", "demo/missing")).ok).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
    defaultProvider: "demo",
    defaultModel: "org/v2",
    theme: "dark",
  });
});
