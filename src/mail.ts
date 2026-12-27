import { join } from "node:path";
import {
  type FetchMessageObject,
  ImapFlow,
  type MessageAddressObject,
  type MessageStructureObject,
} from "imapflow";
import { createTransport } from "nodemailer";
import { type ChannelName, isChannelName } from "./channel";
import { privateAccount } from "./env";

type Server = { host: string; port: number };
export type MailAccount = {
  address: string;
  user: string;
  password: string;
  imap: Server;
  smtp?: Server;
  channel?: ChannelName;
  paused?: boolean;
};
export const addressPattern = /^[^\s<>,;:"@\\]+@[^\s<>,;:"@\\]+$/;
export function mailAccount(home: string) {
  return privateAccount(join(home, "mail.json"), (value): MailAccount => {
    const a = value as MailAccount;
    const valid = (s: Server) =>
      s &&
      typeof s.host === "string" &&
      /^[\w.:-]+$/.test(s.host) &&
      Number.isInteger(s.port) &&
      s.port > 0 &&
      s.port <= 65535;
    if (
      !a ||
      typeof a.address !== "string" ||
      !addressPattern.test(a.address) ||
      typeof a.user !== "string" ||
      !a.user.trim() ||
      typeof a.password !== "string" ||
      !a.password ||
      !valid(a.imap) ||
      (a.smtp !== undefined && !valid(a.smtp)) ||
      (a.paused !== undefined && typeof a.paused !== "boolean") ||
      (a.channel !== undefined && !isChannelName(a.channel))
    )
      throw Error("邮箱配置无效。");
    return a;
  });
}

export function imap(a: MailAccount) {
  const client = new ImapFlow({
    ...a.imap,
    secure: a.imap.port !== 143,
    doSTARTTLS: a.imap.port === 143 ? true : undefined,
    auth: { user: a.user, pass: a.password },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    disableAutoIdle: true,
    maxIdleTime: 300000,
  });
  client.on("error", () => client.close());
  return client;
}

export function smtp(a: MailAccount) {
  if (!a.smtp) throw new MailError("未配置 SMTP，不能发送邮件。");
  return createTransport({
    ...a.smtp,
    secure: a.smtp.port !== 587,
    requireTLS: true,
    forceAuth: true,
    auth: { user: a.user, pass: a.password },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

export class MailError extends Error {}
export async function connected<T>(
  a: MailAccount,
  signal: AbortSignal | undefined,
  run: (client: ImapFlow) => Promise<T>,
) {
  const c = imap(a);
  const close = () => c.close();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", close, { once: true });
  try {
    await c.connect();
    return await run(c);
  } finally {
    signal?.removeEventListener("abort", close);
    close();
  }
}

export function mailboxKey(a: MailAccount) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([a.imap.host, a.imap.port, a.user, a.address]))
    .digest("hex");
}

export function messageId(a: MailAccount, id: string) {
  const prefix = `${mailboxKey(a).slice(0, 24)}:`;
  if (!id.startsWith(prefix)) throw new MailError("邮件编号不属于当前邮箱，请重新搜索。");
  const m = /^(.+):([1-9]\d*):([1-9]\d*)$/.exec(id.slice(prefix.length));
  if (!m?.[1] || !m[2] || !m[3] || Number(m[3]) > 4294967295) throw new MailError("邮件编号无效。");
  return { folder: m[1], validity: m[2], uid: Number(m[3]) };
}
export async function select(c: ImapFlow, a: MailAccount, id: string, write = false) {
  const ref = messageId(a, id);
  const box = await c.mailboxOpen(ref.folder, { readOnly: !write });
  if (String(box.uidValidity) !== ref.validity)
    throw new MailError("文件夹编号已变化，请重新搜索。");
  return ref;
}
export const addresses = (list?: MessageAddressObject[]) =>
  list?.flatMap((a) => (a.address ? [a.address] : [])) ?? [];
export function summary(a: MailAccount, folder: string, validity: string, m: FetchMessageObject) {
  return {
    id: `${mailboxKey(a).slice(0, 24)}:${folder}:${validity}:${m.uid}`,
    from: addresses(m.envelope?.from)
      .slice(0, 5)
      .map((x) => x.slice(0, 320)),
    subject: m.envelope?.subject?.slice(0, 1000),
    date:
      typeof m.envelope?.date === "string"
        ? m.envelope.date.slice(0, 100)
        : (m.envelope?.date ?? m.internalDate),
    size: m.size,
    unread: m.flags ? !m.flags.has("\\Seen") : undefined,
    starred: m.flags?.has("\\Flagged"),
  };
}

// Use BODYSTRUCTURE to avoid fetching unrelated attachments or embedded messages.
export function parts(root: MessageStructureObject) {
  const attachments: { id: string; name: string; size?: number; type: string }[] = [];
  const bodies: { id: string; type: string }[] = [];
  function visit(node: MessageStructureObject) {
    const id = node.part || "1",
      type = node.type.toLowerCase();
    const name = node.dispositionParameters?.filename || node.parameters?.name;
    if (!name && node.disposition?.toLowerCase() !== "attachment") {
      if (type.startsWith("multipart/") && node.childNodes) return node.childNodes.forEach(visit);
      if (type === "text/plain" || type === "text/html") {
        bodies.push({ id, type });
        return;
      }
    }
    attachments.push({ id, name: name || `attachment-${id}`, type, size: node.size });
  }
  visit(root);
  return { body: bodies.find((b) => b.type === "text/plain") ?? bodies[0], attachments };
}

export async function specialFolder(c: ImapFlow, kind: string) {
  const folder = (await c.list()).find((f) => f.specialUse === `\\${kind}`);
  if (!folder) throw new MailError(`未找到 ${kind} 文件夹，请先列出文件夹并指定目标。`);
  return folder.path;
}
