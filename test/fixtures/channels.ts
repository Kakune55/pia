import "../../src/startup";
import { fauxProvider } from "@earendil-works/pi-ai";
import { queryChannels } from "../../src/admin";
import { QQ } from "../../src/qq";
import { serve } from "../../src/serve";
import { Telegram } from "../../src/telegram";
import { Wechat } from "../../src/wechat";

const home = process.env.PIA_HOME;
if (!home || home !== process.env.HOME || process.env.PI_OFFLINE !== "1")
  throw Error("fixture requires an isolated test home");
Object.assign(globalThis, { testProvider: fauxProvider().provider });

// Keep the real SDK sessions, inboxes and admin sockets. Replace only network I/O.
const ready = Promise.withResolvers<void>();
let started = 0;
function wait(signal: AbortSignal) {
  if (++started === 3) ready.resolve();
  return new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
}
Telegram.prototype.me = async () => ({ id: 42 });
Telegram.prototype.poll = (_, signal) => wait(signal);
Wechat.prototype.poll = (_, signal) => wait(signal);
QQ.prototype.connect = wait;

const stop = new AbortController();
const running = serve(home, stop.signal);
try {
  await Promise.race([ready.promise, running]);
  const status = await queryChannels(home, "status");
  if (!status.ok || process.env.PIA_TELEGRAM_TOKEN) throw Error("channel startup failed");
  console.log(status.text);
} finally {
  stop.abort();
  await running;
}
