// Explicit opt-in smoke test for OpenAI-compatible multimodal chat endpoints.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localSession, openRuntime, prepareHome } from "../src/session";

const [baseUrl, id] = Bun.argv.slice(2);
if (!baseUrl || !id || !process.env.PIA_TEST_KEY) {
  throw Error("Set PIA_TEST_KEY and run bun scripts/live.ts <baseURL> <model>");
}
const home = mkdtempSync(join(tmpdir(), "pia-live-"));
process.env.PI_CODING_AGENT_DIR = home;
const nonce = crypto.randomUUID().slice(0, 8);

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
} finally {
  rmSync(home, { recursive: true, force: true });
}
