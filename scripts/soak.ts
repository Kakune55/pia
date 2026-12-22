// Offline routing exercise: use actual Pi sessions, simulated Telegram and a scripted model.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Inbox } from "../src/inbox";
import { runTelegram } from "../src/serve";
import { localSession, openRuntime } from "../src/session";
import { TelegramError } from "../src/telegram";

const home = mkdtempSync(join(tmpdir(), "pia-soak-"));
process.env.PI_CODING_AGENT_DIR = home;
const file = join(home, "sim.sqlite");
const rounds = 10;
const turns = 20;
const batch = 16;
let sessionId: string | undefined;
let received = 0;
let delivered = 0;

async function runRound() {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    tools: [],
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  const inbox = new Inbox(file, 42);
  try {
    const { session } = runtime;
    await session.bindExtensions({});
    sessionId ??= session.sessionId;
    assert.equal(session.sessionId, sessionId);
    const start = received;
    const updates = Array.from({ length: turns * batch }, () => {
      const id = ++received;
      return {
        update_id: id,
        message: {
          message_id: id,
          chat: { id: 42, type: "private" },
          from: { id: 42, is_bot: false },
          text: `item-${id}`,
        },
      };
    });
    inbox.accept(updates, Date.now() - 9000);
    inbox.accept(updates);
    const seen: string[] = [];
    const expected = Array.from({ length: turns }, (_, i) => `result-${start + i * batch + 1}`);
    faux.setResponses(
      expected.map((text) => (ctx) => {
        const last = ctx.messages.at(-1);
        seen.push(JSON.stringify(last?.content));
        return fauxAssistantMessage(text);
      }),
    );
    const stop = new AbortController();
    const sent: string[] = [];
    let refused = false;
    await runTelegram(
      {
        poll: async (_, signal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("closed"))),
          ),
        async send(_, text) {
          if (!refused && sent.length === 3) {
            refused = true;
            throw new TelegramError(429, 1);
          }
          sent.push(text);
          if (sent.length === turns) stop.abort();
          return { message_id: ++delivered };
        },
      },
      42,
      session,
      inbox,
      AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]),
    );
    assert.deepEqual(sent, expected);
    assert.equal(seen.length, turns);
    for (const [i, content] of seen.entries()) {
      assert.deepEqual(
        content.match(/item-\d+/g),
        updates.slice(i * batch, (i + 1) * batch).map((u) => u.message.text),
      );
    }
    assert.equal(inbox.offset, received + 1);
    for (const table of ["inbox", "outbox"])
      assert.equal(inbox.db.query(`SELECT 1 FROM ${table}`).get(), null);
    assert.deepEqual(inbox.db.query("PRAGMA integrity_check").get(), { integrity_check: "ok" });
  } finally {
    inbox.close();
    await runtime.dispose();
  }
}

try {
  for (let i = 0; i < rounds; i++) await runRound();
  console.log({ rounds, received, replayed: received, delivered });
} finally {
  rmSync(home, { recursive: true, force: true });
}
