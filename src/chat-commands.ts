import type { Inbox } from "./inbox";
import { processStatus } from "./resources";
import type { Terminal } from "./terminal";

export interface TaskControls {
  wakes?: { summary(): string; cancel(id: number): string; running?: number };
  runningCount?(): number;
  summary(query?: string): string;
  history?: { describe(id: number): string };
  cancel(id: number): string;
}

const help = `我是 pia。可以让我记住偏好、后台调研，或说「十分钟后提醒我喝水」。

对话
/status 查看进度 · /stop 停止回复
/usage 上下文和用量 · /model 模型 · /thinking 思考等级
/reload 重载配置和 MCP

后台
/tasks 查看任务，可加关键词搜索
/task 3 查看历程 · /cancel 3 取消任务
/jobs 查看命令 · /kill 1 停止命令
/wakes 查看自主唤醒 · /unwake 2 取消唤醒

定时与投递
/schedules 查看安排 · /runs 执行历史
/unschedule 2 取消安排
/outbox 投递异常 · /resend 5 补发消息`;

function background(tasks?: TaskControls, terminal?: Terminal) {
  const workers = tasks?.runningCount?.() ?? 0;
  const wakes = tasks?.wakes?.running ?? 0;
  const jobs = terminal?.runningCount() ?? 0;
  return (
    (workers ? `\n${workers} 个后台任务运行中（/tasks）。` : "") +
    (wakes ? `\n${wakes} 项自主跟进运行中（/wakes）。` : "") +
    (jobs ? `\n${jobs} 条后台命令运行中（/jobs）。` : "")
  );
}

// Synchronous controls run inside Inbox.accept's transaction. Unknown input goes to Pi.
export function chatCommand(
  inbox: Inbox,
  text: string,
  reply: (body: string) => void,
  tasks?: TaskControls,
  terminal?: Terminal,
) {
  const { schedules } = inbox;
  if (text === "/stop" || text === "/cancel") {
    reply(inbox.stopReply() + background(tasks, terminal));
    return "stop";
  }
  if (text === "/outbox") reply(inbox.failedOutputs());
  else if (text === "/status")
    reply(`${inbox.status()}${background(tasks, terminal)}\n${processStatus()}`);
  else if (text === "/usage")
    reply(
      `${inbox.models?.usageText() ?? "会话用量暂不可用。"}\n全局用量：/usage today · /usage 7d · /usage all`,
    );
  else if (text === "/start" || text === "/help") reply(help);
  else if (text === "/runs") reply(schedules.runs());
  else if (text === "/schedules") reply(schedules.list());
  else if (text === "/wakes" && tasks?.wakes) reply(tasks.wakes.summary());
  else if (text === "/jobs" && terminal) reply(terminal.summary());
  else if ((text === "/tasks" || text.startsWith("/tasks ")) && tasks)
    reply(tasks.summary(text.slice(6).trim()));
  else {
    const match = /^\/([a-z]+) (\d+)$/.exec(text);
    if (!match || (match[1] !== "cancel" && match[2]?.startsWith("0"))) return;
    const id = Number(match[2]);
    const command = match[1];
    if (command === "resend") {
      if (!inbox.resend(id)) reply("该消息已送达、正在发送或不存在。用 /outbox 查看可补发的消息。");
    } else if (command === "runs") reply(schedules.runs(id));
    else if (command === "unwake" && tasks?.wakes) reply(tasks.wakes.cancel(id));
    else if (command === "unschedule") reply(schedules.cancel(id));
    else if (command === "kill" && terminal) reply(terminal.stop(id));
    else if (command === "task" && tasks?.history) reply(tasks.history.describe(id));
    else if (command === "cancel" && tasks) reply(tasks.cancel(id));
    else return;
  }
  return "handled";
}
