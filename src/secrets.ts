import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { jsonResult } from "./tool-utils";

type Request = {
  action: string;
  name?: string;
  reason?: string;
  ttl?: number;
};
type Pending = {
  name: string;
  ttl: number;
  until: number;
  stage: "input" | "confirm" | "renew";
  value?: string;
  candidate?: number;
  prompt?: number;
  delivered?: boolean;
  reply?: number;
};
const retention = 2 * 3600_000;
const missing = (name: string) =>
  `${name} 已销毁或不存在，无法续期。如仍需要，请用 request 重新申请。`;

export class Secrets {
  private values = new Map<string, { value: string; expires: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Pending;
  private late = false;
  private turn: number[] = [];

  constructor(
    private notify: (text: string) => void,
    private markInput: (waiting: boolean) => void = () => {},
    interrupted = false,
  ) {
    this.late = interrupted;
  }

  private expire() {
    const now = Date.now();
    for (const [name, entry] of this.values)
      if (entry.expires + retention <= now) this.values.delete(name);
    const p = this.pending;
    if (p && (p.until <= now || (p.stage === "renew" && !this.values.has(p.name)))) {
      this.pending = undefined;
      this.late = p.stage === "input";
      this.notify(
        this.late
          ? "输入请求已过期，请勿直接发送原文。"
          : p.stage === "renew"
            ? "续期确认已超时，未续期。"
            : "刚才提供的内容未确认，已自动丢弃。",
      );
    }
  }

  private schedule() {
    clearTimeout(this.timer);
    let next = this.pending?.until ?? Infinity;
    for (const v of this.values.values()) next = Math.min(next, v.expires + retention);
    if (next < Infinity)
      this.timer = setTimeout(
        () => {
          this.expire();
          this.schedule();
        },
        Math.max(1, next - Date.now()),
      );
  }

  get waiting() {
    return !!this.pending;
  }

  // Called after owner verification and deduplication, before any body is stored.
  capture(id: number, text: string, direct = true) {
    this.expire();
    const p = this.pending;
    if (!this.late && !p) return;
    if (!direct) {
      if (!this.late && p?.stage !== "input") return;
      this.notify("请单独发送纯文字，不要引用、转发或附带文件。");
      return "";
    }
    if (/^\/(stop|cancel)$/.test(text.trim())) {
      this.cancel();
      return;
    }
    if (/^(取消|cancel)$/i.test(text.trim())) {
      this.cancel();
      this.notify("已取消本次操作。");
      return "";
    }
    if (this.late) {
      this.markInput(false);
      this.late = false;
      return "输入请求已过期，刚才的消息已拦截并丢弃。请询问用户是否重新申请。";
    }
    if (!p) return;
    if (p.stage !== "input") {
      if (p.delivered && !text.trim().startsWith("/")) p.reply = id;
      return;
    }
    if (text.includes("\0")) {
      this.notify("输入不能包含空字符，请重新发送。");
      return "";
    }
    this.markInput(false);
    p.value = text;
    p.candidate = id;
    p.stage = "confirm";
    p.until = Date.now() + 120_000;
    this.schedule();
    return `已收到 ${p.name} 的临时秘密。请询问用户是否确认启用 ${p.ttl} 秒，等待本人回复。`;
  }

  begin(ids: number[]) {
    this.turn = ids;
  }

  finish(output?: number) {
    const p = this.pending;
    if (
      p &&
      (p.stage === "renew" || (p.candidate !== undefined && this.turn.includes(p.candidate)))
    )
      p.prompt ??= output;
    this.turn = [];
  }

  delivered(id: number) {
    if (this.pending?.prompt === id) this.pending.delivered = true;
  }

  cancel() {
    if (this.late || this.pending?.stage === "input") this.markInput(false);
    this.pending = undefined;
    this.late = false;
    this.schedule();
  }

  close() {
    this.values.clear();
    this.turn = [];
    // Leave the durable guard armed for an input still in transit.
    this.pending = undefined;
    this.late = false;
    clearTimeout(this.timer);
  }

  environment(names: string[]) {
    this.expire();
    return Object.fromEntries(
      names.map((name) => {
        const v = this.values.get(name);
        const p = this.pending;
        if (!v) {
          if (p?.name === name)
            throw Error(`${name} 正在等待用户${p.stage === "input" ? "输入" : "确认"}，尚未启用。`);
          throw Error(missing(name));
        }
        if (v.expires <= Date.now())
          throw Error(
            p?.name === name
              ? `${name} 已过期，正在等待用户确认续期。`
              : `${name} 已过期，可用 renew 申请续期，无需重新输入。`,
          );
        return [name, v.value] as const;
      }),
    );
  }

  run({ action, name, ttl, reason }: Request) {
    this.expire();
    const p = this.pending;
    const now = Date.now();
    const remaining = (end: number) => Math.ceil((end - now) / 1000);
    if (action === "list")
      return [
        ...Array.from(this.values, ([name, v]) => ({
          name,
          state: v.expires > now ? "active" : "expired",
          seconds: remaining(v.expires > now ? v.expires : v.expires + retention),
        })),
        ...(p ? [{ name: p.name, state: p.stage, seconds: remaining(p.until) }] : []),
      ];
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error("需要合法的环境变量名。");
    const current = this.values.get(name);
    if (action !== "request" && !current && p?.name !== name) throw Error(missing(name));
    if (action === "discard") {
      this.values.delete(name);
      if (p?.name === name) this.cancel();
      this.schedule();
      return "已丢弃。";
    }
    if (action === "confirm") {
      if (!p || p.name !== name || p.reply === undefined || !this.turn.includes(p.reply))
        throw Error("需要确认问题送达后用户本轮的直接回复。");
      const value = p.value ?? current?.value;
      if (!value) throw Error(missing(name));
      const expires = Math.max(current?.expires ?? 0, now + p.ttl * 1000);
      this.values.set(name, { value, expires });
      this.cancel();
      return { name, state: "active", seconds: remaining(expires) };
    }
    if (!this.turn.length || !reason?.trim()) throw Error("仅在用户对话中申请，请说明用途。");
    if (p && !(action === "request" && p.name === name))
      throw Error(`请先完成 ${p.name} 的输入或确认。`);
    const renew = action === "renew";
    if (renew && !ttl) throw Error("续期需要明确秒数。");
    if (!renew) {
      this.markInput(true);
      this.values.delete(name);
    } else if (this.late) throw Error("上一次输入请求已过期，请先取消。");
    this.late = false;
    this.pending = {
      name,
      ttl: ttl ?? 900,
      stage: renew ? "renew" : "input",
      until: now + (renew ? 120_000 : 300_000),
    };
    this.schedule();
    return renew
      ? `请向用户确认 ${name} 续期 ${ttl} 秒。拒绝时不操作，原有效期不变。`
      : `请说明需要什么、用途和有效期 ${ttl ?? 900} 秒，让用户在 5 分钟内单独发送纯文字，或发送“取消”。`;
  }
}

export function secretTool(secrets: Secrets): ExtensionFactory {
  return (pi) =>
    pi.registerTool({
      name: "secret",
      label: "临时秘密",
      description:
        "让用户把敏感或无需模型查看的文字直接交给命令。request 申请（同名立即替换），renew 续期，均需 name、reason。收到输入或申请续期后先询问，用户明确同意才 confirm；输错或用完 discard。list 仅显示名称、状态和剩余秒数，expired 表示仍可续期。不得传入原文。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("request"),
          Type.Literal("renew"),
          Type.Literal("confirm"),
          Type.Literal("discard"),
          Type.Literal("list"),
        ]),
        name: Type.Optional(Type.String()),
        reason: Type.Optional(Type.String()),
        ttl: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 86400, description: "秒，默认 900，续期必填" }),
        ),
      }),
      async execute(_, args) {
        return jsonResult(secrets.run(args));
      },
    });
}
