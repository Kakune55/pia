import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TaskManager } from "./tasks";

const taskId = Type.Integer({ minimum: 1 });
const text = Type.String({ minLength: 1, maxLength: 4000 });
const result = (data: unknown, terminate = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  details: data,
  terminate,
});

export function assistantTools(tasks: TaskManager): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "task_create",
      label: "委派任务",
      description:
        "启动独立的后台 Worker，立即返回编号。说明目标、已有信息、授权范围和交付物。结果自动送回，不要轮询。",
      parameters: Type.Object({
        title: Type.String({ minLength: 1, maxLength: 120 }),
        instructions: Type.String({ minLength: 1, maxLength: 16000 }),
        cwd: Type.Optional(Type.String({ minLength: 1 })),
      }),
      async execute(callId, args, _signal, _update, ctx) {
        const key = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId()}:${callId}`;
        return result(tasks.create(args, key));
      },
    });
    pi.registerTool({
      name: "task_list",
      label: "查看任务",
      description: "列出最近任务的编号、标题和状态。",
      parameters: Type.Object({}),
      async execute() {
        return result(tasks.list());
      },
    });
    pi.registerTool({
      name: "task_get",
      label: "查看任务详情",
      description: "按编号查看任务详情、等待原因、结果和产物位置。",
      parameters: Type.Object({ id: taskId }),
      async execute(_, args) {
        const { id, title, state, detail, instructions, cwd } = tasks.get(args.id);
        return result({ id, title, state, detail, instructions, cwd });
      },
    });
    pi.registerTool({
      name: "task_send",
      label: "补充指令",
      description: "向排队或运行中的任务补充方向，或回答等待中的问题并恢复。",
      parameters: Type.Object({ id: taskId, message: text }),
      async execute(_, args) {
        return result(await tasks.send(args.id, args.message));
      },
    });
    pi.registerTool({
      name: "task_resume",
      label: "继续任务",
      description:
        "在原任务会话中继续已完成、失败或中断的任务。先核对副作用，禁止未经确认重复执行。",
      parameters: Type.Object({ id: taskId, message: text }),
      async execute(_, args) {
        return result(tasks.resume(args.id, args.message));
      },
    });
    pi.registerTool({
      name: "task_cancel",
      label: "取消任务",
      description: "停止指定任务。已经发生的外部操作无法回滚。",
      parameters: Type.Object({ id: taskId }),
      async execute(_, args) {
        return result(tasks.cancel(args.id));
      },
    });
  };
}

export type Decision = { state: "waiting" | "completed" | "failed"; detail: string };

export function workerTools(
  stopped: () => boolean,
  message: (body: string) => void,
  finish: (decision: Decision) => void,
): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", () => {
      if (stopped()) return { block: true, terminate: true, reason: "Task already stopped" };
    });
    pi.on("turn_end", () => (stopped() ? { continue: false } : undefined));
    pi.registerTool({
      name: "task_message",
      label: "向主助理汇报",
      description: "发送重要的中间发现，继续工作。普通工具进度无需汇报。",
      parameters: Type.Object({ text }),
      async execute(_, args) {
        message(args.text);
        return result("sent");
      },
    });
    pi.registerTool({
      name: "task_complete",
      label: "提交结果",
      description: "给出结论、证据和可选的产物路径，结束本轮。单独调用。",
      executionMode: "sequential",
      parameters: Type.Object({
        summary: text,
        artifacts: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 12 })),
      }),
      async execute(_, args) {
        finish({
          state: "completed",
          detail: [args.summary, ...(args.artifacts ?? [])].join("\n"),
        });
        return result("completed", true);
      },
    });
    for (const [name, state, description] of [
      ["task_wait", "waiting", "说明需要决定的问题、选项和建议，暂停等待回答。单独调用。"],
      ["task_fail", "failed", "说明失败原因、已尝试的步骤及证据，结束本轮。单独调用。"],
    ] as const) {
      pi.registerTool({
        name,
        label: name,
        description,
        executionMode: "sequential",
        parameters: Type.Object({ reason: text }),
        async execute(_, args) {
          finish({ state, detail: args.reason });
          return result(state, true);
        },
      });
    }
  };
}
