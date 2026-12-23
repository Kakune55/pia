import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Scope requests to one Pi session and one turn. Never call compact() from
// inside a tool: Pi aborts the active agent run before manual compaction.
const pending = new WeakMap<object, string>();

export const compactionTool: ExtensionFactory = (pi) => {
  let background = false;
  pi.on("before_agent_start", (event, ctx) => {
    pending.delete(ctx.sessionManager);
    background = event.messageType === "custom";
  });
  pi.registerTool({
    name: "compact_context",
    label: "本轮结束后压缩上下文",
    description:
      "仅当长阶段已结束且大量中间材料不再需要时，偶尔请求压缩自己的会话。会额外调用模型；Pi 也会自动压缩。focus 简述应保留的决定、路径和未完成事项。本轮仍须正常回复或提交任务结果。",
    parameters: Type.Object({ focus: Type.Optional(Type.String({ maxLength: 1000 })) }),
    async execute(_, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (background) throw Error("后台回报轮次不安排压缩。");
      if (pending.has(ctx.sessionManager)) throw Error("本轮已安排压缩。");
      pending.set(ctx.sessionManager, args.focus?.trim() ?? "");
      return {
        content: [{ type: "text", text: "已请求本轮成功结束后空闲时压缩，尚未执行。新消息优先。" }],
        details: {},
      };
    },
  });
};

export function takeCompaction(session: AgentSession) {
  const key = session.sessionManager;
  const focus = pending.get(key);
  pending.delete(key);
  return focus;
}

export async function compactIdle(session: AgentSession, focus: string, signal?: AbortSignal) {
  if (!session.isIdle || signal?.aborted) return false;
  const cancel = () => session.abortCompaction();
  const timeout = AbortSignal.timeout(90000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.addEventListener("abort", cancel, { once: true });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "compaction_start" && stop.aborted) cancel();
  });
  try {
    await session.compact(focus || undefined);
    return true;
  } catch {
    if (!stop.aborted) console.warn("pia: requested compaction skipped or failed");
    return false;
  } finally {
    stop.removeEventListener("abort", cancel);
    unsubscribe();
  }
}
