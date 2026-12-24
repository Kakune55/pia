import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { channelNames } from "./channel";
import { migrateBrowser } from "./mcp";
import { marker, modern, paths, pending, privateDir } from "./paths";
import { planSettingsMigration } from "./settings";

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const dbName = /^(qq|wechat|telegram-\d+)\.sqlite$/;
const busy = "请先停止 pia 服务、退出本地会话并结束其他维护操作，再重试。";

// Upgrade the CLI's own shared lock only for the offline operation.
export async function exclusively<T>(lock: Database, work: () => T | Promise<T>) {
  lock.exec("ROLLBACK");
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch {
      throw Error(busy);
    }
    return await work();
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
  }
}

// A read transaction lasts for the life of each writer. SQLite releases it even on SIGKILL.
export function layoutLock(home: string, exclusive: boolean) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  privateDir(join(home, "run"));
  const file = join(home, "run", "layout.sqlite");
  if (stat(file) && !stat(file)?.isFile()) throw Error("目录锁文件无效。");
  const db = new Database(file, { create: true });
  try {
    db.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
    return db;
  } catch {
    db.close();
    throw Error(busy);
  }
}

export function offline(home: string) {
  const old = paths(home, false),
    next = paths(home, true);
  for (const root of [old.browser, next.browser]) {
    if (stat(join(root, "profile", "SingletonLock")))
      throw Error("请先关闭 agent-browser，并检查 Chrome 的 SingletonLock。");
  }
  for (const name of channelNames) {
    const socket = old.socket(name);
    if (!stat(socket)?.isSocket()) continue;
    // A stale socket can survive an unclean stop. Probe without submitting a command.
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      const client=require("node:net").createConnection(process.env.PIA_SOCKET);
      client.on("connect",()=>process.exit(1));
      client.on("error",e=>process.exit(["ECONNREFUSED","ENOENT"].includes(e.code)?0:1));
    `,
      ],
      { env: { PIA_SOCKET: socket }, timeout: 3000, stdout: "ignore", stderr: "ignore" },
    );
    if (!probe.success) throw Error(busy);
  }
  // 0.1 did not take the directory lock, but held its channel databases exclusively.
  for (const root of [home, ...channelNames.map(next.channel)]) {
    if (!stat(root)?.isDirectory()) continue;
    for (const file of readdirSync(root)) {
      if (!dbName.test(file)) continue;
      const path = join(root, file);
      if (!stat(path)?.isFile()) throw Error("渠道数据库必须是普通文件。");
      const db = new Database(path, { readwrite: true });
      try {
        db.exec("BEGIN EXCLUSIVE; ROLLBACK");
      } catch {
        throw Error(`渠道数据库被占用或损坏。${busy}`);
      } finally {
        db.close();
      }
    }
  }
}

// Call only under the exclusive lock. Keep pre-migration archives usable by 0.1.
export function backup(home: string, upgrade = false) {
  offline(home);
  if (!upgrade && existsSync(pending(home))) throw Error("迁移尚未结束，请先运行 pia migrate。");
  const dir = paths(home).backups;
  privateDir(dir);
  const file = join(
    dir,
    `${upgrade ? "before-v0.2" : "pia"}-${new Date().toISOString().replaceAll(":", "-")}-${crypto.randomUUID().slice(0, 8)}.tar.gz`,
  );
  const temp = `${file}.part`;
  const tar = "/usr/bin/tar";
  const excludes = [
    "run",
    "qq/run",
    "wechat/run",
    "backups",
    ...["", "-wal", "-shm", "-journal"].flatMap((suffix) => [
      `cache/usage-index.sqlite${suffix}`,
      `usage-index.sqlite${suffix}`,
    ]),
    "browser/profile/Default/Cache",
    "browser/profile/Default/Code Cache",
    "browser/profile/Default/GPUCache",
  ];
  if (!upgrade)
    excludes.push(
      "tools/agent-browser/node_modules",
      "tools/brave/node_modules",
      "tools/agent-browser/.agent-browser/browsers",
      "tools/agent-browser/.bun",
    );
  const fd = openSync(temp, "wx", 0o600);
  try {
    const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
    const result = Bun.spawnSync(
      [tar, "-czf", "-", ...excludes.map((p) => `--exclude=./${p}`), "-C", home, "."],
      { env, stdout: fd, stderr: "ignore" },
    );
    if (
      !result.success ||
      !Bun.spawnSync([tar, "-tzf", temp], { env, stdout: "ignore", stderr: "ignore" }).success
    )
      throw Error("备份或归档校验失败，请检查 tar、磁盘空间以及是否有文件正在写入。");
    renameSync(temp, file);
    return file;
  } finally {
    closeSync(fd);
    rmSync(temp, { force: true });
  }
}

function plan(home: string) {
  const old = paths(home, false),
    next = paths(home, true);
  const moves: [string, string][] = [];
  function add(from: string, to: string, dir = false) {
    const info = stat(from);
    if (!info) return;
    if ((dir ? !info.isDirectory() : !info.isFile()) || info.uid !== process.getuid?.() || stat(to))
      throw Error(`迁移冲突或文件类型异常：${from} → ${to}。未覆盖，请核对。`);
    moves.push([from, to]);
  }
  for (const name of channelNames) add(old.account(name), next.account(name));
  const out = join(home, "outbox");
  if (stat(out) && !stat(out)?.isDirectory()) throw Error("旧发件箱不是目录。");
  const files = new Set([
    ...readdirSync(home).map((name) => name.replace(/\.sqlite-(journal|wal|shm)$/, ".sqlite")),
    ...(existsSync(out) ? readdirSync(out) : []),
  ]);
  for (const file of files) {
    if (!dbName.test(file)) continue;
    const name = file.startsWith("telegram-") ? "telegram" : file === "qq.sqlite" ? "qq" : "wechat";
    const root = next.channel(name);
    for (const suffix of ["-journal", "-wal", "-shm", ""])
      add(join(home, file + suffix), join(root, file + suffix));
    add(join(out, file), join(root, "outbox", file), true);
  }
  add(old.print, next.print);
  add(old.check, next.check);
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    add(old.index + suffix, next.index + suffix);
  if (stat(old.tool)) {
    if (!stat(old.tool)?.isDirectory()) throw Error("旧浏览器目录无效。");
    add(join(old.browser, "profile"), join(next.browser, "profile"), true);
    add(join(old.browser, "config.json"), join(next.browser, "config.json"));
    add(old.tool, next.tool, true);
  }
  return moves;
}

const settingsMarker = (home: string) => join(home, "state/settings-v1");
export function migrate(home: string) {
  const next = paths(home, true);
  for (const dir of ["state", "channels", "tools", "browser", "cache"]) privateDir(join(home, dir));
  for (const name of channelNames) {
    privateDir(next.channel(name));
    privateDir(join(next.channel(name), "outbox"));
  }
  if (modern(home)) {
    if (!stat(marker(home))?.isFile() || stat(pending(home)))
      throw Error("目录版本标记异常，请核对 state/。");
    if (plan(home).length) throw Error("发现旧版数据，请先核对新旧目录，未合并或覆盖。");
    if (!stat(settingsMarker(home))) {
      const apply = planSettingsMigration(home);
      if (apply) {
        console.error(`pia: 已备份旧目录：${backup(home, true)}`);
        apply();
      }
      writeFileSync(settingsMarker(home), "", { flag: "wx", mode: 0o600 });
    }
    return;
  }
  offline(home);
  const apply = planSettingsMigration(home);
  const moves = plan(home);
  const journal = pending(home);
  if (!stat(journal)) {
    const archive =
      apply || moves.length || existsSync(join(home, "mcp.json")) ? backup(home, true) : "";
    writeFileSync(journal, archive, { flag: "wx", mode: 0o600 });
    if (archive) console.error(`pia: 已备份旧目录：${archive}`);
  } else if (!stat(journal)?.isFile()) throw Error("迁移标记无效。");
  for (const [from, to] of moves) {
    if (stat(to)) throw Error(`迁移目标已存在：${to}`);
    renameSync(from, to);
  }
  migrateBrowser(home);
  apply?.();
  renameSync(journal, marker(home));
  writeFileSync(settingsMarker(home), "", { flag: "wx", mode: 0o600 });
  for (const dir of ["outbox", "qq/run", "wechat/run", "qq", "wechat"]) {
    if (dir.includes("/") && !stat(join(home, dir.split("/")[0] ?? ""))?.isDirectory()) continue;
    try {
      rmdirSync(join(home, dir));
    } catch {
      /* Keep non-empty and unrelated directories. */
    }
  }
}

export function enterLayout(home: string, maintenance = false) {
  const exclusive = maintenance || !modern(home) || !stat(settingsMarker(home));
  const lock = layoutLock(home, exclusive);
  try {
    if (!maintenance) {
      migrate(home);
      if (exclusive) lock.exec("ROLLBACK; BEGIN; SELECT count(*) FROM sqlite_schema");
    }
    return lock;
  } catch (e) {
    lock.close();
    throw e;
  }
}
