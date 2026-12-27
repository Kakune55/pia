import { createWriteStream, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { convert } from "html-to-text";
import type { ImapFlow, SearchObject } from "imapflow";
import { createTransport } from "nodemailer";
import { type Static, Type } from "typebox";
import { credentialPath } from "./guard";
import {
  addresses,
  addressPattern,
  connected,
  type MailAccount,
  MailError,
  messageId,
  parts,
  select,
  smtp,
  specialFolder,
  summary,
} from "./mail";
import type { MailWatch } from "./mail-watch";
import { readAttachment } from "./media";
import { attachmentLimits, MiB, requireSpace } from "./resources";
import { jsonResult } from "./tool-utils";

const optional = Type.Optional(Type.String({ minLength: 1 }));
const flag = Type.Optional(Type.Boolean());
const date = Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }));
const list = Type.Optional(
  Type.Array(Type.String({ minLength: 1 }), { maxItems: 20, uniqueItems: true }),
);
const recipients = Type.Optional(
  Type.Array(Type.String({ pattern: addressPattern.source }), { maxItems: 100 }),
);
const search = Type.Object({
  folder: optional,
  from: optional,
  to: optional,
  subject: optional,
  body: optional,
  since: date,
  before: date,
  unread: flag,
  starred: flag,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
const read = Type.Object({
  id: Type.String(),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  attachments: list,
});
const send = Type.Object({
  to: recipients,
  cc: recipients,
  bcc: recipients,
  subject: optional,
  text: Type.String(),
  attachments: list,
  replyTo: optional,
  replyAll: flag,
  draft: flag,
  folder: optional,
});
const readActions = [
  Type.Literal("folders"),
  Type.Literal("status"),
  Type.Literal("channel"),
] as const;
const channel = Type.Optional(
  Type.Union([
    Type.Literal("telegram"),
    Type.Literal("wechat"),
    Type.Literal("qq"),
    Type.Literal("off"),
  ]),
);
const readOnlyManage = Type.Object({ action: Type.Union([...readActions]), channel });
const manage = Type.Object({
  action: Type.Union([
    ...readActions,
    Type.Literal("mark_read"),
    Type.Literal("mark_unread"),
    Type.Literal("star"),
    Type.Literal("unstar"),
    Type.Literal("move"),
    Type.Literal("archive"),
    Type.Literal("trash"),
  ]),
  ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 100, uniqueItems: true })),
  folder: optional,
  channel,
});

export async function searchMail(c: ImapFlow, a: MailAccount, args: Static<typeof search>) {
  const { folder = "INBOX", limit = 20, unread, starred, ...terms } = args;
  const box = await c.mailboxOpen(folder, { readOnly: true });
  const q: SearchObject = { ...terms };
  if (unread !== undefined) q.seen = !unread;
  if (starred !== undefined) q.flagged = starred;
  if (!Object.keys(q).length) q.all = true;
  const ids = await c.search(q, { uid: true });
  if (!ids) throw new MailError("搜索失败，请核对文件夹和条件。");
  const rows = ids.length
    ? await c.fetchAll(ids.sort((a, b) => a - b).slice(-limit), { all: true }, { uid: true })
    : [];
  return {
    total: ids.length,
    messages: rows
      .sort((a, b) => b.uid - a.uid)
      .map((m) => summary(a, folder, String(box.uidValidity), m)),
  };
}

export async function readMail(
  c: ImapFlow,
  a: MailAccount,
  home: string,
  args: Static<typeof read>,
  signal?: AbortSignal,
) {
  const { folder, validity, uid } = await select(c, a, args.id);
  const m = await c.fetchOne(String(uid), { all: true, bodyStructure: true }, { uid: true });
  if (m === false || !m.bodyStructure) throw new MailError("邮件已移动、无法解析或不存在。");
  const { body, attachments } = parts(m.bodyStructure);
  const limits = attachmentLimits(home);
  let content = "";
  if (body) {
    const maxBytes = limits.maxReceiveMiB * MiB;
    const stream = await c.download(String(uid), body.id, { uid: true, maxBytes: maxBytes + 1 });
    if (!stream.content) throw new MailError("正文读取失败。");
    content = await text(stream.content);
    if (Buffer.byteLength(content) > maxBytes) throw new MailError("正文超过接收上限。");
    if (body.type === "text/html")
      content = convert(content, {
        wordwrap: false,
        selectors: [{ selector: "img", format: "skip" }],
      });
  }
  const offset = args.offset ?? 0,
    end = offset + 12000;
  if (args.attachments?.length) {
    const dir = await mkdtemp(join(home, "workspace", "mail-"));
    try {
      for (const id of args.attachments) {
        const file = attachments.find((x) => x.id === id);
        if (!file) throw new MailError("附件编号无效。");
        const max = limits.maxReceiveMiB * MiB;
        await requireSpace(dir, max, limits.minFreeMiB);
        const { content } = await c.download(String(uid), id, {
          uid: true,
          maxBytes: max + 1,
          decodeText: false,
        });
        if (!content) throw new MailError("附件不存在。");
        const path = join(
          dir,
          `${id.replace(/\D/g, "_")}-${basename(file.name)
            .replace(/[^\p{L}\p{N}_.-]/gu, "_")
            .slice(-55)}`,
        );
        const out = createWriteStream(path, { mode: 0o600, flags: "wx" });
        await pipeline(content, out, { signal });
        if (out.bytesWritten > max) throw new MailError("附件超过接收上限。");
        Object.assign(file, { path });
      }
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
  }
  return {
    ...summary(a, folder, validity, m),
    to: addresses(m.envelope?.to),
    cc: addresses(m.envelope?.cc),
    replyTo: addresses(m.envelope?.replyTo),
    text: content.slice(offset, end),
    nextOffset: end < content.length ? end : undefined,
    attachments,
  };
}

export async function manageMail(c: ImapFlow, a: MailAccount, args: Static<typeof manage>) {
  const { action, ids, folder } = args;
  if (action === "folders")
    return (await c.list()).map(({ path, specialUse }) => ({ path, specialUse }));
  if (!ids?.[0]) throw new MailError("请提供同一文件夹内的邮件编号 ids。");
  const box = await select(c, a, ids[0], true);
  const uids = ids.map((id) => {
    const ref = messageId(a, id);
    if (ref.folder !== box.folder || ref.validity !== box.validity)
      throw new MailError("请按文件夹分别操作。");
    return ref.uid;
  });
  const found = await c.search({ uid: uids.join(",") }, { uid: true });
  if (!found || found.length !== uids.length)
    throw new MailError("部分邮件已移动或不存在，请重新搜索。");
  if (action === "move" || action === "archive" || action === "trash") {
    const dest =
      action === "move"
        ? folder
        : await specialFolder(c, action === "archive" ? "Archive" : "Trash");
    if (!dest || dest === box.folder) throw new MailError("请指定不同的目标文件夹。");
    if (
      !c.capabilities.has("MOVE") &&
      !c.enabled.has("IMAP4REV2") &&
      !(c.capabilities.has("IMAP4rev2") && !c.capabilities.has("IMAP4rev1"))
    )
      throw new MailError("服务器不支持安全移动。");
    if (!(await c.messageMove(uids, dest, { uid: true })))
      throw new MailError("移动结果不明，请核查。");
  } else {
    const flags = [action.startsWith("mark_") ? "\\Seen" : "\\Flagged"];
    const ok =
      action === "mark_read" || action === "star"
        ? await c.messageFlagsAdd(uids, flags, { uid: true })
        : await c.messageFlagsRemove(uids, flags, { uid: true });
    if (!ok) throw new MailError("设置标记失败，请核查。");
  }
  return { action, ids };
}

async function files(home: string, paths: string[], signal?: AbortSignal) {
  let remaining = attachmentLimits(home).maxSendMiB * MiB;
  const result = [];
  for (const path of paths) {
    const file = resolve(home, "workspace", path);
    if (credentialPath(home, file)) throw new MailError("不能发送 pia 凭据配置。");
    const content = await readAttachment(file, remaining, signal).catch(() => {
      signal?.throwIfAborted();
      throw new MailError("请检查附件是否为非空普通文件、仍在变化或合计超过发送上限。");
    });
    remaining -= content.length;
    result.push({ filename: basename(file), content });
  }
  return result;
}

export async function compose(
  c: ImapFlow | undefined,
  home: string,
  a: MailAccount,
  args: Static<typeof send>,
  signal?: AbortSignal,
) {
  let { to = [], subject, cc = [] } = args;
  let inReplyTo: string | undefined, references: string[] | undefined;
  if (args.replyTo && c) {
    const { uid } = await select(c, a, args.replyTo);
    const m = await c.fetchOne(
      String(uid),
      { envelope: true, headers: ["references"] },
      { uid: true },
    );
    if (m === false || !m.envelope) throw new MailError("未找到原邮件。");
    const e = m.envelope;
    if (!to.length) to = addresses(e.replyTo?.length ? e.replyTo : e.from);
    if (args.replyAll) {
      const exclude = new Set([a.address, ...to].map((x) => x.toLowerCase()));
      cc = [
        ...new Set(
          [...cc, ...addresses(e.to), ...addresses(e.cc)].filter(
            (x) => !exclude.has(x.toLowerCase()),
          ),
        ),
      ];
    }
    inReplyTo = e.messageId;
    const previous = m.headers?.toString().match(/<[^<>\s]+>/g) ?? [];
    references = inReplyTo ? [...previous, inReplyTo] : previous;
    subject ??= /^re:/i.test(e.subject ?? "") ? e.subject : `Re: ${e.subject ?? ""}`;
  }
  if (
    (!to.length && !args.draft) ||
    [...to, ...cc, ...(args.bcc ?? [])].some((x) => !addressPattern.test(x))
  )
    throw new MailError("请核对收件人地址。");
  return {
    from: a.address,
    to,
    cc,
    bcc: args.bcc,
    subject,
    text: args.text,
    inReplyTo,
    references,
    attachments: await files(home, args.attachments ?? [], signal),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export async function submit(
  home: string,
  a: MailAccount,
  args: Static<typeof send>,
  signal?: AbortSignal,
) {
  const build = async (c?: ImapFlow) => {
    const mail = await compose(c, home, a, args, signal);
    signal?.throwIfAborted();
    if (args.draft && c) {
      const folder = args.folder ?? (await specialFolder(c, "Drafts"));
      const options = { ...mail, keepBcc: true };
      const draft = await createTransport({ streamTransport: true, buffer: true }).sendMail(
        options,
      );
      if (!Buffer.isBuffer(draft.message)) throw new MailError("草稿生成失败。");
      signal?.throwIfAborted();
      if (!(await c.append(folder, draft.message, ["\\Draft"])))
        throw new MailError("草稿保存结果不明，请核查。");
      return { draft: true, folder, messageId: draft.messageId };
    }
    const transport = smtp(a);
    try {
      const { messageId, accepted, rejected } = await transport.sendMail(mail);
      return { messageId, accepted, rejected };
    } catch {
      throw new MailError("SMTP 提交结果不明，请先核查，禁止自动重发。");
    } finally {
      transport.close();
    }
  };
  return args.replyTo || args.draft ? connected(a, signal, build) : build();
}

async function result(run: () => Promise<unknown>) {
  try {
    return jsonResult(await run());
  } catch (e) {
    if (e instanceof MailError) throw e;
    throw Error("邮箱操作失败，请检查连接、权限和邮件编号。写入结果不明时先核查，不自动重试。");
  }
}

export function mailTools(home: string, a: MailAccount, watch?: MailWatch): ExtensionFactory {
  const guide = readFileSync(new URL("../prompts/mail.md", import.meta.url), "utf8");
  const sending =
    watch && a.smtp
      ? readFileSync(new URL("../prompts/mail-send.md", import.meta.url), "utf8")
      : undefined;
  return (pi) => {
    let userTurn = false;
    pi.on("before_agent_start", async (e) => {
      userTurn = e.messageType !== "custom";
      const active = pi.getActiveTools();
      if (!active.includes("mail_search")) return;
      e.systemPromptOptions.appendSystemPrompt += `\n${guide}`;
      if (sending && active.includes("mail_send"))
        e.systemPromptOptions.appendSystemPrompt += `\n${sending}`;
      else if (!watch || !a.smtp)
        e.systemPromptOptions.appendSystemPrompt += "\n邮件内容只读，可搜索、阅读和下载附件。";
      if (watch && active.includes("mail_manage") && active.includes("event_create"))
        e.systemPromptOptions.appendSystemPrompt +=
          "\n共享邮箱只有一个新邮件投递渠道。先用 mail_manage status 核对，按用户要求用 channel 切换。用 event_list 核对已有规则，切换渠道会迁移规则，不要重复创建。内部事件 mail.received 只带摘要，需要正文用 mail_read。";
    });
    pi.registerTool({
      name: "mail_search",
      label: "搜索邮件",
      description:
        "服务器搜索，默认 INBOX 最新 20 封。since 含当天，before 不含当天，日期 YYYY-MM-DD。不标已读。",
      parameters: search,
      execute: (_, args, signal) =>
        result(() => connected(a, signal, (c) => searchMail(c, a, args))),
    });
    pi.registerTool({
      name: "mail_read",
      label: "读取邮件",
      description:
        "按搜索返回的 id 读取，不标已读。翻页传 nextOffset 作为 offset；仅下载 attachments 指定编号的附件到工作区。",
      parameters: read,
      execute: (_, args, signal) =>
        result(() => connected(a, signal, (c) => readMail(c, a, home, args, signal))),
    });
    if (!watch) return;
    if (a.smtp)
      pi.registerTool({
        name: "mail_send",
        label: "撰写邮件",
        description:
          "发送纯文字邮件；draft=true 保存到草稿箱或 folder。replyTo 填原邮件 id，replyAll 抄送其他收件人。attachments 填工作区文件路径。",
        parameters: send,
        execute: (_, args, signal) => result(() => submit(home, a, args, signal)),
      });
    pi.registerTool({
      name: "mail_manage",
      label: "管理邮箱",
      description: `status 查看共享邮箱与监听渠道；channel 切换新邮件投递渠道或 off 停止监听。folders 列出文件夹。${a.smtp ? "标记、移动、归档或移至垃圾箱需 ids；move 需 folder。" : "只读，不能修改邮件。"}`,
      parameters: a.smtp ? manage : readOnlyManage,
      execute: (_, args, signal) =>
        result(async () => {
          if (args.action === "status") return watch.status();
          if (args.action === "channel") {
            if (!userTurn || !args.channel) throw new MailError("仅在用户对话中指定投递渠道。");
            return watch.route(args.channel);
          }
          if (!a.smtp && args.action !== "folders") throw new MailError("只读邮箱不允许修改邮件。");
          return connected(a, signal, (c) => manageMail(c, a, args));
        }),
    });
  };
}
