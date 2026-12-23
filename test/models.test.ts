import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { reloadChannels, requestModel, startAdmin } from "../src/admin";
import { Inbox } from "../src/inbox";
import { catalog, ModelControl } from "../src/models";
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
    extensions: [(pi) => pi.registerProvider(faux.provider)],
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

test("Pi catalog lists configured IDs and saves a new default without exposing keys or clobbering settings", async () => {
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        demo: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "fictional-secret",
          models: [{ id: "org/v2" }],
        },
      },
    }),
  );
  const file = join(home, "settings.json");
  writeFileSync(file, JSON.stringify({ theme: "dark" }));
  const listed = await catalog(home, "list", "demo/");
  expect(listed.text).toContain("demo/org/v2");
  expect(listed.text).not.toContain("fictional-secret");
  expect((await catalog(home, "default", "demo/org/v2")).ok).toBe(true);
  expect((await catalog(home, "default", "demo/missing")).ok).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
    defaultProvider: "demo",
    defaultModel: "org/v2",
    theme: "dark",
  });
});
