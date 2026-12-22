import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { Inbox } from "../../src/inbox";
import { runTelegram } from "../../src/serve";
import { localSession, openRuntime, prepareHome } from "../../src/session";
import { TaskManager } from "../../src/tasks";

// Kill this test subprocess at a precise boundary without closing Pi or SQLite.
const [home, point] = Bun.argv.slice(2);
if (!home || !point || process.env.PIA_CRASH_FIXTURE !== home)
  throw Error("fixture requires an isolated test home");
process.env.PI_CODING_AGENT_DIR = home;
const { cwd } = prepareHome(home);
const inbox = new Inbox(join(home, "db"), 42);
const faux = fauxProvider({ tokensPerSecond: 100000 });
const crash = () => process.kill(process.pid, "SIGKILL");
if (point === "delivery") {
  const runtime = await openRuntime({
    home,
    role: "assistant",
    manager: localSession(home),
    model: faux.getModel(),
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  await runtime.session.bindExtensions({});
  inbox.notify("one reply");
  await runTelegram(
    {
      poll: async () => new Promise<never>(() => {}),
      async send(_, body) {
        writeFileSync(join(cwd, "sent"), body, { flag: "wx" });
        crash();
        return { message_id: 1 };
      },
    },
    42,
    runtime.session,
    inbox,
    AbortSignal.timeout(3000),
  );
} else {
  const tool = point === "write" ? "write" : "task_complete";
  const tasks = new TaskManager(home, inbox, {
    model: faux.getModel(),
    extensions: [
      (pi) => {
        pi.registerProvider(faux.provider);
        pi.on("tool_result", (event) => {
          if (event.toolName === tool && !event.isError) crash();
        });
      },
    ],
  });
  faux.setResponses([
    reply(
      fauxToolCall(
        tool,
        point === "write" ? { path: "marker", content: "once" } : { summary: "submitted" },
      ),
      { stopReason: "toolUse" },
    ),
  ]);
  tasks.start(() => {});
  tasks.create({ title: "crash fixture", instructions: "exercise tool" }, "request");
  // A notification can be enqueued before the SDK emits tool_result.
  await new Promise<void>((resolve) => setTimeout(resolve, 5000));
}
throw Error("did not reach crash point");
