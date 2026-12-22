import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox } from "../src/inbox";
import { TaskManager } from "../src/tasks";

for (const point of ["write", "submit", "delivery"]) {
  test(`SIGKILL after ${point} preserves the committed boundary without replay`, async () => {
    const home = mkdtempSync(join(tmpdir(), "pia-crash-"));
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "fixtures", "crash.ts"),
          home,
          point,
        ],
        {
          env: { ...process.env, PIA_CRASH_FIXTURE: home, PI_CODING_AGENT_DIR: home },
          stdout: "ignore",
          stderr: "inherit",
          timeout: 8000,
        },
      );
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      const file = join(home, "db");
      const inbox = new Inbox(file, 42);
      try {
        expect(inbox.db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        if (point === "delivery") {
          expect(readFileSync(join(home, "workspace", "sent"), "utf8")).toBe("one reply");
          expect(inbox.nextOutput()?.body).toContain("未能确认");
          expect(inbox.nextOutput()).toBeNull();
          expect(inbox.schedules.history()).toContain("#1 未确认送达");
        } else {
          const tasks = new TaskManager(home, inbox);
          const expected = point === "write" ? "interrupted" : "completed";
          if (point === "write")
            expect(readFileSync(join(home, "workspace", "marker"), "utf8")).toBe("once");
          expect(tasks.get(1).state).toBe(expected);
          const reports = inbox.claimReports();
          expect(reports).toHaveLength(1);
          expect(reports[0]?.body).toContain(point === "write" ? "中断" : "submitted");
          inbox.finishReports("");
          await tasks.close();
        }
      } finally {
        inbox.close();
      }
      const again = new Inbox(file, 42);
      try {
        const tasks = new TaskManager(home, again);
        expect(again.claimReports()).toEqual([]);
        expect(
          again.db.query("SELECT id FROM tasks WHERE state IN ('pending','running')").all(),
        ).toEqual([]);
        await tasks.close();
      } finally {
        again.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 10000);
}
