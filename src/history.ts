import type { Database } from "bun:sqlite";
import { localTime } from "./schedules";

interface Filters {
  query?: string;
  state?: string;
  from?: string;
  through?: string;
  offset?: number;
}

function day(value: string | undefined, next = false) {
  if (value === undefined) return null;
  const date = new Date(`${value}T00:00:00`);
  if (
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(date.getTime()) ||
    date.toLocaleDateString("sv-SE") !== value
  )
    throw Error("日期需为有效的 YYYY-MM-DD。");
  if (next) date.setDate(date.getDate() + 1);
  return date.getTime();
}

// A compact task ledger, separate from Pi's private Worker transcript. SQLite
// triggers keep lifecycle changes atomic with the state they describe.
export class TaskHistory {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_events(
      id INTEGER PRIMARY KEY, task INTEGER NOT NULL, generation INTEGER NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER))
    );
    CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task,id);
    INSERT INTO task_events(task,generation,kind,body,at)
      SELECT id,generation,state,CASE WHEN input<>instructions THEN input || char(10) || detail ELSE detail END,NULL FROM tasks t
      WHERE NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task=t.id);
    CREATE TRIGGER IF NOT EXISTS task_created AFTER INSERT ON tasks BEGIN
      INSERT INTO task_events(task,generation,kind,body) VALUES(NEW.id,NEW.generation,'created',NEW.instructions);
    END;
    CREATE TRIGGER IF NOT EXISTS task_changed AFTER UPDATE OF state ON tasks WHEN OLD.state<>NEW.state BEGIN
      INSERT INTO task_events(task,generation,kind,body) VALUES(NEW.id,NEW.generation,
        CASE WHEN NEW.state='pending' THEN 'continued' ELSE NEW.state END,
        CASE WHEN NEW.state='pending' THEN NEW.input WHEN NEW.state IN ('running','cancelled') THEN '' ELSE NEW.detail END);
    END;`);
  }

  record(task: number, kind: "message" | "supplement", body: string) {
    this.db.run(
      `INSERT INTO task_events(task,generation,kind,body)
      SELECT id,generation,?,? FROM tasks WHERE id=?`,
      [kind, body, task],
    );
  }

  search(filters: Filters = {}) {
    const { query = "", state, from, through, offset = 0 } = filters;
    const start = day(from),
      end = day(through, true);
    if (start !== null && end !== null && start >= end) throw Error("起始日期晚于截止日期。");
    const rows = this.db
      .query<
        {
          id: number;
          title: string;
          state: string;
          kind: string;
          at: number | null;
          excerpt: string;
        },
        [string | null, number | null, number | null, string, number]
      >(`WITH matched AS (
        SELECT t.id, t.title, t.state,e.kind,e.at,substr(e.body,1,240) AS excerpt,e.id AS seq,
          row_number() OVER (PARTITION BY t.id ORDER BY e.id DESC) AS rn
        FROM task_events e JOIN tasks t ON e.task=t.id
        WHERE (?1 IS NULL OR t.state=?1) AND (?2 IS NULL OR e.at>=?2) AND (?3 IS NULL OR e.at<?3)
          AND (?4='' OR instr(lower(t.title),lower(?4)) OR instr(lower(t.instructions),lower(?4))
            OR instr(lower(e.body),lower(?4)))
      ) SELECT id,title,state,kind,at,excerpt FROM matched WHERE rn=1 ORDER BY seq DESC LIMIT 11 OFFSET ?5`)
      .all(state ?? null, start, end, query.trim(), offset);
    return {
      matches: rows
        .slice(0, 10)
        .map(({ at, ...row }) => ({ ...row, at: at === null ? null : localTime(at) })),
      nextOffset: rows.length > 10 ? offset + 10 : null,
    };
  }

  timeline(id: number, before?: number) {
    const rows = this.db
      .query<
        { id: number; generation: number; kind: string; body: string; at: number | null },
        [number, number | null]
      >(
        `SELECT id,generation,kind,body,at FROM task_events WHERE task=?1 AND (?2 IS NULL OR id<?2)
       ORDER BY id DESC LIMIT 13`,
      )
      .all(id, before ?? null);
    const page = rows.slice(0, 12);
    return {
      events: page.map(({ at, ...row }) => ({ ...row, at: at === null ? null : localTime(at) })),
      nextBefore: rows.length > 12 ? page.at(-1)?.id : null,
    };
  }

  openTasks() {
    return this.db
      .query<{ id: number; state: string }, []>(`SELECT id,state FROM tasks
      WHERE state IN ('waiting','interrupted','running','pending')
      ORDER BY CASE state WHEN 'waiting' THEN 0 WHEN 'interrupted' THEN 1 ELSE 2 END,id DESC LIMIT 16`)
      .all();
  }

  describe(id: number) {
    const task = this.db
      .query<{ title: string; state: string }, [number]>("SELECT title,state FROM tasks WHERE id=?")
      .get(id);
    if (!task) return `任务 #${id} 不存在。`;
    const labels: Record<string, string> = {
      created: "创建",
      continued: "续做",
      running: "开始",
      waiting: "等待回答",
      interrupted: "中断",
      cancelled: "取消",
      failed: "失败",
      completed: "完成",
      message: "进展",
      supplement: "补充要求",
      pending: "排队",
    };
    const lines = this.timeline(id).events.map(
      (e) =>
        `${e.at ?? "旧记录，时间未知"} · 第 ${e.generation} 轮 · ${labels[e.kind] ?? e.kind}${e.body ? `\n${e.body.slice(0, 220)}${e.body.length > 220 ? "…" : ""}` : ""}`,
    );
    return [`#${id} ${task.title} · ${labels[task.state] ?? task.state}`, ...lines].join("\n\n");
  }
}
