import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, inspect, queryChannels, restartBlock, startAdmin } from "../src/admin";
import { Inbox } from "../src/inbox";
import { Restarts } from "../src/restart";
import { prepareHome } from "../src/session";
import { TaskManager } from "../src/tasks";
import { Terminal } from "../src/terminal";

test("doctor hides absent configuration files and reports existing file permissions", async () => {
  const home = mkdtempSync(join(tmpdir(), "pia-doctor-"));
  try {
    expect((await doctor(home, false)).text).not.toContain("配置文件");
    writeFileSync(join(home, "settings.json"), "{}");
    chmodSync(join(home, "settings.json"), 0o644);
    const { text } = await doctor(home, false);
    for (const absent of ["models.json", "telegram.env", "wechat.json", "qq.json", "qrencode"])
      expect(text).not.toContain(absent);
    expect(text).toContain("! 警告  settings.json");
    expect(text).toContain("建议收紧权限到 600");
    expect(text).not.toContain("\x1b[");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("owner-only local queries observe live state without claiming, stopping or recovering work", async () => {
  const home = mkdtempSync(join(tmpdir(), "pia-cli-"));
  const { cwd } = prepareHome(home);
  const inbox = new Inbox(join(home, "state.sqlite"), 42);
  const tasks = new TaskManager(home, inbox);
  const terminal = new Terminal(inbox, cwd);
  const start = () =>
    startAdmin(home, { sessionId: "current", model: undefined }, inbox, tasks, terminal);
  let stop: ReturnType<typeof start> | undefined;
  try {
    writeFileSync(join(home, "auth.json"), "fictional secret", { mode: 0o600 });
    tasks.create({ title: "one", instructions: "private task input" }, "a");
    inbox.schedules.create({ kind: "reminder", body: "later", afterSeconds: 300 }, "b");
    inbox.report(1, "private report");
    inbox.claimReports();
    inbox.notify("private reply");
    expect((await doctor(home)).ok).toBe(false);
    expect((await queryChannels(home, "status")).ok).toBe(false);
    stop = start();
    expect((await queryChannels(home, "tasks")).text).toBe("[telegram]\n#1 [pending] one");
    const unix = join(home, "run", "admin.sock");
    expect(statSync(unix).mode & 0o777).toBe(0o600);
    expect((await fetch("http://localhost/tasks", { unix, method: "POST" })).status).toBe(405);
    expect((await fetch("http://localhost/stop", { unix })).status).toBe(404);
    expect(await restartBlock(home, process.pid)).toContain("无法核实");
    const restarts = new Restarts(() => {
      throw Error("read-only check cannot restart");
    });
    const remove = restarts.register(inbox, () => "有待投递消息");
    expect(await restartBlock(home, process.pid)).toContain("有待投递消息");
    expect(await restartBlock(home, process.pid + 1)).toContain("无法核实");
    remove();
    const report = await doctor(home);
    expect(report.ok).toBe(true);
    expect(report.text).toContain("服务时区");
    expect(report.text).toContain("终端时区");
    expect(report.text).toContain("正在处理");
    expect(report.text).toContain("待投递 1");
    expect(report.text).not.toContain("private");
    expect(report.text).not.toContain("fictional secret");
    expect(await inspect(home, "tasks")).toBe("#1 [pending] one");
    expect(await inspect(home, "schedules")).toContain("later");
    expect(await inspect(home, "jobs")).toContain("暂无");
    expect(await inspect(home, "runs")).toContain("暂无");
    expect(await inspect(home, "outbox")).not.toContain("private");
    await stop();
    stop = start();
    expect(await inspect(home, "status")).toContain("current");
    const installed = process.env.PIA_VERSION;
    try {
      process.env.PIA_VERSION = "v999.0.1";
      expect(await inspect(home, "status")).toContain("已安装 v999.0.1，服务仍运行");
      expect(await inspect(home, "tasks")).not.toContain("已安装");
    } finally {
      if (installed === undefined) delete process.env.PIA_VERSION;
      else process.env.PIA_VERSION = installed;
    }
    expect(inbox.nextOutput()?.body).toBe("private reply");
    expect(tasks.get(1).state).toBe("pending");
    expect(inbox.status()).toBe("正在处理。");
  } finally {
    await stop?.();
    await tasks.close();
    await terminal.close();
    inbox.close();
    rmSync(home, { recursive: true, force: true });
  }
});
