import { Database } from "bun:sqlite";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isChannelName } from "./channel";
import { modern, paths, privateDir } from "./paths";

export type Filter = { period?: string; role?: string; model?: string };
const day = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export function range(period = "all", now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  switch (period) {
    case "all":
      return { from: 0, to: Number.MAX_SAFE_INTEGER };
    case "today":
      break;
    case "yesterday":
      end.setTime(+start);
      start.setDate(start.getDate() - 1);
      break;
    case "week":
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      break;
    case "month":
      start.setDate(1);
      break;
    case "7d":
    case "30d":
      start.setDate(start.getDate() - parseInt(period, 10) + 1);
      break;
    default: {
      if (!/^\d{4}-\d\d(-\d\d)?$/.test(period)) throw Error("period");
      const date = period.length === 7 ? `${period}-01` : period;
      start.setTime(+new Date(`${date}T00:00:00`));
      if (day(start) !== date) throw Error("period");
      end.setTime(+start);
      if (period.length === 7) end.setMonth(end.getMonth() + 1);
      else end.setDate(end.getDate() + 1);
    }
  }
  return { from: +start, to: +end };
}

// Match Pi getSessionStats: reasoning is already part of output. Summaries
// and tool usage need not belong to the surrounding conversation's model.
function extract(entry: SessionEntry) {
  let usage: Usage | undefined;
  let model = "未标注模型";
  let kind: string = entry.type;
  if (entry.type === "message") {
    const m = entry.message;
    if (m.role !== "assistant" && m.role !== "toolResult") return;
    usage = m.usage;
    kind = m.role;
    if (m.role === "assistant") model = `${m.provider}/${m.responseModel ?? m.model}`;
  } else if (entry.type === "usage") {
    usage = entry.usage;
    model = `${entry.provider}/${entry.model}`;
  } else if (entry.type === "compaction" || entry.type === "branch_summary") usage = entry.usage;
  if (!usage) return;
  const time = Date.parse(entry.timestamp);
  const values = [
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
    usage.reasoning ?? 0,
  ];
  const cost = usage.cost?.total ?? 0;
  if (
    !Number.isFinite(time) ||
    !values.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Number.isFinite(cost) ||
    cost < 0
  )
    throw Error("invalid usage");
  return { time, model: model.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 256), kind, values, cost };
}

// Only scan complete lines up to the file size observed at open. Pi appends
// JSONL while the service is running; defer an unfinished tail until next time.
function indexFile(db: Database, path: string, file: string, source: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size, ino, mtimeMs } = fstatSync(fd);
    const prev = db
      .query<
        { ino: number; size: number; mtime: number; offset: number; skipped: number },
        [string]
      >("SELECT * FROM files WHERE file=?")
      .get(file);
    if (prev && prev.ino === ino && prev.size === size && prev.mtime === mtimeMs) return;
    const append = prev && prev.ino === ino && size > prev.size;
    if (!append) db.run("DELETE FROM entries WHERE file=?", [file]);
    let offset = append ? prev.offset : 0,
      skipped = append ? prev.skipped : 0;
    const insert = db.query("INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
    const buf = Buffer.allocUnsafe(65536);
    const parts: Buffer[] = [];
    for (let pos = offset; pos < size; ) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) throw Error("session changed");
      pos += n;
      const data = buf.subarray(0, n);
      let i = 0;
      for (let j = data.indexOf(10); j >= 0; j = data.indexOf(10, i)) {
        const line = parts.length
          ? Buffer.concat([...parts, data.subarray(i, j)]).toString("utf8")
          : data.toString("utf8", i, j);
        parts.length = 0;
        i = j + 1;
        const begin = offset;
        offset = pos - data.length + i;
        if (!line.trim()) continue;
        let entry: SessionEntry, row: ReturnType<typeof extract>;
        try {
          entry = JSON.parse(line);
          row = extract(entry);
        } catch {
          skipped++;
          continue;
        }
        if (!row) continue;
        insert.run(
          file,
          entry.id || `${file}:${begin}`,
          source,
          row.time,
          row.model,
          row.kind,
          ...row.values,
          row.cost,
        );
      }
      if (i < data.length) parts.push(Buffer.from(data.subarray(i)));
    }
    db.run("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)", [
      file,
      ino,
      size,
      mtimeMs,
      offset,
      skipped,
    ]);
  } finally {
    closeSync(fd);
  }
}

// In-memory sessions retain only numeric usage and attribution.
export function saveSessionUsage(home: string, entries: SessionEntry[], source: "cli" | "wake") {
  const records = [];
  for (const entry of entries) {
    const row = extract(entry);
    if (!row) continue;
    const [input, output, cacheRead, cacheWrite, reasoning] = row.values;
    const usage = { input, output, cacheRead, cacheWrite, reasoning, cost: { total: row.cost } };
    const base = { timestamp: entry.timestamp, id: entry.id, type: entry.type };
    if (entry.type === "message") {
      const m = entry.message;
      records.push({
        ...base,
        message: {
          role: m.role,
          ...(m.role === "assistant"
            ? { provider: m.provider, model: m.responseModel ?? m.model }
            : {}),
          usage,
        },
      });
    } else
      records.push({
        ...base,
        usage,
        ...(entry.type === "usage" ? { provider: entry.provider, model: entry.model } : {}),
      });
  }
  if (!records.length) return;
  const fd = openSync(
    source === "wake" ? paths(home).wakeUsage : paths(home).print,
    constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    appendFileSync(fd, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  } finally {
    closeSync(fd);
  }
}

function refresh(db: Database, home: string) {
  const root = join(home, "sessions");
  const remaining = new Set(
    db
      .query<{ file: string }, []>("SELECT file FROM files")
      .all()
      .map((r) => r.file),
  );
  const pathsForHome = paths(home);
  for (const [source, file] of [
    ["cli", pathsForHome.print],
    ["wake", pathsForHome.wakeUsage],
  ] as const) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    indexFile(db, file, `usage-${source}.jsonl`, source);
    remaining.delete(`usage-${source}.jsonl`);
  }
  if (existsSync(root) && lstatSync(root).isDirectory()) {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const source = /^telegram-\d+-\d+$/.test(dir.name) ? "telegram" : dir.name;
      if (!isChannelName(source) && source !== "workers" && source !== "local") continue;
      for (const item of readdirSync(join(root, dir.name), { withFileTypes: true })) {
        if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
        const file = join(dir.name, item.name);
        indexFile(db, join(root, file), file, source);
        remaining.delete(file);
      }
    }
  }
  for (const file of remaining) {
    db.run("DELETE FROM files WHERE file=?", [file]);
    db.run("DELETE FROM entries WHERE file=?", [file]);
  }
}

function counters() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    records: 0,
    costUSD: 0,
    cacheReadPercent: null as number | null,
  };
}
type Counts = ReturnType<typeof counters>;
type Group = Map<string, Counts>;
function group(map: Group, name: string) {
  let c = map.get(name);
  if (!c) {
    c = counters();
    map.set(name, c);
  }
  return c;
}
function sorted(map: Group) {
  return [...map].map(([name, c]) => ({ name, ...c })).sort((a, b) => b.total - a.total);
}
type Row = {
  source: string;
  time: number;
  model: string;
  kind: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number;
};

export function buildReport(home: string, filter: Filter = {}, now = new Date()) {
  const { period = "all", role, model } = filter;
  const { from, to } = range(period, now);
  if (modern(home)) privateDir(join(home, "cache"));
  const db = new Database(paths(home).index, { create: true, strict: true });
  try {
    db.exec(`PRAGMA busy_timeout=10000;
      CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY,ino INTEGER,size INTEGER,mtime REAL,offset INTEGER,skipped INTEGER);
      CREATE TABLE IF NOT EXISTS entries(file TEXT,id TEXT,source TEXT,time INTEGER,model TEXT,kind TEXT,input INTEGER,output INTEGER,cacheRead INTEGER,cacheWrite INTEGER,reasoning INTEGER,cost REAL);
      CREATE INDEX IF NOT EXISTS by_file ON entries(file);`);
    db.transaction(() => refresh(db, home)).immediate();
    const summary = counters();
    const roles: Group = new Map(),
      models: Group = new Map(),
      sources: Group = new Map(),
      kinds: Group = new Map(),
      dates: Group = new Map();
    const byRole = {
      assistant: new Map<string, Counts>(),
      worker: new Map<string, Counts>(),
      wake: new Map<string, Counts>(),
    };
    // Pi forks can copy earlier entries verbatim. Count a shared ancestor only once.
    const rows = db.query<Row, [number, number]>(`SELECT * FROM entries WHERE time>=? AND time<?
      GROUP BY time,id,source,model,kind`);
    for (const r of rows.iterate(from, to)) {
      const who = r.source === "workers" ? "worker" : r.source === "wake" ? "wake" : "assistant";
      if ((role && role !== who) || (model && r.model !== model)) continue;
      for (const c of [
        summary,
        group(roles, who),
        group(models, r.model),
        group(byRole[who], r.model),
        group(sources, r.source),
        group(kinds, r.kind),
        group(dates, day(new Date(r.time))),
      ]) {
        c.records++;
        c.input += r.input;
        c.output += r.output;
        c.cacheRead += r.cacheRead;
        c.cacheWrite += r.cacheWrite;
        c.reasoning += r.reasoning;
        c.total = c.input + c.output + c.cacheRead + c.cacheWrite;
        c.costUSD += r.cost;
        const prompt = c.total - c.output;
        c.cacheReadPercent = prompt ? Math.round((1000 * c.cacheRead) / prompt) / 10 : null;
      }
    }
    const skipped =
      db.query<{ n: number }, []>("SELECT coalesce(sum(skipped),0) AS n FROM files").get()?.n ?? 0;
    return {
      period,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      role,
      model,
      skipped,
      summary,
      roles: sorted(roles),
      models: sorted(models),
      modelsByRole: {
        assistant: sorted(byRole.assistant),
        worker: sorted(byRole.worker),
        wake: sorted(byRole.wake),
      },
      sources: sorted(sources),
      kinds: sorted(kinds),
      daily: sorted(dates).sort((a, b) => a.name.localeCompare(b.name)),
    };
  } finally {
    db.close();
  }
}
export type UsageReport = ReturnType<typeof buildReport>;
if (parentPort && workerData?.piaUsage)
  parentPort.postMessage(buildReport(workerData.home, workerData.filter));
