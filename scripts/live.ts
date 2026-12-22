// Explicit opt-in smoke test for OpenAI-compatible multimodal chat endpoints.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { Inbox } from "../src/inbox";
import { runTelegram } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { assistantTools } from "../src/task-tools";
import { TaskManager } from "../src/tasks";

const [baseUrl, id] = Bun.argv.slice(2);
if (!baseUrl || !id || !process.env.PIA_TEST_KEY) {
  throw Error("Set PIA_TEST_KEY and run bun scripts/live.ts <baseURL> <model>");
}
const home = mkdtempSync(join(tmpdir(), "pia-live-"));
process.env.PI_CODING_AGENT_DIR = home;
const nonce = crypto.randomUUID().slice(0, 8);

async function delegation() {
  const { cwd, sessions } = prepareHome(home);
  const inbox = new Inbox(":memory:", 42);
  const limit: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName === "read" && event.input.path !== "sample.txt")
        return { block: true, reason: "Only sample.txt is available." };
      if (
        event.toolName === "task_create" &&
        ((event.input.cwd && event.input.cwd !== "." && event.input.cwd !== cwd) ||
          tasks.list().length)
      )
        return { block: true, reason: "Use the default directory and create only one task." };
    });
  };
  const tasks = new TaskManager(home, inbox, {
    tools: ["read", "task_complete", "task_fail", "task_wait", "task_message"],
    extensions: [limit],
  });
  const main = await openRuntime({
    home,
    role: "assistant",
    manager: SessionManager.create(cwd, sessions),
    tools: ["task_create", "task_get", "task_list"],
    extensions: [limit, assistantTools(tasks)],
  });
  try {
    await main.session.bindExtensions({});
    assert.equal(main.session.model?.provider, "smoke");
    assert(main.session.getActiveToolNames().includes("task_create"));
    main.session.subscribe((event) => {
      if (event.type === "tool_execution_end")
        console.log("assistant tool", event.toolName, event.isError ? "failed" : "ok");
    });
    inbox.accept(
      [
        {
          update_id: 1,
          message: {
            message_id: 1,
            chat: { type: "private", id: 42 },
            from: { id: 42, is_bot: false },
            text: "请在后台委派一个任务，让助手用 read 读取相对路径 sample.txt，取出验证码并告诉我。请先简短回复已交办，等结果回来再回复验证码。",
          },
        },
      ],
      0,
    );
    const stop = new AbortController();
    const replies: string[] = [];
    await runTelegram(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("shutdown"))),
          ),
        async send(_, text) {
          replies.push(text);
          const state = tasks.list()[0]?.state;
          console.log("assistant reply", replies.length, "task:", state ?? "not created");
          if (
            !state ||
            state === "interrupted" ||
            state === "failed" ||
            text.includes(nonce) ||
            replies.length >= 3
          )
            stop.abort();
          return { message_id: replies.length };
        },
      },
      42,
      main.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(90000)]),
      tasks,
    );
    assert.equal(tasks.list()[0]?.state, "completed", "Expected a completed background task");
    assert(tasks.get(1).detail.includes(nonce));
    assert(replies.length >= 2 && !replies[0]?.includes(nonce) && replies.at(-1)?.includes(nonce));
    console.log("OK: live delegation, worker read, assistant report");
  } finally {
    await main.dispose();
    inbox.close();
  }
}

async function open() {
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    tools: ["read"],
    extensions: [
      (pi) => {
        pi.on("tool_call", (event) => {
          if (event.toolName !== "read" || event.input.path !== "sample.txt") {
            return { block: true, reason: "Only sample.txt is available." };
          }
        });
      },
    ],
  });
  try {
    const { session } = runtime;
    await session.bindExtensions({});
    assert(session.model?.provider === "smoke" && session.model.id === id, "Wrong model");
    assert.deepEqual(session.getActiveToolNames(), ["read"]);
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

async function turn(text: string, image?: string) {
  const runtime = await open();
  const { session } = runtime;
  let reads = 0;
  let deltas = 0;
  session.subscribe((event) => {
    if (event.type === "tool_execution_end" && !event.isError) reads++;
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
      deltas++;
  });
  const start = performance.now();
  const timer = setTimeout(() => void session.abort(), 90000);
  try {
    await session.prompt(text, {
      images: image ? [{ type: "image", mimeType: "image/png", data: image }] : undefined,
    });
    const last = session.messages.at(-1);
    const status = last?.role === "assistant" ? last.stopReason : "missing";
    console.log({ status, ms: Math.round(performance.now() - start), reads, deltas });
    assert.equal(status, "stop");
    return { reads, answer: session.getLastAssistantText() ?? "", file: session.sessionFile };
  } finally {
    clearTimeout(timer);
    await runtime.dispose();
  }
}

try {
  const { cwd } = prepareHome(home);
  writeFileSync(join(cwd, "sample.txt"), `验证码：${nonce}`);
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        smoke: {
          api: "openai-completions",
          baseUrl,
          apiKey: "$PIA_TEST_KEY",
          models: [{ id, input: ["text", "image"], contextWindow: 262144, maxTokens: 4096 }],
        },
      },
    }),
  );
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      defaultProvider: "smoke",
      defaultModel: id,
      retry: { enabled: false },
    }),
  );
  if (Bun.argv.includes("--tasks")) {
    await delegation();
  } else {
    const first = await turn("请用 read 工具读取相对路径 sample.txt，回答文件中的验证码。");
    assert(first.file && first.reads === 1 && first.answer.includes(nonce), "Tool call failed");
    const second = await turn("不调用工具，直接告诉我上次读到的验证码。");
    assert(
      second.file === first.file && second.reads === 0 && second.answer.includes(nonce),
      "Resume failed",
    );
    // Synthetic 128x128 PNG: blue on the left and red on the right.
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAA9ElEQVR42u3RAQkAAAzDsPk3vdv4IFADJUk6XccHAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPnRcqMOy9vahNAAAAABJRU5ErkJggg==";
    const third = await turn("从左至右依次列出图中的两种颜色，用中文回答。", image);
    assert(/蓝.*红/s.test(third.answer), "Vision failed");
    console.log("OK: read, session resume, image input");
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
