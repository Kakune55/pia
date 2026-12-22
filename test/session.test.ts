import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { localSession, openRuntime, prepareHome } from "../src/session";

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
