import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parse } from "jsonc-parser";
import type { Inbox } from "./inbox";
import { paths } from "./paths";

export const updateReport = Number.MIN_SAFE_INTEGER + 1;
const releases = "https://github.com/Kakune55/pia/releases";
const stable = /^v(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const hour = 3600000;

// The launcher changes on install, while the service keeps its original PIA_VERSION.
function installed() {
  const file =
    process.env.PIA_SERVICE_SCOPE === "user"
      ? join(homedir(), ".local/bin/pia")
      : "/usr/local/bin/pia";
  return /^export PIA_VERSION='([^']+)'$/m.exec(readFileSync(file, "utf8"))?.[1];
}

export function updateNotice(current: string, latest: string, reply?: string) {
  const message =
    reply?.includes(latest) && reply.includes(current)
      ? reply
      : `pia 有新版本：${current} → ${latest}。要帮你更新吗？`;
  return `${message}\n${releases}/tag/${latest}`;
}

export class UpdateChecks {
  private channels = new Map<Inbox, () => void>();
  private file: string;
  constructor(
    home: string,
    private version: () => string | undefined = installed,
    private request: (url: string, options: RequestInit) => Promise<Response> = fetch,
  ) {
    this.file = paths(home).check;
  }

  register(inbox: Inbox, wake: () => void) {
    this.channels.set(inbox, wake);
    return () => this.channels.delete(inbox);
  }

  // A queued report may outlive the installation it was created for.
  pending(body: string) {
    try {
      const { latest } = JSON.parse(body);
      const current = this.version();
      if (
        current &&
        stable.test(current) &&
        typeof latest === "string" &&
        stable.test(latest) &&
        Bun.semver.order(latest, current) > 0
      )
        return { current, latest };
    } catch {
      // Never feed an unverified version or launcher error to the model.
    }
  }

  async run(signal: AbortSignal) {
    let delay = 60000;
    while (!signal.aborted) {
      await pause(delay, undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
      delay = await this.check(signal);
    }
  }

  async check(signal: AbortSignal, now = Date.now()) {
    try {
      if (!this.channels.size) return hour;
      const state = existsSync(this.file) ? (parse(readFileSync(this.file, "utf8")) ?? {}) : {};
      const elapsed = now - state.checked;
      if (elapsed >= 0 && elapsed < 24 * hour) return 24 * hour - elapsed;
      const response = await this.request(`${releases}/latest/download/VERSION`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return hour;
      }
      const latest = (await response.text()).trim();
      if (signal.aborted || !stable.test(latest) || !this.channels.size) return hour;
      const current = this.version();
      if (!current || !stable.test(current)) return hour;
      const notified =
        typeof state.notified === "string" && stable.test(state.notified)
          ? state.notified
          : undefined;
      const newer =
        Bun.semver.order(latest, current) > 0 &&
        (!notified || Bun.semver.order(latest, notified) > 0);
      const tmp = `${this.file}.${crypto.randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ checked: now, notified: newer ? latest : notified }), {
        mode: 0o600,
        flag: "wx",
      });
      try {
        if (newer) {
          const target = [...this.channels.keys()].sort((a, b) => b.lastInput - a.lastInput)[0];
          if (!target) return hour;
          target.report(updateReport, JSON.stringify({ current, latest }));
          this.channels.get(target)?.();
        }
        renameSync(tmp, this.file);
      } finally {
        rmSync(tmp, { force: true });
      }
      return 24 * hour;
    } catch {
      return hour;
    }
  }
}

export function startUpdates(home: string, signal: AbortSignal) {
  if (process.env.PI_OFFLINE !== undefined || !stable.test(process.env.PIA_VERSION ?? "")) return;
  const file = join(home, "settings.json");
  if (
    existsSync(file) &&
    parse(readFileSync(file, "utf8"), [], { allowTrailingComma: true })?.checkForUpdates === false
  )
    return;
  const checks = new UpdateChecks(home);
  void checks.run(signal);
  return checks;
}
