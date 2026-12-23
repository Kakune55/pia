import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Inbox } from "../src/inbox";
import { runChannel } from "../src/serve";
import { localSession, openRuntime, prepareHome } from "../src/session";
import { globalUsage, usageCommand } from "../src/usage";
import { buildReport, range } from "../src/usage-index";

let home: string;
const original = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-usage-"));
  process.env.PI_CODING_AGENT_DIR = home;
  prepareHome(home);
});
afterEach(() => {
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  rmSync(home, { recursive: true, force: true });
});
const usage = {
  input: 10,
  output: 5,
  cacheRead: 60,
  cacheWrite: 10,
  reasoning: 3,
  cost: { total: 0.0125 },
};
const timestamp = new Date(2026, 11, 23, 12).toISOString();
const message = (id: string, model = "alpha") => ({
  id,
  timestamp,
  type: "message",
  message: { role: "assistant", model, provider: "demo", usage, content: "private response" },
});
const line = (data: unknown) => `${JSON.stringify(data)}\n`;
function session(dir: string, name: string, content: string) {
  const root = join(home, "sessions", dir);
  mkdirSync(root, { recursive: true });
  const file = join(root, `${name}.jsonl`);
  writeFileSync(file, content);
  return file;
}

test("global usage splits roles, providers, dates and summaries; forks and reasoning never double count", async () => {
  const original = message("1");
  session(
    "telegram-12-34",
    "old",
    line(original) + line({ type: "compaction", id: "2", timestamp, usage }),
  );
  session(
    "telegram-12-34",
    "fork",
    line(original) +
      line({ type: "message", id: "3", timestamp, message: { role: "toolResult", usage } }),
  );
  session(
    "qq",
    "current",
    line({ type: "usage", id: "4", timestamp, provider: "demo", model: "beta", usage }),
  );
  session(
    "wechat",
    "another",
    line({ ...message("5"), timestamp: new Date(2026, 11, 22, 23).toISOString() }),
  );
  session(
    "workers",
    "task",
    line(message("6", "beta")) + line({ type: "branch_summary", id: "7", timestamp, usage }),
  );
  const report = await globalUsage(home);
  expect(report.summary).toMatchObject({
    input: 70,
    output: 35,
    reasoning: 21,
    cacheRead: 420,
    cacheWrite: 70,
    total: 595,
    records: 7,
    cacheReadPercent: 75,
  });
  expect(report.summary.costUSD).toBeCloseTo(0.0875);
  expect(report.roles.map((r) => [r.name, r.total])).toEqual([
    ["assistant", 425],
    ["worker", 170],
  ]);
  expect(report.models.find((r) => r.name === "未标注模型")?.total).toBe(255);
  expect(report.modelsByRole.worker.find((r) => r.name === "demo/beta")?.total).toBe(85);
  expect(report.daily.map((r) => r.total)).toEqual([85, 510]);
  expect(buildReport(home, { period: "today" }, new Date(timestamp)).summary.total).toBe(510);
  expect(buildReport(home, { period: "yesterday" }, new Date(timestamp)).summary.total).toBe(85);
  expect(
    buildReport(home, { period: "2026-12-23", role: "worker", model: "demo/beta" }).summary.total,
  ).toBe(85);
  expect(buildReport(home, { period: "2026-11" }).summary.total).toBe(0);
  expect(JSON.stringify(report)).not.toContain("private response");
  expect(readFileSync(join(home, "usage-index.sqlite")).includes("private response")).toBe(false);
  const cli = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "src/cli.ts",
      "usage",
      "2026-12",
      "--role",
      "worker",
      "--json",
    ],
    { env: { PIA_HOME: home, HOME: home, PI_OFFLINE: "1" } },
  );
  expect(cli.success).toBe(true);
  expect(JSON.parse(cli.stdout.toString()).summary.total).toBe(170);
});

test("incremental scans handle partial lines, deleted sessions, malformed entries and symlinks", async () => {
  const text = line(message("2"));
  const file = session("qq", "one", line(message("1")) + text.slice(0, 90));
  symlinkSync(file, join(home, "sessions", "qq", "alias.jsonl"));
  expect((await globalUsage(home)).summary.records).toBe(1);
  appendFileSync(
    file,
    `${text.slice(90)}broken\n${line({ ...message("3"), padding: "大".repeat(80000) })}`,
  );
  const report = await globalUsage(home);
  expect(report.summary.records).toBe(3);
  expect(report.skipped).toBe(1);
  expect((await globalUsage(home)).summary.records).toBe(3);
  writeFileSync(file, line(message("4")));
  expect((await globalUsage(home)).summary.records).toBe(1);
  rmSync(file);
  expect((await globalUsage(home)).summary.records).toBe(0);
  expect((await usageCommand(home, ["2026-02-29"])).ok).toBe(false);
  expect((await usageCommand(home, ["--role", "bad"])).ok).toBe(false);
  expect(range("week", new Date(timestamp)).from).toBe(+new Date(2026, 11, 21));
  expect(range("7d", new Date(timestamp)).from).toBe(+new Date(2026, 11, 17));
});

test("chat queries bypass inference and the assistant can independently request aggregate JSON", async () => {
  session("workers", "job", line(message("worker")));
  const inbox = new Inbox(join(home, "test.sqlite"), 42);
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  const stop = new AbortController();
  const sent: string[] = [];
  let result = "";
  try {
    await runtime.session.bindExtensions({});
    faux.setResponses([
      reply(fauxToolCall("usage_report", { period: "all", role: "worker" }), {
        stopReason: "toolUse",
      }),
      (ctx) => {
        result = JSON.stringify(ctx.messages.at(-1));
        return reply("received");
      },
    ]);
    inbox.accept(
      ["/usage all", "how much?"].map((text, i) => ({
        update_id: i + 1,
        message: {
          message_id: i + 1,
          text,
          chat: { type: "private", id: 42 },
          from: { id: 42, is_bot: false },
        },
      })),
      0,
    );
    await runChannel(
      {
        poll: (_, signal) =>
          new Promise((resolve) => signal.addEventListener("abort", () => resolve([]))),
        async send(_, text) {
          sent.push(text);
          if (text === "received") stop.abort();
          return { message_id: sent.length };
        },
      },
      42,
      runtime.session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
    );
    expect(sent[0]).toContain("85 Token");
    expect(sent[1]).toBe("received");
    expect(result).toContain("demo/alpha");
    expect(result).toContain("modelsByRole");
    expect(result).not.toContain("private response");
    const main = await globalUsage(home, { role: "assistant" });
    expect(main.summary.total).toBe(runtime.session.getSessionStats().tokens.total);
    expect(main.summary.total).toBeGreaterThan(0);
  } finally {
    await runtime.dispose();
    inbox.close();
  }
});
