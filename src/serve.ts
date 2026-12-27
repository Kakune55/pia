import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { startAdmin } from "./admin";
import { deliveryTools, prepareAttachments, promptWithAttachments } from "./attachments";
import {
  type Channel,
  ChannelError,
  type ChannelName,
  channelLabels,
  channelNames,
  localPeer,
  type ReplyProgress,
  type Update,
} from "./channel";
import { compactIdle, takeCompaction } from "./compaction";
import { eventTools } from "./event-tools";
import { Events, eventReport, startWebhook } from "./events";
import { Inbox, type Report } from "./inbox";
import type { MailWatch } from "./mail-watch";
import { ModelControl, modelFailure } from "./models";
import { paths } from "./paths";
import { QQ, qqAccount } from "./qq";
import { LowSpace } from "./resources";
import { Restarts } from "./restart";
import { localTime, scheduleTools } from "./schedules";
import { secretTool } from "./secrets";
import { openRuntime, prepareHome } from "./session";
import { disabledChannels } from "./settings";
import { assistantTools } from "./task-tools";
import { TaskManager } from "./tasks";
import { Telegram, telegramConfig, telegramFile } from "./telegram";
import { Terminal, terminalTools } from "./terminal";
import { startUpdates, type UpdateChecks, updateNotice, updateReport } from "./updates";
import { usageCommand } from "./usage";
import { wakeReport, wakeTool } from "./wakes";
import { Wechat, wechatAccount } from "./wechat";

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
      const previous = session.messages.findLast((m) => m.role === "user");
      const now = Date.now();
      if (
        previous &&
        previous.timestamp < now &&
        new Date(previous.timestamp).toDateString() !== new Date(now).toDateString()
      )
        input = `[上次用户消息记录于 ${localTime(previous.timestamp)}，本轮已跨日。]\n${input}`;
      await promptWithAttachments(session, input, images);
    } else {
      const kind =
        input[0]?.taskId === wakeReport
          ? "wake"
          : input[0]?.taskId === eventReport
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
    if (typeof input === "string" && last?.role === "assistant" && last.stopReason === "error")
      return modelFailure(last.errorMessage);
  } catch {
    // Provider and tool errors may include credentials or the original prompt.
  }
  return undefined;
}

// Only retry idempotent reads. Sending a message has its own delivery policy.
export async function channelRead<T>(
  operation: "getMe" | "poll",
  signal: AbortSignal,
  read: () => Promise<T>,
  onRetry?: () => void,
  channel = "Telegram",
) {
  let backoff = 1;
  while (!signal.aborted) {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) return;
      if (
        !(error instanceof ChannelError) ||
        (error.code && error.code < 500 && error.code !== 429)
      )
        throw error;
      const seconds = error.retryAfter ?? backoff;
      onRetry?.();
      console.warn(
        `pia: ${channel} ${operation} failed (${error.reason ?? error.code}), retry in ${seconds}s`,
      );
      await pause(Math.min(seconds, 604800) * 1000, undefined, { signal }).catch(() => {});
      backoff = Math.min(30, backoff * 2);
    }
  }
}

export async function runChannel(
  api: Channel,
  owner: number,
  session: AgentSession,
  inbox: Inbox,
  signal: AbortSignal,
  tasks?: TaskManager,
  terminal?: Terminal,
  events?: Events,
  restarts?: Restarts,
  updates?: UpdateChecks,
) {
  const models = new ModelControl(session, inbox);
  await models.restore();
  inbox.models = models;
  const shutdown = new AbortController();
  const closed = AbortSignal.any([signal, shutdown.signal]);
  const input = new Wakeup();
  const output = new Wakeup();
  inbox.onOutput = () => output.wake();
  const unregisterUpdates = updates?.register(inbox, () => input.wake());
  const unregister = restarts?.register(inbox, () => {
    if (closed.aborted || inbox.activity || inbox.busy() || models.pending || !session.isIdle)
      return "有对话或汇报正在处理";
    if (tasks?.hasWork()) return "有待处理、运行中或等待回复的后台工作";
    if (terminal?.runningCount()) return "有后台命令正在执行";
    if (events?.delay() !== undefined || (inbox.schedules.delay() ?? Infinity) <= 30000)
      return "有待处理事件或即将到期的安排";
    if (inbox.db.query("SELECT 1 FROM outbox WHERE state IN ('pending','sending') LIMIT 1").get())
      return "有消息正在投递";
  });
  const clock = new Wakeup();
  inbox.schedules.onChange = () => clock.wake();
  if (tasks) tasks.wakes.onChange = () => clock.wake();
  if (events) events.onChange = () => clock.wake();
  async function schedule() {
    while (!closed.aborted) {
      const fired = inbox.schedules.fire();
      if (tasks?.wakeDelay() === 1) tasks.schedule();
      if (events?.fire() || fired) {
        input.wake();
        output.wake();
      }
      const delays = [inbox.schedules.delay(), events?.delay(), tasks?.wakeDelay()].filter(
        (d) => d !== undefined,
      );
      await clock.wait(delays.length ? Math.min(...delays) : undefined);
    }
  }
  let typing: AbortController | undefined;
  let typingReply: { input: number; last: number } | undefined;
  function startTyping() {
    // A newer turn takes precedence over a reply still in transit.
    typingReply = undefined;
    if (!api.typing || typing) return;
    typing = new AbortController();
    const signal = typing.signal;
    let sending = false;
    const send = async () => {
      if (sending || signal.aborted) return;
      sending = true;
      try {
        await api.typing?.(owner, signal, typingReply?.input);
      } catch {
        if (!signal.aborted) console.warn(`pia: ${inbox.channel} typing notification failed`);
      } finally {
        sending = false;
      }
    };
    void send();
    const timer = setInterval(send, api.typingIntervalMs ?? 4000);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }
  function stopTyping() {
    typingReply = undefined;
    typing?.abort();
    typing = undefined;
  }
  let cancelled = false;
  let userTurn = false;
  let progress: ReplyProgress | undefined;
  // A successful foreground answer can consume final results it already saw.
  const startedJobs = new Set<number>();
  let startedTask = false;
  const readJobs = new Set<number>();
  let source = "assistant";
  const identifiers: Record<string, string> = {
    task_create: "task",
    bash: "job",
    send_file: "outbox",
    schedule_create: "schedule",
  };
  const toolLabels = new Map([
    ["bash", "执行命令"],
    ["read", "读取文件"],
    ["write", "写入文件"],
    ["edit", "编辑文件"],
    ["memory_search", "检索记忆"],
    ["mail_search", "搜索邮件"],
    ["mail_read", "读取邮件"],
    ["mail_send", "撰写邮件"],
    ["mail_manage", "管理邮箱"],
    ["wake", "管理自主唤醒"],
    ["send_file", "将文件加入发件箱"],
    ["task_create", "安排后台任务"],
  ]);
  const toolsInFlight = new Map<string, string>();
  const unsubscribe = session.subscribe((event) => {
    const activity = inbox.activity;
    if (activity) {
      if (event.type === "message_end" && event.message.role === "assistant") progress?.reset?.();
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta") {
          activity.stage = "正在生成回复";
          progress?.delta?.(update.delta);
        }
        if (update.type === "thinking_delta") activity.stage = "正在思考";
      }
      if (event.type === "tool_execution_start") {
        const label = toolLabels.get(event.toolName) ?? "使用工具";
        activity.stage = `正在${label}`;
        toolsInFlight.set(event.toolCallId, label);
        progress?.tool?.(event.toolCallId, label, "start");
      }
      if (event.type === "tool_execution_end") {
        const label = toolsInFlight.get(event.toolCallId);
        if (label)
          progress?.tool?.(event.toolCallId, label, event.isError ? "failed" : "completed");
        toolsInFlight.delete(event.toolCallId);
        activity.stage = `正在${toolsInFlight.values().next().value ?? "处理结果"}`;
      }
    }
    if (event.type === "tool_execution_start")
      console.info(`pia: ${source} tool ${event.toolName}`);
    if (event.type === "tool_execution_end") {
      const type = identifiers[event.toolName];
      const id = event.result?.details?.id;
      if (userTurn && !event.isError && Number.isSafeInteger(id)) {
        const state = event.result.details.state;
        if (event.toolName === "bash" && state === "running") startedJobs.add(id);
        if (event.toolName === "task_create") startedTask = true;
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
  let compacting: AbortController | undefined;
  function cancelTurn() {
    inbox.secrets.finish();
    progress?.finish([]);
    progress = undefined;
    compacting?.abort();
    download?.abort();
    stopTyping();
    cancelled = true;
    inbox.activity = undefined;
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
      const updates = await channelRead(
        "poll",
        closed,
        () => api.poll(inbox.offset, closed),
        () => {
          inbox.pollFailures++;
        },
        inbox.channel,
      );
      if (closed.aborted || !updates) continue;
      if (inbox.pollFailures)
        console.info(
          `pia: ${inbox.channel} polling recovered after ${inbox.pollFailures} failures`,
        );
      inbox.pollFailures = 0;
      inbox.lastPoll = Date.now();
      if (Array.isArray(updates) && !updates.length) continue;
      const minId = inbox.offset;
      const consume = (batch: Update[]) => inbox.accept(batch, Date.now(), tasks, terminal);
      const cancel = Array.isArray(updates) ? consume(updates) : updates.accept(consume);
      inbox.restart?.flush();
      if (compacting && inbox.busy()) compacting.abort();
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
      if (models.pending) {
        await models.pending;
        continue;
      }
      const batch = inbox.nextBatch();
      if (batch && "command" in batch) {
        const result =
          batch.command.startsWith("/usage") && inbox.home
            ? await usageCommand(inbox.home, batch.command.split(/\s+/).slice(1), true, closed)
            : await models.run(batch.command);
        inbox.finish(batch.id, result.text);
        continue;
      }
      if (batch) startTyping();
      const reports = batch ? [] : inbox.claimReports();
      if (reports[0]?.taskId === updateReport) {
        const update = updates?.pending(reports[0].body);
        const notice = update ? updateNotice(update.current, update.latest) : "";
        if (notice) {
          await session
            .sendCustomMessage(
              {
                customType: "pia:update",
                display: false,
                content: `[pia:update] 宿主提醒：${notice}`,
              },
              { triggerTurn: false },
            )
            .catch(() => console.warn("pia: could not record update notice in session"));
        }
        inbox.finishReports(notice, true);
        output.wake();
        continue;
      }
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
              if (taskId === wakeReport) return `wake ${JSON.parse(body).id}`;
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
      inbox.activity = {
        started,
        stage: user?.attachments ? "正在接收附件" : user ? "正在处理消息" : "正在处理后台汇报",
      };
      cancelled = false;
      models.reloadRequested = false;
      models.updateRequested = false;
      models.restartRequested = false;
      models.requestedModel = undefined;
      startedJobs.clear();
      startedTask = false;
      toolsInFlight.clear();
      readJobs.clear();
      userTurn = !!user;
      progress = user ? api.beginReply?.(owner) : undefined;
      let reply: string | undefined;
      if (user?.attachments) {
        download = new AbortController();
        try {
          if (!api.download) throw Error("Missing download transport");
          const media = await prepareAttachments(
            { download: api.download.bind(api) },
            session.sessionManager.getCwd(),
            user.attachments,
            !!session.model?.input.includes("image"),
            download.signal,
            session.settingsManager.getImageAutoResize()
              ? session.model?.inputLimits?.images?.resize
              : false,
            inbox.limits,
          );
          if (inbox.activity) inbox.activity.stage = "正在处理消息";
          if (!cancelled && !closed.aborted)
            reply = await answer(session, `${user.text}\n\n${media.notes}`, media.images);
        } catch (error) {
          reply =
            error instanceof LowSpace
              ? error.message
              : error instanceof ChannelError && error.code === 413
                ? `这批附件超过 ${inbox.limits.maxReceiveMiB} MiB，未执行本批请求。请拆分或压缩后重发。`
                : "附件下载或保存失败，未执行本批请求。请重新发送附件和说明。";
        } finally {
          download = undefined;
        }
      } else reply = await answer(session, user?.text ?? reports);
      userTurn = false;
      // A control marker is never a delivered answer. Keep any pending job report
      // and don't authorize deferred actions or replay a possibly mutating turn.
      if (reply && /^\[silent\]$/i.test(reply)) {
        reply =
          user && !startedJobs.size && !startedTask
            ? "这次没有生成有效回复。部分操作可能已执行，继续前请先核对进度。"
            : "";
      }
      const focus = takeCompaction(session);
      inbox.activity = undefined;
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
      if (closed.aborted) return;
      if (cancelled) {
        console.info(`pia: ${source} cancelled`);
        continue;
      }
      if (reply === undefined) console.error(`pia: ${source} assistant turn failed`);
      const ids = user
        ? inbox.finish(
            user.id,
            reply ?? "这次执行没有正常完成。部分操作可能已执行，继续前请先核对进度。",
            consumed,
          )
        : inbox.finishReports(
            reply ??
              (reports[0]?.taskId === 0
                ? "后台命令汇报失败，请用 /jobs 查看状态。"
                : reports[0]?.taskId === wakeReport
                  ? "自主跟进汇报失败，请用 /wakes 核对。"
                  : reports[0]?.taskId === eventReport
                    ? "外部事件处理失败，请核对执行情况。"
                    : reports.some((r) => r.taskId < 0)
                      ? "定时检查或后台汇报未正常完成，请核实执行情况。"
                      : "有后台任务更新，汇报失败。请用 /tasks 查看。"),
            reply === undefined,
          );
      progress?.finish(ids ?? []);
      progress = undefined;
      if (user) {
        const last = ids?.at(-1);
        if (api.typingUntilDelivered && last) typingReply = { input: user.id, last };
        else stopTyping();
      }
      console.info(
        `pia: ${source} -> ${ids?.length ? `outbox ${ids.join(",")}` : "no reply"} turnMs=${Math.round(performance.now() - started)}`,
      );
      output.wake();
      if (
        user &&
        ids?.length &&
        last?.role === "assistant" &&
        last.stopReason === "stop" &&
        reply === session.getLastAssistantText()?.trim()
      ) {
        if (focus !== undefined && !inbox.busy() && !models.pending && !closed.aborted) {
          compacting = new AbortController();
          inbox.activity = { started: performance.now(), stage: "正在压缩上下文" };
          try {
            await compactIdle(session, focus, compacting.signal);
          } finally {
            compacting = undefined;
            inbox.activity = undefined;
          }
        }
        if (models.reloadRequested) {
          if (models.pending) await models.pending;
          if (!closed.aborted) inbox.notify((await models.run("/reload")).text);
        }
        if (models.requestedModel) {
          if (models.pending) await models.pending;
          if (!closed.aborted)
            inbox.notify((await models.run(`/model ${models.requestedModel}`)).text);
        }
        if (models.updateRequested && !closed.aborted) {
          try {
            if (!terminal) throw Error();
            const launcher =
              process.env.PIA_SERVICE_SCOPE === "user"
                ? '"$HOME/.local/bin/pia"'
                : "/usr/local/bin/pia";
            await terminal.start(`pia-update:${user.id}`, {
              command: `${launcher} update`,
              title: "更新 pia 正式版（不重启）",
              background: true,
            });
          } catch {
            inbox.notify("未能启动 pia 更新，请检查 /jobs 和安装账户。");
          }
        } else if (models.restartRequested && !closed.aborted) inbox.restart?.ask();
      }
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
        let sent: { message_id: number | string };
        if (payload?.name) {
          if (!api.sendDocument) throw new ChannelError(400);
          let source: string | Uint8Array | null = payload.data;
          if (payload.snapshot) {
            try {
              source = await inbox.verifySnapshot(payload.snapshot, closed);
            } catch {
              if (closed.aborted) return;
              inbox.delivery(next.id, "failed");
              inbox.notify(
                `文件 #${next.id} 的发送副本无法读取或校验失败，未发送。请从原文件重新发起发送。`,
              );
              continue;
            }
          }
          if (!source) throw new ChannelError(400);
          try {
            sent = await api.sendDocument(
              owner,
              payload.name,
              source,
              closed,
              next.id,
              !!payload.as_document,
            );
          } catch (error) {
            if (error instanceof LowSpace) {
              inbox.delivery(next.id, "failed");
              inbox.notify(
                `文件 #${next.id} 未发送。${error.message}清理后可用 /resend ${next.id}。`,
              );
              continue;
            }
            if (error instanceof ChannelError) throw error;
            throw new ChannelError(0, undefined, "file transport");
          }
        } else
          sent = await api.send(
            owner,
            next.body,
            payload?.entities ? JSON.parse(payload.entities) : undefined,
            closed,
            next.id,
            !!next.markdown,
          );
        inbox.delivery(next.id, "sent", sent.message_id);
        if (typingReply?.last === next.id) stopTyping();
        if (!closed.aborted) inbox.restart?.delivered(next.id);
        console.info(
          `pia: outbox ${next.id} -> ${inbox.channel} message ${sent.message_id} delivered sendMs=${Math.round(performance.now() - started)}`,
        );
      } catch (error) {
        if (!(error instanceof ChannelError)) throw error;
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
        if (typingReply?.last === next.id) stopTyping();
        if (inbox.payload(next.id)?.name)
          inbox.notify(`文件 #${next.id} 未确认送达。请先核对，必要时用 /resend ${next.id} 补发。`);
        console.error(`pia: outbox ${next.id} delivery failed (${error.reason ?? error.code})`);
        if (error.code === 401 || error.code === 403) throw error;
      }
    }
  }

  if (!closed.aborted) tasks?.start(() => input.wake());
  if (terminal) terminal.onReport = () => input.wake();
  const loops = [receive(), schedule(), respond(), deliver(), api.connect?.(closed)];
  try {
    await Promise.all(loops);
  } finally {
    inbox.models = undefined;
    unregisterUpdates?.();
    unregister?.();
    shutdown.abort();
    await models.pending;
    inbox.schedules.onChange = undefined;
    if (tasks) tasks.wakes.onChange = undefined;
    if (events) events.onChange = undefined;
    inbox.onOutput = undefined;
    await Promise.allSettled([...loops, tasks?.close(), terminal?.close()]);
    unsubscribe();
  }
}

function telegramAccount(home: string) {
  const env = process.env.PIA_TELEGRAM_TOKEN ? process.env : telegramFile(home);
  if (!env?.PIA_TELEGRAM_TOKEN) return;
  const config = telegramConfig(env);
  const offset = Number(env.PIA_TELEGRAM_OFFSET ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error("无效的 Telegram 起始位置。");
  return { ...config, offset };
}

export async function serve(home: string, signal: AbortSignal) {
  if (!Bun.which("rg")) console.warn("pia: ripgrep unavailable; memory_search requires rg");
  const { cwd, sessions } = prepareHome(home);
  const files = paths(home);
  process.chdir(cwd);
  const disabled = disabledChannels(home);
  const telegram = disabled.includes("telegram") ? undefined : telegramAccount(home);
  delete process.env.PIA_TELEGRAM_TOKEN;
  delete process.env.PIA_TELEGRAM_PROXY;
  const stop = new AbortController();
  const closed = AbortSignal.any([stop.signal, signal]);
  const updates = startUpdates(home, closed);
  let mail: { watch: MailWatch; assistant: ExtensionFactory; worker: ExtensionFactory } | undefined;
  if (existsSync(join(home, "mail.json"))) {
    try {
      const [{ mailAccount }, { MailWatch }, { mailTools }] = await Promise.all([
        import("./mail"),
        import("./mail-watch"),
        import("./mail-tools"),
      ]);
      const { account } = mailAccount(home);
      if (account) {
        const watch = new MailWatch(home, account);
        mail = {
          watch,
          assistant: mailTools(home, account, watch),
          worker: mailTools(home, account),
        };
      }
    } catch {
      console.warn("pia: 邮箱未启用，请检查 mail.json 和权限。");
    }
  }
  const restarts =
    process.env.PIA_MANAGED_RESTART === "1" && process.env.INVOCATION_ID
      ? new Restarts(() => {
          process.exitCode = 75;
          stop.abort();
        })
      : undefined;

  async function connect(name: ChannelName) {
    if (name === "telegram") {
      if (!telegram) return;
      const { owner, offset, token, proxy } = telegram;
      const api = new Telegram(token, fetch, proxy);
      const bot = await channelRead("getMe", closed, () => api.me(closed));
      if (!bot || closed.aborted) return;
      return {
        owner,
        offset,
        botId: bot.id,
        dir: `telegram-${bot.id}-${owner}`,
        adapter: () => api,
      };
    }
    const { account } = name === "wechat" ? wechatAccount(home) : qqAccount(home);
    if (!account) return;
    const adapter = (inbox: Inbox) =>
      "appId" in account ? new QQ(inbox, account) : new Wechat(inbox, account);
    return { owner: localPeer, offset: 0, dir: name, adapter };
  }

  async function start(name: ChannelName) {
    const connection = await connect(name);
    if (!connection || closed.aborted) return;
    const { owner, offset, botId, dir, adapter } = connection;
    const inbox = new Inbox(files.database(name, botId), owner, channelLabels[name], offset, home);
    try {
      const api = adapter(inbox);
      const tasks = new TaskManager(home, inbox, mail ? { extensions: [mail.worker] } : {});
      const events = name === "telegram" || mail ? new Events(inbox, tasks) : undefined;
      const terminal = new Terminal(inbox, cwd);
      const runtime = await openRuntime({
        home,
        role: "assistant",
        manager: SessionManager.continueRecent(cwd, join(sessions, dir)),
        channel: { name: inbox.channel, textOnly: false },
        extensions: [
          assistantTools(tasks),
          wakeTool(tasks.wakes),
          scheduleTools(inbox.schedules),
          ...(events ? [eventTools(events, mail?.watch, name === "telegram")] : []),
          ...(mail ? [mail.assistant] : []),
          terminalTools(terminal),
          secretTool(inbox.secrets),
          deliveryTools(inbox, cwd),
        ],
      });
      try {
        const { session } = runtime;
        await session.bindExtensions({});
        if (!session.model)
          throw Error("No model available. Run bun run pia and configure /login and /model.");
        const webhook = name === "telegram" && events ? listenWebhook(events) : undefined;
        let stopAdmin: ReturnType<typeof startAdmin> | undefined;
        try {
          stopAdmin = startAdmin(
            { home, name },
            session,
            inbox,
            tasks,
            terminal,
            name === "telegram" ? events : undefined,
          );
        } catch (error) {
          if (name !== "telegram") throw error;
          console.warn(
            "pia: local status socket unavailable; check run/ permissions and path length",
          );
        }
        const unregister = events && mail?.watch.register(name, inbox, events);
        try {
          console.info(
            name === "telegram"
              ? `pia: Telegram polling started, model ${session.model.provider}/${session.model.id}`
              : `pia: ${inbox.channel} started`,
          );
          await runChannel(
            api,
            owner,
            session,
            inbox,
            closed,
            tasks,
            terminal,
            events,
            restarts,
            updates,
          );
        } finally {
          unregister?.();
          await Promise.allSettled([stopAdmin?.(), webhook?.stop(true)]);
        }
      } finally {
        await runtime.dispose();
      }
    } finally {
      inbox.close();
    }
  }
  const enabled = channelNames.filter((name) => !disabled.includes(name));
  const channels = enabled.map((name) =>
    start(name).catch((error) => {
      if (closed.aborted) return;
      if (name === "telegram") throw error;
      const reason =
        error instanceof ChannelError && error.code === 401
          ? "登录失效，需重新扫码"
          : "请检查配置、绑定和网络";
      console.error(`pia: ${name} 渠道停止，${reason}`);
    }),
  );
  try {
    await Promise.all(channels);
    if (
      !closed.aborted &&
      !telegram &&
      disabled.length &&
      enabled.every((name) => name === "telegram" || !existsSync(files.account(name)))
    ) {
      console.info("pia: 没有启用的渠道，运行 pia channel 管理。");
      return;
    }
    if (!closed.aborted)
      throw Error(
        "没有运行中的渠道，请检查 Telegram 配置或运行 pia channel wechat login / pia channel qq login。",
      );
  } catch (error) {
    if (!closed.aborted) throw error;
  } finally {
    stop.abort();
    await Promise.allSettled(channels);
  }
}

function listenWebhook(events: Events) {
  if (process.env.PIA_EVENT_PORT === "0") return;
  try {
    const webhook = startWebhook(
      events,
      Number(process.env.PIA_EVENT_PORT ?? 8791),
      process.env.PIA_EVENT_HOST ?? "127.0.0.1",
    );
    console.info(`pia: Webhook listening ${events.endpoint}`);
    return webhook;
  } catch {
    console.warn("pia: Webhook unavailable; check PIA_EVENT_HOST and PIA_EVENT_PORT");
  }
}
