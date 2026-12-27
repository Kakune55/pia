// Preserve the SQLite encoding: Workers > 0, terminal = 0, schedules < 0
// except for the reserved IDs below. Negative reports are claimed individually.
export const eventReport = Number.MIN_SAFE_INTEGER;
export const updateReport = eventReport + 1;
export const wakeReport = updateReport + 1;
export const maxScheduleId = -wakeReport - 1;
export type Report = { id: number; taskId: number; body: string };

export function reportKind(taskId: number) {
  switch (taskId) {
    case eventReport:
      return "event";
    case updateReport:
      return "update";
    case wakeReport:
      return "wake";
    case 0:
      return "terminal";
    default:
      return taskId > 0 ? "worker" : "check";
  }
}

export const reportFailure = {
  terminal: "后台命令汇报失败，请用 /jobs 查看状态。",
  wake: "自主跟进汇报失败，请用 /wakes 核对。",
  event: "外部事件处理失败，请核对执行情况。",
  check: "定时检查或后台汇报未正常完成，请核实执行情况。",
  worker: "有后台任务更新，汇报失败。请用 /tasks 查看。",
  update: "更新通知处理失败。",
};

export function reportLabel({ taskId, body }: Report) {
  const kind = reportKind(taskId);
  if (kind === "worker") return `task ${taskId}`;
  if (kind === "check") return `schedule ${-taskId}`;
  const label = kind === "terminal" ? "job" : kind;
  try {
    const id = JSON.parse(body).id;
    if (Number.isSafeInteger(id)) return `${label} ${id}`;
  } catch {}
  return label;
}
