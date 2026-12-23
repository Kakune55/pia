import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { startAdmin } from "./admin";
import { deliveryTools, prepareAttachments } from "./attachments";
import { eventTools } from "./event-tools";
import { Events, eventReport, startWebhook } from "./events";
import { Inbox, type Report } from "./inbox";
import { scheduleTools } from "./schedules";
import { openRuntime, prepareHome } from "./session";
import { assistantTools } from "./task-tools";
import { TaskManager } from "./tasks";
import { Telegram, TelegramError, telegramConfig } from "./telegram";
import { Terminal, terminalTools } from "./terminal";

// One consumer per queue. SQLite holds the work; a wakeup only asks us to check again.
class Wakeup {
  private resume?: () => void;

  wake() {
    this.resume?.();
  }

  wait(delay?: number) {
    return new Promise<void>((resolve) => {
      const timer = delay === undefined ? undefined : setTimeout(() => this.wake(), delay);
      this.resume = () => {
        clearTimeout(timer);
        this.resume = undefined;
        resolve();
      };
    });
  }
}

async function answer(session: AgentSession, input: string | Report[], images?: ImageContent[]) {
  try {
    if (typeof input === "string") {
      await session.prompt(input, { expandPromptTemplates: false, images });
    } else {
      const kind =
        input[0]?.taskId === eventReport
          ? "event"
          : input[0]?.taskId === 0
            ? "terminal"
            : input.some((r) => r.taskId < 0)
              ? "check"
              : "worker";
      await session.sendCustomMessage(
        {
          customType:
            kind === "check" && !JSON.parse(input[0]?.body ?? "{}").scoped
              ? "pia:scheduled"
              : `pia:${kind}`,
          display: false,
          content: input.map((report) => `[pia:${kind}] ${report.body}`).join("\n"),
          details: input.map(({ id, taskId }) => ({ id, taskId })),
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    }
    const last = session.messages.at(-1);
    if (last?.role === "assistant" && last.stopReason === "stop") {
      const text = session.getLastAssistantText()?.trim();
      // Some providers emit a broken tool call as a successful plain text reply.
      // Never interpret it as a call or replay a turn that may have changed state.
      if (
        text &&
        /^(?:<tool_call>|<function=[\w.-]+>)[\s\S]*<\/(?:function|tool_call)>$/i.test(text)
      ) {
        console.warn("pia: malformed tool call in assistant text");
        return typeof input === "string"
          ? "这次工具调用格式异常，没能确认结果。继续前请先核对进度。"
          : undefined;
      }
      return text || "这次没有生成文字回复。";
    }
    if (typeof input === "string" && last?.role === "assistant" && last.stopReason === "error") {
      const reason = last.errorMessage ?? "";
      // Match provider diagnostics locally. Their contents must never reach chat or logs.
      const advice = "部分操作可能已执行，继续前请先核对进度。";
      if (/^\s*429\b|rate_limit_exceeded/i.test(reason))
        return `模型服务限流，请稍后再试。${advice}`;
      if (/^\s*401\b/.test(reason)) return `模型认证失败，请检查登录配置。${advice}`;
      if (/^\s*5\d\d\b|ETIMEDOUT|ECONNRESET|fetch failed|timed out/i.test(reason))
        return `暂时无法连接模型服务。${advice}`;
    }
  } catch {
    // Provider and tool errors may include credentials or the original prompt.
  }
  return undefined;
}

// Only retry idempotent reads. Sending a message has its own delivery policy.
export async function telegramRead<T>(
  operation: "getMe" | "poll",
  signal: AbortSignal,
  read: () => Promise<T>,
  onRetry?: () => void,
) {
  let backoff = 1;
  while (!signal.aborted) {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) return;
      if (
        !(error instanceof TelegramError) ||
        (error.code && error.code < 500 && error.code !== 429)
      )
        throw error;
      const seconds = error.retryAfter ?? backoff;
      onRetry?.();
      console.warn(
        `pia: Telegram ${operation} failed (${error.reason ?? error.code}), retry in ${seconds}s`,
      );
      await pause(Math.min(seconds, 604800) * 1000, undefined, { signal }).catch(() => {});
      backoff = Math.min(30, backoff * 2);
    }
  }
}

export async function runTelegram(
  api: Pick<Telegram, "poll" | "send"> &
    Partial<Pick<Telegram, "typing" | "download" | "sendDocument">>,
  owner: number,
  session: AgentSession,
  inbox: Inbox,
  signal: AbortSignal,
  tasks?: TaskManager,
  terminal?: Terminal,
  events?: Events,
) {
  const shutdown = new AbortController();
  const closed = AbortSignal.any([signal, shutdown.signal]);
  const input = new Wakeup();
  const output = new Wakeup();
  inbox.onOutput = () => output.wake();
  const clock = new Wakeup();
  inbox.schedules.onChange = () => clock.wake();
  if (events) events.onChange = () => clock.wake();
  async function schedule() {
    while (!closed.aborted) {
      const fired = inbox.schedules.fire();
      if (events?.fire() || fired) {
        input.wake();
        output.wake();
      }
      const timer = inbox.schedules.delay();
      const eventDelay = events?.delay();
      await clock.wait(
        timer === undefined
          ? eventDelay
          : eventDelay === undefined
            ? timer
            : Math.min(timer, eventDelay),
      );
    }
  }
  let typing: AbortController | undefined;
  function startTyping() {
    if (!api.typing || typing) return;
    typing = new AbortController();
    const signal = typing.signal;
    const send = () => api.typing?.(owner, signal).catch(() => {});
    void send();
    const timer = setInterval(send, 4000);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }
  function stopTyping() {
    typing?.abort();
    typing = undefined;
  }
  let cancelled = false;
  let userTurn = false;
  // A successful foreground answer can consume final results it already saw.
  const startedJobs = new Set<number>();
  const readJobs = new Set<number>();
  let source = "assistant";
  const identifiers: Record<string, string> = {
    task_create: "task",
    bash: "job",
    send_file: "outbox",
    schedule_create: "schedule",
  };
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_start")
      console.info(`pia: ${source} tool ${event.toolName}`);
    if (event.type === "tool_execution_end") {
      const type = identifiers[event.toolName];
      const id = event.result?.details?.id;
      if (userTurn && !event.isError && Number.isSafeInteger(id)) {
        const state = event.result.details.state;
        if (event.toolName === "bash" && state === "running") startedJobs.add(id);
        if (event.toolName === "terminal_read" && state === "completed" && startedJobs.has(id))
          readJobs.add(id);
      }
      console.info(
        `pia: ${source} tool ${event.toolName} ${event.isError ? "failed" : "finished"}${type && Number.isSafeInteger(id) ? ` -> ${type} ${id}` : ""}`,
      );
    }
  });
  const steered: NonNullable<ReturnType<Inbox["claimSteering"]>>[] = [];
  let submitting: Promise<void> | undefined;
  async function steer(minId: number) {
    const batch = inbox.claimSteering(minId);
    if (!batch) return;
    try {
      if ((await session.steer(batch.text)) === "queued") {
        steered.push(batch);
        console.info(`pia: updates ${batch.first}-${batch.last} queued for ${source}`);
      } else inbox.restoreSteering(batch);
    } catch {
      inbox.restoreSteering(batch);
    }
  }
  let download: AbortController | undefined;
  function cancelTurn() {
    download?.abort();
    stopTyping();
    cancelled = true;
    session.clearQueue();
    void session.abort().catch(() => console.error("pia: abort failed"));
  }
  const stop = () => {
    clock.wake();
    input.wake();
    output.wake();
    cancelTurn();
  };
  closed.addEventListener("abort", stop, { once: true });

  async function receive() {
    while (!closed.aborted) {
      const updates = await telegramRead(
        "poll",
        closed,
        () => api.poll(inbox.offset, closed),
        () => {
          inbox.pollFailures++;
        },
      );
      if (closed.aborted || !updates) continue;
      if (inbox.pollFailures)
        console.info(`pia: Telegram polling recovered after ${inbox.pollFailures} failures`);
      inbox.pollFailures = 0;
      inbox.lastPoll = Date.now();
      if (!updates.length) continue;
      const minId = inbox.offset;
      const cancel = inbox.accept(updates, Date.now(), tasks, terminal);
      if (cancel) cancelTurn();
      else if (userTurn && !cancelled && session.isStreaming) {
        submitting = steer(minId);
        await submitting;
      }
      input.wake();
      output.wake();
    }
  }

  async function respond() {
    while (!closed.aborted) {
      const batch = inbox.nextBatch();
      if (batch) startTyping();
      const reports = batch ? [] : inbox.claimReports();
      if (!reports.length && (!batch || "delay" in batch)) {
        await input.wait(batch?.delay);
        continue;
      }
      const user = batch && "id" in batch ? batch : undefined;
      source = user
        ? `update ${user.id}`
        : `reports ${reports
            .map(({ taskId, body }) => {
              if (taskId > 0) return `task ${taskId}`;
              if (taskId === eventReport) return `event ${JSON.parse(body).id}`;
              if (taskId < 0) return `schedule ${-taskId}`;
              try {
                const id = JSON.parse(body).id;
                if (Number.isSafeInteger(id)) return `job ${id}`;
              } catch {}
              return "job";
            })
            .join(",")}`;
      console.info(`pia: ${source} -> session ${session.sessionId}`);
      const started = performance.now();
      cancelled = false;
      startedJobs.clear();
      readJobs.clear();
      userTurn = !!user;
      let reply: string | undefined;
      if (user?.attachments) {
        download = new AbortController();
        try {
          if (!api.download) throw Error("Missing Telegram download transport");
          const media = await prepareAttachments(
            { download: api.download.bind(api) },
            session.sessionManager.getCwd(),
            user.attachments,
            !!session.model?.input.includes("image"),
            download.signal,
          );
          if (!cancelled && !closed.aborted)
            reply = await answer(session, `${user.text}\n\n${media.notes}`, media.images);
        } catch (error) {
          reply =
            error instanceof TelegramError && error.code === 413
              ? "这批附件超过 20 MiB，未执行本批请求。请拆分或压缩后重发。"
              : "附件下载或保存失败，未执行本批请求。请重新发送附件和说明。";
        } finally {
          download = undefined;
        }
      } else reply = await answer(session, user?.text ?? reports);
      userTurn = false;
      const last = session.messages.at(-1);
      const consumed =
        last?.role === "assistant" &&
        last.stopReason === "stop" &&
        reply &&
        reply === session.getLastAssistantText()?.trim() &&
        !steered.length
          ? readJobs
          : undefined;
      await submitting;
      submitting = undefined;
      // A message may have arrived between the final model response and
      // Pi settling. Put any unconsumed inputs back in the durable inbox.
      if (steered.length) {
        const unused = session.clearQueue().steering;
        for (const batch of steered.splice(0)) {
          if (!cancelled && unused.includes(batch.text)) inbox.restoreSteering(batch);
        }
      }
      stopTyping();
      if (closed.aborted) return;
      if (cancelled) {
        console.info(`pia: ${source} cancelled`);
        continue;
      }
      if (!reply) console.error(`pia: ${source} assistant turn failed`);
      const ids = user
        ? inbox.finish(
            user.id,
            reply ?? "这次执行没有正常完成。部分操作可能已执行，继续前请先核对进度。",
            consumed,
          )
        : inbox.finishReports(
            reply === "[silent]"
              ? ""
              : (reply ??
                  (reports[0]?.taskId === 0
                    ? "后台命令汇报失败，请用 /jobs 查看状态。"
                    : reports[0]?.taskId === eventReport
                      ? "外部事件处理失败，请核对执行情况。"
                      : reports.some((r) => r.taskId < 0)
                        ? "定时检查或后台汇报未正常完成，请核实执行情况。"
                        : "有后台任务更新，汇报失败。请用 /tasks 查看。")),
          );
      console.info(
        `pia: ${source} -> ${ids?.length ? `outbox ${ids.join(",")}` : "no reply"} turnMs=${Math.round(performance.now() - started)}`,
      );
      output.wake();
    }
  }

  async function deliver() {
    while (!closed.aborted) {
      const next = inbox.nextOutput();
      if (!next) {
        await output.wait(inbox.retryDelay());
        continue;
      }
      try {
        const started = performance.now();
        const payload = inbox.payload(next.id);
        let sent: { message_id: number };
        if (payload?.name && payload.data) {
          if (!api.sendDocument) throw new TelegramError(400);
          sent = await api.sendDocument(owner, payload.name, payload.data, closed);
        } else
          sent = await api.send(
            owner,
            next.body,
            payload?.entities ? JSON.parse(payload.entities) : undefined,
            closed,
          );
        inbox.delivery(next.id, "sent", sent.message_id);
        console.info(
          `pia: outbox ${next.id} -> Telegram message ${sent.message_id} delivered sendMs=${Math.round(performance.now() - started)}`,
        );
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (error.code === 429) {
          inbox.rateLimited(next.id, error.retryAfter ?? 5);
          console.warn(`pia: outbox ${next.id} rate limited; delivery deferred`);
          continue;
        }
        // Leave the in-flight record for restart recovery if shutdown interrupted I/O.
        if (closed.aborted) return;
        if ((!error.code || error.code >= 500) && inbox.retryReminder(next.id)) {
          console.warn(`pia: reminder ${next.id} retry scheduled (${error.reason ?? error.code})`);
          continue;
        }
        // Ordinary replies are only resent on explicit request.
        inbox.delivery(next.id, error.code && error.code < 500 ? "failed" : "unknown");
        if (inbox.payload(next.id)?.name)
          inbox.notify(`文件 #${next.id} 未确认送达。请先核对，必要时用 /resend ${next.id} 补发。`);
        console.error(`pia: outbox ${next.id} delivery failed (${error.reason ?? error.code})`);
        if (error.code === 401 || error.code === 403) throw error;
      }
    }
  }

  if (!closed.aborted) tasks?.start(() => input.wake());
  if (terminal) terminal.onReport = () => input.wake();
  const loops = [receive(), schedule(), respond(), deliver()];
  try {
    await Promise.all(loops);
  } finally {
    shutdown.abort();
    inbox.schedules.onChange = undefined;
    if (events) events.onChange = undefined;
    inbox.onOutput = undefined;
    await Promise.allSettled([...loops, tasks?.close(), terminal?.close()]);
    unsubscribe();
  }
}

export async function serve(home: string, signal: AbortSignal) {
  if (!Bun.which("rg")) console.warn("pia: ripgrep unavailable; memory_search requires rg");
  const { token, owner, proxy } = telegramConfig(process.env);
  delete process.env.PIA_TELEGRAM_TOKEN;
  delete process.env.PIA_TELEGRAM_PROXY;
  const api = new Telegram(token, fetch, proxy);
  const bot = await telegramRead("getMe", signal, () => api.me(signal));
  if (!bot || signal.aborted) return;
  const { cwd, sessions } = prepareHome(home);
  const inbox = new Inbox(join(home, `telegram-${bot.id}.sqlite`), owner);
  try {
    process.chdir(cwd);
    const manager = SessionManager.continueRecent(
      cwd,
      join(sessions, `telegram-${bot.id}-${owner}`),
    );
    const tasks = new TaskManager(home, inbox);
    const events = new Events(inbox, tasks);
    const terminal = new Terminal(inbox, cwd);
    const runtime = await openRuntime({
      home,
      role: "assistant",
      manager,
      extensions: [
        assistantTools(tasks),
        scheduleTools(inbox.schedules),
        eventTools(events),
        terminalTools(terminal),
        deliveryTools(inbox, cwd),
      ],
    });
    try {
      const session = runtime.session;
      await session.bindExtensions({});
      if (!session.model)
        throw Error("No model available. Run bun run pia and configure /login and /model.");
      console.info(
        `pia: Telegram polling started, model ${session.model.provider}/${session.model.id}`,
      );
      let stopAdmin: (() => Promise<void>) | undefined;
      let webhook: ReturnType<typeof startWebhook> | undefined;
      if (process.env.PIA_EVENT_PORT !== "0") {
        try {
          webhook = startWebhook(
            events,
            Number(process.env.PIA_EVENT_PORT ?? 8791),
            process.env.PIA_EVENT_HOST ?? "127.0.0.1",
          );
          console.info(`pia: Webhook listening ${events.endpoint}`);
        } catch {
          console.warn("pia: Webhook unavailable; check PIA_EVENT_HOST and PIA_EVENT_PORT");
        }
      }
      try {
        stopAdmin = startAdmin(home, session, inbox, tasks, terminal, events);
      } catch {
        console.warn(
          "pia: local status socket unavailable; check run/ permissions and path length",
        );
      }
      try {
        await runTelegram(api, owner, session, inbox, signal, tasks, terminal, events);
      } finally {
        await Promise.allSettled([stopAdmin?.(), webhook?.stop(true)]);
      }
    } finally {
      await runtime.dispose();
    }
  } finally {
    inbox.close();
  }
}
