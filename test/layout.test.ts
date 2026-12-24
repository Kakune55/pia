import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { inspect, queryChannels, startAdmin } from "../src/admin";
import { snapshotExport } from "../src/attachments";
import { cleanPlan } from "../src/clean";
import { credentialPath, shellRisk } from "../src/guard";
import { Inbox } from "../src/inbox";
import { backup, enterLayout, migrate } from "../src/layout";
import { initMcp, readMcp } from "../src/mcp";
import { marker, modern, paths, pending } from "../src/paths";
import { storage } from "../src/resources";
import { prepareHome } from "../src/session";
import { TaskManager } from "../src/tasks";
import { Terminal } from "../src/terminal";
import { buildReport } from "../src/usage-index";

let dir: string, home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pia-tree-"));
  home = join(dir, ".pia");
  prepareHome(home);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function cli(...args: string[]) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", ...args], {
    env: { HOME: dir, PIA_HOME: home, PATH: process.env.PATH, PI_OFFLINE: "1" },
  });
}
function restore(file: string, to: string) {
  mkdirSync(to);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(Bun.spawnSync(["tar", "xzf", file, "-C", to]).success).toBe(true);
}

test("settings upgrade archives the original, preserves Pi fields and runs once", () => {
  const file = join(home, "settings.json");
  const original = `{
    // keep Pi settings
    "defaultModel":"demo","httpProxy":"http://localhost:9000",
    "messageDebounce":{"seconds":0,"maxSeconds":8},
    "attachments":{"maxSendMiB":42},"checkForUpdates":true,
    "pia":{"checkForUpdates":false,"custom":7},
  }`;
  writeFileSync(file, original);
  enterLayout(home).close();
  const migrated = readFileSync(file, "utf8");
  expect(migrated).toContain("// keep Pi settings");
  expect(parse(migrated, [], { allowTrailingComma: true })).toEqual({
    defaultModel: "demo",
    httpProxy: "http://localhost:9000",
    pia: { messageDebounce: 0, attachments: { maxSendMiB: 42 }, checkForUpdates: false, custom: 7 },
  });
  const previous = join(dir, "before");
  restore(readFileSync(marker(home), "utf8"), previous);
  expect(readFileSync(join(previous, "settings.json"), "utf8")).toBe(original);
  enterLayout(home).close();
  expect(readFileSync(file, "utf8")).toBe(migrated);
  expect(readdirSync(paths(home).backups)).toHaveLength(1);
});
test("early v2 installations migrate settings once and leave future Pi fields alone", () => {
  migrate(home);
  rmSync(join(home, "state/settings-v1"));
  const file = join(home, "settings.json");
  writeFileSync(file, '{"checkForUpdates":false}');
  enterLayout(home).close();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ pia: { checkForUpdates: false } });
  writeFileSync(file, '{"attachments":"future"}');
  enterLayout(home).close();
  expect(readFileSync(file, "utf8")).toBe('{"attachments":"future"}');
});

test("0.1 data moves once, preserves bindings, queued snapshots and tasks; both archive generations restore", async () => {
  const old = paths(home, false),
    next = paths(home, true);
  initMcp(home);
  writeFileSync(old.account("qq"), "private", { mode: 0o600 });
  writeFileSync(old.account("telegram"), "test", { mode: 0o600 });
  writeFileSync(old.check, "{}");
  writeFileSync(
    old.print,
    `${JSON.stringify({ type: "message", id: "sample", timestamp: new Date().toISOString(), message: { role: "assistant", model: "demo", provider: "test", usage: { input: 8, output: 5, cacheRead: 0, cacheWrite: 0 } } })}\n`,
  );
  expect(buildReport(home).summary.total).toBe(13);
  await Bun.write(join(old.browser, "profile", "Default", "Cookies"), "private");
  await Bun.write(join(old.tool, "node_modules", "test"), "binary");
  await Bun.write(join(old.browser, "config.json"), "{}");
  const cwd = join(home, "workspace");
  const inbox = new Inbox(old.database("telegram", 123), 42, "Telegram", 71);
  writeFileSync(join(cwd, "exports", "example.txt"), "snapshot");
  const id = await snapshotExport(inbox, cwd, "example.txt");
  inbox.schedules.create({ kind: "reminder", afterSeconds: 3600, body: "later" }, "one");
  inbox.saveModel("worker", "demo/alpha");
  expect(cli("migrate").success).toBe(false);
  expect(existsSync(old.account("qq"))).toBe(true);
  inbox.close();
  expect(cli("migrate").success).toBe(true);
  expect(cli("migrate").success).toBe(true);
  expect(readdirSync(next.backups)).toHaveLength(1);
  expect(readFileSync(next.account("qq"), "utf8")).toBe("private");
  expect(existsSync(old.account("telegram"))).toBe(false);
  expect(readFileSync(next.check, "utf8")).toBe("{}");
  expect(buildReport(home).summary.total).toBe(13);
  expect(readMcp(home).servers["agent-browser"]).toMatchObject({
    env: { HOME: next.tool, AGENT_BROWSER_PROFILE: join(next.browser, "profile") },
  });
  expect(existsSync(join(next.tool, "node_modules/test"))).toBe(true);
  const reopened = new Inbox(next.database("telegram", 123), 42, "Telegram", 0, home);
  try {
    expect(reopened.offset).toBe(71);
    expect(reopened.modelPreference("worker")?.model).toBe("demo/alpha");
    expect(reopened.db.query("SELECT body FROM schedules").get()).toEqual({ body: "later" });
    const key = reopened.payload(id)?.snapshot ?? "";
    const path = await reopened.verifySnapshot(key, new AbortController().signal);
    expect(readFileSync(path, "utf8")).toBe("snapshot");
    expect(credentialPath(home, path)).toBe(true);
    const tasks = new TaskManager(home, reopened);
    const stop = startAdmin(
      home,
      { sessionId: "session", model: undefined },
      reopened,
      tasks,
      new Terminal(reopened, cwd),
    );
    try {
      expect(statSync(next.socket("telegram")).isSocket()).toBe(true);
      expect(await inspect(home, "schedules")).toContain("later");
      expect((await queryChannels(home, "status")).ok).toBe(true);
    } finally {
      await stop();
    }
  } finally {
    reopened.close();
  }
  const previous = join(dir, "old"),
    current = join(dir, "new");
  restore(readFileSync(marker(home), "utf8"), previous);
  expect(existsSync(join(previous, "telegram-123.sqlite"))).toBe(true);
  expect(existsSync(join(previous, "outbox/telegram-123.sqlite"))).toBe(true);
  restore(backup(home), current);
  expect(modern(current)).toBe(true);
  expect(existsSync(join(current, "backups"))).toBe(false);
  expect(existsSync(join(current, "tools/agent-browser/node_modules"))).toBe(false);
  expect(existsSync(join(current, "browser/profile/Default/Cookies"))).toBe(true);
  expect(existsSync(paths(current).index)).toBe(false);
  expect(buildReport(current).summary.total).toBe(13);
  expect(await storage(home)).toContain("浏览器资料");
}, 15000);

test("migration resumes a partial move, rejects conflicts, symlinks and concurrent maintenance", () => {
  const old = paths(home, false),
    next = paths(home, true);
  writeFileSync(old.account("qq"), "one");
  writeFileSync(old.account("wechat"), "two");
  mkdirSync(next.channel("qq"), { recursive: true, mode: 0o700 });
  writeFileSync(next.account("qq"), "existing");
  expect(() => migrate(home)).toThrow("冲突");
  expect(readFileSync(old.account("qq"), "utf8")).toBe("one");
  expect(readFileSync(next.account("qq"), "utf8")).toBe("existing");
  rmSync(next.account("qq"));
  writeFileSync(pending(home), backup(home, true));
  renameSync(old.account("qq"), next.account("qq"));
  migrate(home);
  expect(readFileSync(next.account("wechat"), "utf8")).toBe("two");
  expect(existsSync(pending(home))).toBe(false);
  const lock = enterLayout(home);
  try {
    expect(cli("backup").success).toBe(false);
    expect(cli("clean", "--dry-run").success).toBe(false);
    expect(cli("usage").success).toBe(true);
  } finally {
    lock.close();
  }
  const link = join(home, "workspace", "alias");
  symlinkSync(next.account("qq"), link);
  for (const path of [
    link,
    join(home, "telegram-42.sqlite-wal"),
    join(home, "browser/profile/Default/Cookies"),
    join(home, "backups/pia.tar.gz"),
  ]) {
    expect(credentialPath(home, path)).toBe(true);
    expect(shellRisk(`cat ${path}`, home, home)).toBeDefined();
  }
  expect(cli("backup").success).toBe(true);
}, 12000);

test("clean preview only includes old regular files, never active or scheduled Worker histories", async () => {
  migrate(home);
  const inbox = new Inbox(paths(home).database("qq"), 1, "QQ", 0, home);
  const old = new Date(Date.now() - 32 * 86400000);
  try {
    new TaskManager(home, inbox);
    for (const [i, state] of ["completed", "completed", "waiting", "running"].entries()) {
      const file = join(home, `sessions/workers/${i}.jsonl`);
      await Bun.write(file, "sample");
      utimesSync(file, old, old);
      inbox.db.run(
        "INSERT INTO tasks(request,title,instructions,cwd,state,file,input) VALUES(?,?,?,?,?,?,?)",
        [String(i), "test", "test", home, state, file, ""],
      );
    }
    inbox.db.exec(
      "INSERT INTO schedules(request,kind,body,due,period,target) VALUES ('q','worker','x',100,0,2)",
    );
  } finally {
    inbox.close();
  }
  const upload = join(home, "workspace/uploads/old");
  await Bun.write(upload, "test");
  utimesSync(upload, old, old);
  await Bun.write(join(home, "workspace/uploads/new"), "recent");
  symlinkSync(home, join(home, "workspace/uploads/link"));
  const plan = cleanPlan(home);
  expect(plan.flatMap((g) => g.files.map((f) => f.path))).toEqual([
    upload,
    join(home, "sessions/workers/0.jsonl"),
  ]);
  expect(cli("clean", "--dry-run").stdout.toString()).toContain("仅预览");
  expect(existsSync(upload)).toBe(true);
});
