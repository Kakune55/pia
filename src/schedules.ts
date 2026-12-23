import { statfsSync } from "node:fs";
import { loadavg, uptime } from "node:os";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { calendarNext, type Timing, timing, timingSchema } from "./calendar";
import { compactionTool } from "./compaction";
import type { Inbox } from "./inbox";
import type { TaskManager } from "./tasks";

interface Plan extends Timing {
  kind: "reminder" | "check" | "worker";
  body: string;
  target?: number;
}
interface Schedule {
  id: number;
  kind: Plan["kind"] | "scoped";
  body: string;
  due: number;
  period: number;
  cron: string | null;
  timezone: string | null;
  target: number | null;
  generation: number | null;
  approval: string | null;
  expires: number | null;
}

export function localTime(ms: number) {
  return new Date(ms).toLocaleString("sv-SE", { timeZoneName: "shortOffset" });
}

function describe(s: Schedule) {
  const repeat = s.cron
    ? `，Cron ${s.cron} (${s.timezone})`
    : s.period
      ? `，每 ${s.period / 60000} 分钟`
      : "";
  const label =
    s.kind === "worker"
      ? s.target
        ? `续做任务 #${s.target}`
        : "新建后台任务"
      : s.kind === "reminder"
        ? "提醒"
        : s.kind === "check"
          ? "旧版只读检查"
          : "检查";
  return `#${s.id} ${label}${s.approval ? "（未启用，待本人确认）" : ""} · ${localTime(s.due)}${repeat}\n${s.body}`;
}

export class Schedules {
  tasks?: TaskManager;
  onChange?: () => void;
  delay(now = Date.now()) {
    const due = this.db
      .query<{ due: number }, []>(
        "SELECT coalesce(expires,due) AS due FROM schedules ORDER BY 1 LIMIT 1",
      )
      .get()?.due;
    return due === undefined ? undefined : Math.max(1, Math.min(60000, due - now));
  }
  private readonly db;
  constructor(readonly inbox: Inbox) {
    this.db = inbox.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT UNIQUE NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, due INTEGER NOT NULL, period INTEGER NOT NULL
    )`);
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('schedules') WHERE name='cron'").get())
        this.db.exec(`ALTER TABLE schedules ADD COLUMN cron TEXT;
          ALTER TABLE schedules ADD COLUMN timezone TEXT;
          ALTER TABLE schedules ADD COLUMN target INTEGER;
          ALTER TABLE schedules ADD COLUMN generation INTEGER;
          ALTER TABLE schedules ADD COLUMN approval TEXT;
          ALTER TABLE schedules ADD COLUMN expires INTEGER;`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS schedule_runs (
        schedule INTEGER NOT NULL,due INTEGER NOT NULL,fired INTEGER NOT NULL,
        task INTEGER,state TEXT NOT NULL,PRIMARY KEY(schedule,due)
      );
      CREATE INDEX IF NOT EXISTS runs_task ON schedule_runs(task,state);`);
    })();
  }

  create(plan: Plan, key: string, now = Date.now()) {
    const old = this.db
      .query<Schedule, [string]>("SELECT * FROM schedules WHERE request=?")
      .get(key);
    if (old) return old;
    const { kind, target } = plan;
    const body = plan.body.trim();
    if (!body || body.length > 1000 || body.includes("\0"))
      throw Error("内容应为 1–1000 个字符，不含空字符。");
    const { due, period, cron, timezone } = timing(plan, now);
    if (kind === "worker" && !this.tasks) throw Error("后台任务服务不可用。");
    if (target !== undefined && (kind !== "worker" || period || cron))
      throw Error("仅一次性 Worker 可指定续做任务。");
    const task = target === undefined ? undefined : this.tasks?.get(target);
    if (task && (!["completed", "waiting"].includes(task.state) || !task.file))
      throw Error("只能定时续做已完成或等待回答的任务。中断或失败需先核查。");
    // Preserve the original restrictions of pre-upgrade checks and pending approvals.
    const saved = this.db
      .query<
        Schedule,
        [
          string,
          string,
          string,
          number,
          number,
          string | null,
          string | null,
          number | null,
          number | null,
        ]
      >(
        `INSERT INTO schedules(request,kind,body,due,period,cron,timezone,target,generation)
       VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`,
      )
      .get(
        key,
        kind === "check" ? "scoped" : kind,
        body,
        due,
        period,
        cron,
        timezone,
        target ?? null,
        task?.generation ?? null,
      );
    if (!saved) throw Error("定时安排保存失败。");
    this.onChange?.();
    return saved;
  }

  rescheduleReminder(id: number, plan: Timing, now = Date.now()) {
    const { due, period, cron, timezone } = timing(plan, now);
    const saved = this.db
      .query<Schedule, [number, number, string | null, string | null, number]>(
        `UPDATE schedules SET due=?,period=?,cron=?,timezone=?
       WHERE id=? AND kind='reminder' RETURNING *`,
      )
      .get(due, period, cron, timezone, id);
    if (!saved) throw Error("没有该编号的待触发提醒。请核对安排和投递记录。");
    this.onChange?.();
    return saved;
  }

  list() {
    return (
      this.db
        .query<Schedule, []>("SELECT * FROM schedules ORDER BY due,id")
        .all()
        .map(describe)
        .join("\n\n") || "暂无定时安排。"
    );
  }

  approve(id: number, code: string, now: number) {
    const { changes } = this.db.run(
      `UPDATE schedules SET approval=NULL,expires=NULL
      WHERE id=? AND kind='worker' AND approval=? AND expires>?`,
      [id, code, now],
    );
    if (!changes) return "确认无效、已过期或已处理。请用 /schedules 核对。";
    this.onChange?.();
    return `已启用定时安排 #${id}。用 /unschedule ${id} 取消后续触发。`;
  }

  taskState(task: number, state: string) {
    this.db.run(
      "UPDATE schedule_runs SET state=? WHERE task=? AND state IN ('pending','running')",
      [state, task],
    );
  }

  runs(id?: number) {
    const rows = this.db
      .query<
        { schedule: number; due: number; fired: number; task: number | null; state: string },
        [number | null, number | null]
      >(
        "SELECT * FROM schedule_runs WHERE ? IS NULL OR schedule=? ORDER BY fired DESC,due DESC,schedule DESC LIMIT 20",
      )
      .all(id ?? null, id ?? null);
    const labels: Record<string, string> = {
      pending: "排队中",
      running: "执行中",
      completed: "完成",
      waiting: "等待回答",
      cancelled: "已取消",
      interrupted: "中断",
      failed: "失败",
      skipped: "跳过：上一轮尚未结束或中断待核实",
      blocked: "未启动：需核对原任务或工作目录",
      expired: "确认过期",
    };
    return (
      rows
        .map(
          (r) =>
            `安排 #${r.schedule} · ${localTime(r.due)}${r.fired - r.due >= 60000 ? `（补触发 ${localTime(r.fired)}）` : ""} · ${labels[r.state] ?? r.state}${r.task ? ` · 任务 #${r.task}` : ""}`,
        )
        .join("\n") || "暂无定时 Worker 执行记录。"
    );
  }

  private record(s: Schedule, now: number, state: string, task: number | null = null) {
    console.info(`pia: schedule ${s.id} ${state}${task ? ` -> task ${task}` : ""}`);
    this.db.run("INSERT INTO schedule_runs(schedule,due,fired,state,task) VALUES (?,?,?,?,?)", [
      s.id,
      s.due,
      now,
      state,
      task,
    ]);
  }

  private launch(s: Schedule, now: number) {
    const tasks = this.tasks;
    if (!tasks) throw Error("Worker service unavailable");
    const previous = this.db
      .query<
        { task: number; state: string },
        [number]
      >(`SELECT t.id AS task,t.state FROM schedule_runs r JOIN tasks t ON t.id=r.task
      WHERE r.schedule=? AND r.task IS NOT NULL ORDER BY r.due DESC LIMIT 1`)
      .get(s.id);
    if (previous && ["pending", "running", "waiting", "interrupted"].includes(previous.state)) {
      this.record(s, now, "skipped");
      return;
    }
    let id: number;
    try {
      id = tasks.enqueueScheduled(
        `定时 #${s.id} · ${s.body.slice(0, 70)}`,
        s.body,
        `schedule:${s.id}:${s.due}`,
        s.target,
        s.generation,
      );
    } catch {
      this.record(s, now, "blocked");
      this.inbox.notify(
        `定时安排 #${s.id} 未能启动。请核对原任务是否已变化、会话文件和工作目录是否可用。`,
      );
      return;
    }
    this.record(s, now, "pending", id);
  }

  history() {
    const rows = this.db
      .query<
        { message: number; schedule: number; due: number; retries: number; state: string },
        []
      >(`SELECT message,schedule,due,retries,coalesce(state,'sent') AS state
      FROM reminder_delivery LEFT JOIN outbox ON message=id ORDER BY message DESC LIMIT 10`)
      .all();
    const states: Record<string, string> = {
      sent: `${this.inbox.channel} 已确认接收（不代表已读）`,
      pending: "等待发送",
      sending: "发送中",
      failed: "发送失败",
      unknown: "未确认送达",
    };
    const issues = this.db
      .query<{ id: number; state: string }, []>(
        "SELECT id,state FROM outbox WHERE state IN ('unknown','failed') ORDER BY id DESC LIMIT 10",
      )
      .all();
    return (
      [
        rows
          .map(
            (r) =>
              `提醒 #${r.schedule} · ${localTime(r.due)} · 消息 #${r.message} ${states[r.state]}，安排重试 ${r.retries} 次`,
          )
          .join("\n"),
        issues.length
          ? `投递异常（含普通回复）：${issues.map((r) => `#${r.id} ${states[r.state]}`).join("，")}。用 /outbox 核对原文摘要。`
          : "",
      ]
        .filter(Boolean)
        .join("\n") || "暂无提醒投递记录。"
    );
  }

  cancel(id: number) {
    if (!Number.isSafeInteger(id) || id <= 0 || id === Number.MAX_SAFE_INTEGER)
      return "无效的定时安排编号。";
    return this.db.transaction(() => {
      const removed = this.db.run("DELETE FROM schedules WHERE id=?", [id]);
      this.onChange?.();
      const pending = this.db.run("DELETE FROM reports WHERE taskId=? AND state='pending'", [-id]);
      return removed.changes || pending.changes
        ? `已取消定时安排 #${id} 的后续触发。`
        : `#${id} 不存在或已经触发。`;
    })();
  }

  // Commit delivery and advancement together. Negative report IDs reserve a
  // separate namespace for scheduled checks; Worker IDs are always positive.
  fire(now = Date.now()) {
    const due = this.db
      .query<Schedule, [number]>(
        "SELECT * FROM schedules WHERE coalesce(expires,due)<=? ORDER BY due,id",
      )
      .all(now);
    if (!due.length) return false;
    this.db.transaction(() => {
      for (const s of due) {
        if (s.approval) {
          this.db.run("DELETE FROM schedules WHERE id=?", [s.id]);
          this.record(s, now, "expired");
          this.inbox.notify(`定时安排 #${s.id} 未在期限内确认，已失效，没有执行。`);
          continue;
        }
        if (s.kind === "worker") this.launch(s, now);
        else if (s.kind === "reminder")
          this.inbox.notify(`⏰ 提醒 #${s.id} · ${localTime(s.due)}\n${s.body}`, s);
        else if (
          !this.db
            .query("SELECT 1 FROM reports WHERE taskId=? AND state IN ('running','pending')")
            .get(-s.id)
        )
          this.inbox.report(
            -s.id,
            JSON.stringify({
              id: s.id,
              scheduled: localTime(s.due),
              check: s.body,
              scoped: s.kind === "scoped",
            }),
          );
        if (s.cron && s.timezone) {
          try {
            const next = calendarNext(s.cron, s.timezone, now);
            this.db.run("UPDATE schedules SET due=? WHERE id=?", [next, s.id]);
          } catch {
            this.db.run("DELETE FROM schedules WHERE id=?", [s.id]);
            this.inbox.notify(`安排 #${s.id} 无法计算下一次时间，已停止重复。`);
          }
        } else if (s.period) {
          const next = s.due + (Math.floor((now - s.due) / s.period) + 1) * s.period;
          this.db.run("UPDATE schedules SET due=? WHERE id=?", [next, s.id]);
        } else this.db.run("DELETE FROM schedules WHERE id=?", [s.id]);
      }
    })();
    if (due.some((s) => s.kind === "worker")) this.tasks?.schedule();
    return true;
  }
}

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
export function scheduleTools(plans: Schedules): ExtensionFactory {
  return (pi) => {
    compactionTool(pi);
    let legacyCheck = false;
    let updateNotice = false;
    let background = false;
    const allowed = new Set([
      "read",
      "task_get",
      "task_list",
      "task_search",
      "task_history",
      "schedule_list",
      "schedule_runs",
      "system_status",
    ]);
    pi.on("before_agent_start", async (event) => {
      background = event.messageType === "custom";
      updateNotice = event.messageType === "custom" && event.message.customType === "pia:update";
      legacyCheck = event.messageType === "custom" && event.message.customType === "pia:scheduled";
      if (legacyCheck)
        event.systemPromptOptions.appendSystemPrompt +=
          "\n本轮为定时检查，仅允许 read、task_get、task_list、task_search、task_history、schedule_list、schedule_runs、system_status。禁止访问凭据或与检查无关的私人资料。";
    });
    pi.on("tool_call", (event) => {
      if (updateNotice) return { block: true, reason: "版本提醒只需回复文字。" };
      if (legacyCheck && !allowed.has(event.toolName))
        return { block: true, reason: "定时检查只允许使用只读工具。" };
      if (
        background &&
        ["schedule_create", "reminder_reschedule", "schedule_cancel"].includes(event.toolName)
      )
        return { block: true, reason: "只能在用户对话轮次创建、修改或取消安排。" };
    });
    pi.registerTool({
      name: "system_status",
      label: "查看系统状态",
      description:
        "查询当前渠道、模型、思考等级、上下文占用、会话累计 Token、磁盘和负载。可选 models 传关键词或空串列出至多 20 个可用模型。",
      parameters: Type.Object({ models: Type.Optional(Type.String({ maxLength: 200 })) }),
      async execute(_, args) {
        const disk = statfsSync("/");
        const used = disk.blocks - disk.bfree;
        return result(
          JSON.stringify({
            session: legacyCheck ? undefined : plans.inbox.models?.status(args.models),
            root: {
              availableBytes: disk.bavail * disk.bsize,
              totalBytes: disk.blocks * disk.bsize,
              usedPercent: (100 * used) / (used + disk.bavail),
            },
            loadAverage: loadavg(),
            uptimeSeconds: uptime(),
          }),
        );
      },
    });
    pi.registerTool({
      name: "set_thinking",
      label: "调整思考等级",
      description:
        "调整本渠道主助理会话的思考等级，从下一次模型请求起持续生效，保留模型。可选等级见 system_status。",
      parameters: Type.Object({ level: Type.String({ minLength: 1 }) }),
      async execute(_, { level }) {
        const control = plans.inbox.models;
        if (!control || background) throw Error("仅当前私聊可用");
        return result(`思考等级：${control.thinking(level)}`);
      },
    });
    pi.registerTool({
      name: "set_model",
      label: "回复后切换主模型",
      description:
        "仅用户明确要求时使用。成功回复后切换当前私聊主模型，保留历史，结果另行通知。换供应商会将后续上下文发给新供应商，先确认授权。",
      parameters: Type.Object({ model: Type.String({ minLength: 3, maxLength: 512 }) }),
      async execute(_, { model }) {
        const control = plans.inbox.models;
        if (!control || background) throw Error("仅当前私聊可用");
        control.requestSwitch(model);
        return result(`已安排回复后切换到 ${model}，尚未切换。`);
      },
    });
    pi.registerTool({
      name: "self_restart",
      label: "请求用户确认重启",
      description:
        "仅用户要求重启 pia 时调用。本轮成功回复后由宿主向本人单独询问，确认后检查所有渠道，忙时取消。不能代用户确认。更新完成后宿主会自动询问，无须重复请求。",
      parameters: Type.Object({}),
      async execute() {
        const control = plans.inbox.models;
        if (!control || background) throw Error("仅当前私聊可用");
        if (!plans.inbox.restart)
          throw Error("当前服务不支持自助重启，请管理员检查 systemd 服务。");
        control.restartRequested = true;
        return result("已安排询问，尚未确认或重启。");
      },
    });
    pi.registerTool({
      name: "self_update",
      label: "回复后安装 pia 更新",
      description:
        "仅用户明确要求安装 pia 最新正式版时使用。只查版本用 pia update --check。成功回复入队后后台安装，全渠道共用，不重启服务。结果另行汇报。",
      parameters: Type.Object({}),
      async execute() {
        const control = plans.inbox.models;
        if (!control || background) throw Error("仅当前私聊可用");
        if (!["user", "system"].includes(process.env.PIA_SERVICE_SCOPE ?? ""))
          throw Error("请由原安装账户执行 pia update，不要尝试提权。");
        control.updateRequested = true;
        return result("已安排回复后检查并安装最新正式版，尚未执行。不会重启服务。");
      },
    });
    pi.registerTool({
      name: "self_reload",
      label: "回复后重载",
      description: "本轮成功回复后重载当前渠道的 Pi 配置、已发现的资源和 MCP。结果另行通知。",
      parameters: Type.Object({}),
      async execute() {
        const control = plans.inbox.models;
        if (!control || background) throw Error("仅当前私聊可用");
        control.reloadRequested = true;
        return result("已安排，尚未重载。");
      },
    });
    pi.registerTool({
      name: "schedule_create",
      label: "创建定时安排",
      description:
        "用户明确要求时创建，立即启用。reminder 到点发正文；check 按用户指定范围检查并按条件汇报；worker 定时执行后台任务。at、afterSeconds、cron 三选一；固定间隔用 everyMinutes。",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("reminder"), Type.Literal("check"), Type.Literal("worker")]),
        body: Type.String({ minLength: 1, maxLength: 1000 }),
        target: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "仅一次性 worker，指定要续做的已完成或等待中任务编号。省略则新建。",
          }),
        ),
        ...timingSchema,
      }),
      async execute(id, args, _signal, _update, ctx) {
        const manager = ctx.sessionManager;
        const saved = plans.create(args, `${manager.getSessionId()}:${manager.getLeafId()}:${id}`);
        return { ...result(describe(saved)), details: { id: saved.id } };
      },
    });
    pi.registerTool({
      name: "reminder_reschedule",
      label: "修改提醒时间",
      description:
        "按原安排编号修改 reminder 的完整时间规则，保留编号与正文。先 schedule_list 核对。重复提醒须传完整重复规则。无需取消或新建。",
      parameters: Type.Object({
        id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        ...timingSchema,
      }),
      async execute(_, args) {
        return result(describe(plans.rescheduleReminder(args.id, args)));
      },
    });
    pi.registerTool({
      name: "schedule_runs",
      label: "查看定时任务执行历史",
      description: "查询最近 20 次定时 Worker 触发及关联任务编号，可按安排编号筛选。",
      parameters: Type.Object({ id: Type.Optional(Type.Integer({ minimum: 1 })) }),
      async execute(_, args) {
        return result(plans.runs(args.id));
      },
    });
    pi.registerTool({
      name: "schedule_list",
      label: "查看定时安排",
      description:
        "列出未来安排、最近提醒投递状态和异常消息编号。询问漏提醒、没收到回复时用它核实。",
      parameters: Type.Object({}),
      async execute() {
        return result(`${plans.list()}\n\n${plans.history()}`);
      },
    });
    pi.registerTool({
      name: "schedule_cancel",
      label: "取消定时安排",
      description: "按定时安排编号取消后续触发，不撤回已发送的提醒或中止执行中的检查。",
      parameters: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
      async execute(_, args) {
        return result(plans.cancel(args.id));
      },
    });
  };
}
