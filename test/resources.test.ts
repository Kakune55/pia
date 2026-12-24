import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAttachments, snapshotExport } from "../src/attachments";
import { Inbox } from "../src/inbox";
import { attachmentLimits, defaults, LowSpace, storage } from "../src/resources";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-resources-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("attachment settings keep defaults, respect channel ceilings and reject invalid limits", () => {
  expect(attachmentLimits(home)).toEqual(defaults);
  const settings = join(home, "settings.json");
  writeFileSync(
    settings,
    '{"attachments":{"maxSendMiB":1},"pia":{"attachments":{"maxReceiveMiB":90,"maxSendMiB":92,"previewMaxEdge":900,},},}',
  );
  const telegram = new Inbox(join(home, "t.sqlite"), 1);
  const qq = new Inbox(join(home, "qq.sqlite"), 1, "QQ");
  try {
    expect(telegram.limits).toMatchObject({
      maxReceiveMiB: 20,
      maxSendMiB: 50,
      previewMaxEdge: 900,
    });
    expect(qq.limits).toMatchObject({ maxReceiveMiB: 90, maxSendMiB: 92, visionBudgetMiB: 8 });
  } finally {
    telegram.close();
    qq.close();
  }
  for (const value of [-1, 0, "10", 101, 5.5, null]) {
    writeFileSync(settings, JSON.stringify({ pia: { attachments: { maxSendMiB: value } } }));
    expect(() => attachmentLimits(home)).toThrow("maxSendMiB");
  }
});

test("space guard prevents downloads and leaves neither partial snapshot nor queued delivery", async () => {
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ pia: { attachments: { minFreeMiB: 1048576 } } }),
  );
  const inbox = new Inbox(join(home, "t.sqlite"), 1);
  try {
    const path = join(cwd, "file.txt");
    writeFileSync(path, "sample");
    await expect(snapshotExport(inbox, cwd, path)).rejects.toBeInstanceOf(LowSpace);
    expect(inbox.nextOutput()).toBeNull();
    expect(readdirSync(inbox.spool)).toEqual([]);
    let hits = 0;
    await expect(
      prepareAttachments(
        {
          async *download() {
            hits++;
            yield Buffer.from("abc");
          },
        },
        cwd,
        [{ messageId: 1, fileId: "a", photo: false }],
        false,
        new AbortController().signal,
        undefined,
        inbox.limits,
      ),
    ).rejects.toBeInstanceOf(LowSpace);
    expect(hits).toBe(0);
    expect(readdirSync(join(cwd, "uploads"))).toEqual([]);
  } finally {
    inbox.close();
  }
});

test("storage reports grouped usage without following symlinks or printing private names", async () => {
  const uploads = join(home, "workspace", "uploads");
  mkdirSync(uploads, { recursive: true });
  writeFileSync(join(uploads, "private-name"), Buffer.alloc(1024 * 1024, 1));
  symlinkSync(home, join(uploads, "loop"));
  const report = await storage(home);
  expect(report).toContain("收到的附件：1.00 MiB");
  expect(report).toContain("所在磁盘可用");
  expect(report).not.toContain("private-name");
});
