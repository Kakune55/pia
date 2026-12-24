import { Database } from "bun:sqlite";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { channelNames } from "./channel";
import { backup, offline } from "./layout";
import { modern, paths } from "./paths";

const groups = [
  "用量索引（可重建）",
  "浏览器缓存",
  "30 天前收到的附件",
  "30 天前的导出文件",
  "30 天前已完成的 Worker 会话",
];
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function completed(home: string) {
  const eligible = new Set<string>(),
    keep = new Set<string>();
  for (const name of channelNames) {
    const dir = paths(home).channel(name);
    if (!stat(dir)?.isDirectory()) continue;
    for (const file of readdirSync(dir)) {
      if (!/^(qq|wechat|telegram-\d+)\.sqlite$/.test(file)) continue;
      const db = new Database(join(dir, file), { readonly: true });
      try {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='tasks'").get()) continue;
        const eventCheck = db.query("SELECT 1 FROM sqlite_schema WHERE name='event_rules'").get()
          ? "AND NOT EXISTS(SELECT 1 FROM event_rules WHERE target=tasks.id)"
          : "";
        const rows = db
          .query<{ file: string; finished: number }, []>(
            `SELECT file,state='completed' AND NOT EXISTS(SELECT 1 FROM schedules WHERE target=tasks.id) ${eventCheck}
             AND NOT EXISTS(SELECT 1 FROM reports WHERE taskId=tasks.id AND state='pending')
             AS finished FROM tasks WHERE file IS NOT NULL`,
          )
          .all();
        for (const row of rows) (row.finished ? eligible : keep).add(row.file);
      } finally {
        db.close();
      }
    }
  }
  for (const path of keep) eligible.delete(path);
  return eligible;
}

// Only enumerate regular files under known roots. Never recurse through a symlink.
export function cleanPlan(home: string) {
  const plan = groups.map((label) => ({
    label,
    bytes: 0,
    files: [] as { path: string; ino: number; dev: number; mtime: number }[],
  }));
  const cutoff = Date.now() - 30 * 86400000;
  function visit(path: string, group: number, recursive = false) {
    const info = stat(path);
    if (!info || info.isSymbolicLink()) return;
    if (info.isDirectory() && recursive) {
      for (const entry of readdirSync(path)) visit(join(path, entry), group, true);
    } else if (info.isFile() && (group < 2 || info.mtimeMs < cutoff)) {
      const item = plan[group];
      if (!item) return;
      item.bytes += info.blocks * 512;
      item.files.push({ path, ino: info.ino, dev: info.dev, mtime: info.mtimeMs });
    }
  }
  function safe(path: string) {
    let dir = home;
    for (const part of path.split("/")) {
      dir = join(dir, part);
      if (!stat(dir)?.isDirectory()) return false;
    }
    return true;
  }
  if (!modern(home)) throw Error("请先运行 pia migrate。");
  if (safe("cache"))
    for (const suffix of ["", "-wal", "-shm", "-journal"]) visit(paths(home).index + suffix, 0);
  if (safe("browser/profile/Default"))
    for (const name of ["Cache", "Code Cache", "GPUCache"])
      visit(join(home, "browser/profile/Default", name), 1, true);
  if (safe("workspace"))
    for (const [index, dir] of ["uploads", "exports"].entries())
      visit(join(home, "workspace", dir), index + 2, true);
  if (safe("sessions/workers") && safe("channels")) {
    const done = completed(home);
    const dir = join(home, "sessions/workers");
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (name.endsWith(".jsonl") && done.has(file)) visit(file, 4);
    }
  }
  return plan;
}

export async function clean(home: string, preview: boolean) {
  offline(home);
  const plan = cleanPlan(home);
  const options = plan.map(({ label, files, bytes }, value) => ({
    value,
    label,
    hint: `${files.length} 个文件 · ${(bytes / 1048576).toFixed(2)} MiB`,
  }));
  if (preview || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`仅预览，未删除文件。\n${options.map((o) => `${o.label} · ${o.hint}`).join("\n")}`);
    return;
  }
  const ui = await import("@clack/prompts");
  const choices = options.filter((o) => plan[o.value]?.files.length);
  if (!choices.length) return ui.log.info("没有可清理的文件。");
  const selected = await ui.multiselect({
    message: "选择清理范围 · 默认不选，Esc 取消",
    options: choices,
    required: false,
  });
  if (ui.isCancel(selected) || !selected.length) return;
  const files = plan.flatMap((group, i) => (selected.includes(i) ? group.files : []));
  const personal = selected.some((i) => i >= 2);
  if (personal)
    ui.log.warn(
      "将先创建本地备份，可能增加磁盘占用。删除附件后旧引用失效；删除 Worker 会话后不能续做，全局统计会减少。",
    );
  if (
    (await ui.confirm({ message: `确认删除 ${files.length} 个文件？`, initialValue: false })) !==
    true
  )
    return;
  if (personal) ui.log.info(`已备份：${backup(home)}`);
  const current = new Map(
    cleanPlan(home).flatMap((group) =>
      group.files.map((f) => [relative(home, f.path), f] as const),
    ),
  );
  let count = 0;
  for (const file of files) {
    const next = current.get(relative(home, file.path));
    if (!next || next.ino !== file.ino || next.dev !== file.dev || next.mtime !== file.mtime)
      continue;
    unlinkSync(file.path);
    count++;
  }
  ui.log.success(`已清理 ${count} 个文件，跳过 ${files.length - count} 个变动文件。`);
}
