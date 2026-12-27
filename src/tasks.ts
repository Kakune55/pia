import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { compactIdle, takeCompaction } from "./compaction";
import { TaskHistory } from "./history";
import type { Inbox } from "./inbox";
import { modelFailure, selectWorker, usage } from "./models";
import { openRuntime } from "./session";
import { type Decision, workerTools } from "./task-tools";
import { Wakes } from "./wakes";

interface Request {
  title: string;
  instructions: string;
  cwd?: string;
  model?: string | null;
  thinking?: string | null;
}
interface Task extends Request {
  id: number;
  generation: number;
  cwd: string;
  state: "pending" | "running" | "interrupted" | "cancelled" | Decision["state"];
  detail: string;
  file: string | null;
  input: string;
  stats: string | null;
}
interface Run {
  done: Promise<void>;
  session?: AgentSession;
  submitted?: boolean;
  stopped: boolean;
}
type WorkerOptions = Pick<Parameters<typeof openRuntime>[0], "model" | "tools" | "extensions">;
const maxWorkers = 2;

// One manager per bound conversation. The inbox owns the exclusive SQLite connection.
export class TaskManager {
  readonly wakes: Wakes;
  readonly history: TaskHistory;
  private readonly db;
  private readonly active = new Map<number, Run>();
  private wake?: () => void;
  private closing = false;

  constructor(
    private readonly home: string,
    private readonly inbox: Inbox,
    private readonly options: WorkerOptions = {},
  ) {
    this.db = inbox.db;
    this.wakes = new Wakes(home, inbox, options);
    this.db.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY, request TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL, instructions TEXT NOT NULL, cwd TEXT NOT NULL,
      state TEXT NOT NULL, file TEXT, input TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
    )`);
    this.history = this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='generation'").get())
        this.db.exec("ALTER TABLE tasks ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
      for (const column of ["model", "thinking", "stats"])
        if (!this.db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name=?").get(column))
          this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
      const history = new TaskHistory(this.db);
      const rows = this.db
        .query<{ id: number }, []>("SELECT id FROM tasks WHERE state='running'")
        .all();
      for (const { id } of rows)
        this.settle(id, "interrupted", "进程中断，继续前请核实外部操作是否已经生效。");
      return history;
    })();
    inbox.schedules.tasks = this;
  }

  start(wake: () => void) {
    this.wake = wake;
    this.schedule();
  }

  get(id: number) {
    const task = this.db.query<Task, [number]>("SELECT * FROM tasks WHERE id=?").get(id);
    if (!task) throw Error("找不到任务");
    return task;
  }

  hasWork() {
    return (
      this.active.size > 0 ||
      this.wakes.running > 0 ||
      !!this.db
        .query("SELECT 1 FROM tasks WHERE state IN ('pending','running','waiting') LIMIT 1")
        .get()
    );
  }

  runningCount() {
    return (
      this.db
        .query<{ n: number }, []>("SELECT count(*) AS n FROM tasks WHERE state='running'")
        .get()?.n ?? 0
    );
  }

  list() {
    return this.db
      .query<
        Pick<Task, "id" | "title" | "state" | "model" | "thinking">,
        []
      >(`SELECT id,title,state,model,thinking FROM tasks
      ORDER BY state IN ('running','pending','waiting') DESC,id DESC LIMIT 30`)
      .all();
  }

  details(id: number) {
    const { title, state, detail, instructions, cwd, generation, input, model, thinking, stats } =
      this.get(id);
    const session = this.active.get(id)?.session;
    return {
      id,
      title,
      state,
      detail,
      instructions,
      cwd,
      generation,
      currentInput: input === instructions ? undefined : input,
      model,
      thinking,
      usage: session ? usage(session) : stats ? JSON.parse(stats) : undefined,
    };
  }

  summary(query?: string) {
    if (query) {
      return (
        this.history
          .search({ query })
          .matches.map((t) => `#${t.id} [${t.state}] ${t.title} · ${t.at ?? "时间未知"}`)
          .join("\n") || "没有匹配的任务。"
      );
    }
    return (
      this.list()
        .map((t) => `#${t.id} [${t.state}] ${t.title}`)
        .join("\n") || "暂无任务。"
    );
  }

  create(request: Request, key: string) {
    const task = this.enqueue(request, key);
    this.schedule();
    return task;
  }

  private enqueue({ title, instructions, cwd, model, thinking }: Request, key: string) {
    if (this.closing) throw Error("服务正在退出");
    const path = resolve(this.home, "workspace", cwd ?? ".");
    if (!statSync(path).isDirectory()) throw Error("需要一个已存在的目录");
    this.db.run(
      `INSERT OR IGNORE INTO tasks(request,title,instructions,cwd,state,input,model,thinking)
      VALUES (?,?,?,?,'pending',?,?,?)`,
      [key, title, instructions, path, instructions, model ?? null, thinking ?? null],
    );
    const task = this.db
      .query<{ id: number; state: string }, [string]>("SELECT id,state FROM tasks WHERE request=?")
      .get(key);
    if (!task) throw Error("创建任务失败。");
    return task;
  }

  // Called inside the timer or event transaction. Dispatch only after commit.
  enqueueScheduled(
    title: string,
    body: string,
    key: string,
    target: number | null,
    generation: number | null,
  ) {
    if (target === null) return this.enqueue({ title, instructions: body }, key).id;
    const task = this.get(target);
    if (
      task.generation !== generation ||
      !["completed", "waiting"].includes(task.state) ||
      !task.file
    )
      throw Error("原任务已变化，需重新核对。");
    this.queueContinuation(task, body, true);
    return target;
  }

  private queueContinuation(task: Task, message: string, keepReports = false) {
    if (task.file && !existsSync(task.file)) {
      throw Error("原会话文件缺失。请核对操作结果和任务记录，再决定是否另建任务。");
    }
    this.db.transaction(() => {
      if (!keepReports)
        this.db.run("DELETE FROM reports WHERE taskId=? AND state='pending'", [task.id]);
      this.db.run(
        "UPDATE tasks SET state='pending', input=?, detail='',generation=generation+1 WHERE id=?",
        [task.file ? message : `${task.instructions}\n\n补充：${message}`, task.id],
      );
    })();
  }

  private requeue(task: Task, message: string) {
    this.queueContinuation(task, message);
    this.schedule();
    return "已排队";
  }

  resume(id: number, message: string) {
    const task = this.get(id);
    if (!["completed", "interrupted", "failed"].includes(task.state)) throw Error("该任务不能续做");
    return this.requeue(task, message);
  }

  async send(id: number, message: string) {
    const task = this.get(id);
    if (task.state === "waiting") return this.requeue(task, message);
    const run = this.active.get(id);
    if (task.state === "pending" || (task.state === "running" && run && !run.session)) {
      this.db.transaction(() => {
        this.db.run("UPDATE tasks SET input=input || ? WHERE id=?", [`\n\n补充：${message}`, id]);
        this.history.record(id, "supplement", message);
      })();
      return "已补充";
    }
    if (task.state !== "running" || !run?.session?.isStreaming || run.stopped || run.submitted)
      throw Error("当前无法插入指令，请核对任务状态");
    const result = await run.session.steer(message);
    if (result === "queued") this.history.record(id, "supplement", message);
    return result;
  }

  cancel(id: number) {
    const cancelled = this.db.transaction(() => {
      const changed = this.db.run(
        `UPDATE tasks SET state='cancelled'
        WHERE id=? AND state IN ('pending','running','waiting','interrupted')`,
        [id],
      );
      if (!changed.changes) return false;
      this.inbox.schedules.taskState(id, "cancelled");
      this.db.run("DELETE FROM reports WHERE taskId=? AND state='pending'", [id]);
      return true;
    })();
    if (!cancelled) return `#${id} 不存在或已结束。`;
    const run = this.active.get(id);
    if (run) {
      run.stopped = true;
      void run.session?.abort().catch(() => console.error(`pia: task ${id} abort failed`));
    }
    return `已取消 #${id}。已执行的操作不会回滚。`;
  }

  wakeDelay() {
    return this.active.size + this.wakes.running < maxWorkers ? this.wakes.delay() : undefined;
  }

  schedule() {
    if (!this.wake || this.closing || this.active.size + this.wakes.running >= maxWorkers) return;
    const queued = this.db
      .query<Task, [number]>("SELECT * FROM tasks WHERE state='pending' ORDER BY id LIMIT ?")
      .all(maxWorkers);
    for (const task of queued) {
      if (this.active.size + this.wakes.running >= maxWorkers) break;
      if (this.active.has(task.id)) continue;
      this.db.run("UPDATE tasks SET state='running' WHERE id=?", [task.id]);
      this.inbox.schedules.taskState(task.id, "running");
      const run: Run = { done: Promise.resolve(), stopped: false };
      this.active.set(task.id, run);
      run.done = Promise.resolve()
        .then(() => this.execute(task, run))
        .catch(() => {
          console.error(`pia: task ${task.id} execution failed`);
          if (!this.closing) this.settle(task.id, "interrupted", "执行异常，需核对任务进度。");
        })
        .finally(() => {
          this.active.delete(task.id);
          this.schedule();
          this.wakes.onChange?.();
        });
    }
  }

  // Only the channel clock starts wakes, after all due Worker sources have fired.
  runWakes(now = Date.now()) {
    if (!this.wake || this.closing) return;
    this.wakes.fire(
      maxWorkers - this.active.size - this.wakes.running,
      () => {
        this.wake?.();
        this.schedule();
        this.wakes.onChange?.();
      },
      now,
    );
  }

  private report(id: number, state: string, detail: string) {
    const task = this.get(id);
    this.inbox.report(id, JSON.stringify({ id, title: task.title, state, detail }));
    this.wake?.();
  }

  private settle(id: number, state: Task["state"], detail: string) {
    this.db.transaction(() => {
      const updated = this.db.run(
        `UPDATE tasks SET state=?,detail=? WHERE id=? AND state='running'`,
        [state, detail, id],
      );
      if (updated.changes) {
        console.info(`pia: task ${id} ${state}`);
        this.inbox.schedules.taskState(id, state);
        this.report(id, state, detail);
      }
    })();
  }

  private async execute(task: Task, run: Run) {
    if (run.stopped) return;
    const dir = join(this.home, "sessions", "workers");
    if (task.file && !existsSync(task.file)) throw Error("Missing worker history");
    const manager = task.file
      ? SessionManager.open(task.file, dir)
      : SessionManager.create(task.cwd, dir);
    const file = manager.getSessionFile();
    if (!file) throw Error("Worker requires a persistent session");
    const tools = workerTools(
      () => run.stopped || !!run.submitted,
      (body) =>
        this.db.transaction(() => {
          this.history.record(task.id, "message", body);
          this.report(task.id, "message", body);
        })(),
      (decision) => {
        if (run.stopped || run.submitted) throw Error("任务已停止。");
        if (run.session?.pendingMessageCount) throw Error("有新的补充指令，请先处理再提交。");
        // Commit the terminal tool's result and notification before Pi can
        // acknowledge the tool call. Session teardown may be interrupted.
        this.settle(task.id, decision.state, decision.detail);
        run.submitted = true;
      },
    );
    const workerModel =
      task.model ?? (task.file ? undefined : this.inbox.modelPreference("worker")?.model);
    const runtime = await openRuntime({
      ...this.options,
      home: this.home,
      role: "worker",
      manager,
      extensions: [...(this.options.extensions ?? []), tools],
    });
    try {
      const session = runtime.session;
      await session.bindExtensions({});
      if (run.stopped) return;
      let selected: Awaited<ReturnType<typeof selectWorker>>;
      try {
        selected = await selectWorker(session, workerModel, task.thinking);
      } catch {
        if (!run.stopped)
          this.settle(
            task.id,
            "interrupted",
            task.model || task.thinking
              ? "任务的模型或思考等级不可用，请核对配置后续做，或另建任务。"
              : "指定的 Worker 模型不可用，请用 /model worker auto 或重新选择模型后再继续。",
          );
        return;
      }
      if (run.stopped) return;
      session.subscribe((event) => {
        if (event.type === "tool_execution_start")
          console.info(`pia: task ${task.id} tool ${event.toolName}`);
      });
      this.db.run("UPDATE tasks SET file=?,model=?,thinking=? WHERE id=?", [
        file,
        selected.model ?? null,
        selected.thinking,
        task.id,
      ]);
      run.session = session;
      console.info(`pia: task ${task.id} -> worker ${session.sessionId}`);
      await session.prompt(this.get(task.id).input, { expandPromptTemplates: false });
      const focus = takeCompaction(session);
      if (
        !run.stopped &&
        run.submitted &&
        focus !== undefined &&
        this.get(task.id).state !== "failed"
      )
        await compactIdle(session, focus);
      if (!run.stopped && !run.submitted) {
        const last = session.messages.at(-1);
        const detail =
          last?.role === "assistant" && last.stopReason === "error"
            ? modelFailure(last.errorMessage)
            : "Worker 未明确提交结果，请核查后决定是否继续。";
        this.settle(task.id, "interrupted", detail);
      }
    } finally {
      try {
        if (run.session)
          this.db.run("UPDATE tasks SET stats=? WHERE id=?", [
            JSON.stringify(usage(run.session)),
            task.id,
          ]);
      } finally {
        await runtime.dispose();
      }
    }
  }

  async close() {
    this.closing = true;
    const runs = [...this.active.values()];
    for (const run of runs) run.stopped = true;
    await Promise.allSettled([this.wakes.close(), ...runs.map((run) => run.session?.abort())]);
    await Promise.all(runs.map((run) => run.done));
  }
}
