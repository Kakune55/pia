import { createInterface } from "node:readline/promises";
import { setTimeout as pause } from "node:timers/promises";
import { type QrConnectCredentials, qrConnect } from "@tencent-connect/qqbot-connector";
import {
  ApiError,
  type MessageResponse,
  QQBot,
  type QQBotInboundMessage,
} from "@tencent-connect/qqbot-nodejs";
import { uploadType } from "./attachments";
import {
  type Attachment,
  type Channel,
  ChannelError,
  type IncomingBatch,
  localPeer,
  voiceText,
} from "./channel";
import { privateAccount } from "./env";
import { formatReply } from "./format";
import type { Inbox } from "./inbox";
import { downloadMedia, type MediaRequest, mediaUrl } from "./media";
import { paths } from "./paths";

type Account = Required<QrConnectCredentials>;
function validate(a: Account) {
  if (
    typeof a.appId !== "string" ||
    !/^\d+$/.test(a.appId) ||
    typeof a.userOpenid !== "string" ||
    !/^[-\w]{1,128}$/.test(a.userOpenid) ||
    typeof a.appSecret !== "string" ||
    !a.appSecret.trim()
  )
    throw Error("QQ 凭据无效");
  return { appId: a.appId, appSecret: a.appSecret, userOpenid: a.userOpenid };
}
export function qqAccount(home: string) {
  return privateAccount(paths(home).account("qq"), validate);
}
function direct(m: QQBotInboundMessage) {
  return (
    m.kind === "c2c" &&
    m.rawEventType === "C2C_MESSAGE_CREATE" &&
    !m.author.isBot &&
    !!m.author.id &&
    !!m.messageId
  );
}
// Older QR responses may omit the scanner's openid. Only the terminal operator knows this challenge.
export async function verifyPeer(bot: QQBot, signal: AbortSignal, show: (code: string) => void) {
  const code = crypto.randomUUID();
  const done = new AbortController();
  let owner: string | undefined;
  bot.on("ready", () => show(code));
  bot.on("message", (_, m) => {
    if (!done.signal.aborted && direct(m) && m.content.trim() === code) {
      owner = m.author.id;
      done.abort();
    }
  });
  await bot.start(AbortSignal.any([signal, done.signal]));
  if (!owner || signal.aborted) throw Error("QQ 验证未完成");
  return owner;
}
export async function loginQQ(home: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("请在交互终端中登录");
  const { account: previous, save } = qqAccount(home);
  const signal = AbortSignal.timeout(300000);
  console.log("用自己的手机 QQ 扫码，勿分享二维码或验证口令。");
  const [a] = await qrConnect({ signal, source: "pia" });
  if (!a || (previous && previous.appId !== a.appId)) throw Error("QQ 机器人不匹配");
  const userOpenid =
    a.userOpenid ||
    (await verifyPeer(new QQBot(a), signal, (code) =>
      console.log(`用本人 QQ 私聊机器人发送：${code}`),
    ));
  const account = validate({ ...a, userOpenid });
  if (previous && previous.userOpenid !== userOpenid) throw Error("QQ 账号不匹配");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (
      (await rl.question("确认本人扫码，并授权此 QQ 私聊使用 pia 的系统工具？输入 YES：", {
        signal,
      })) !== "YES"
    )
      return;
    save(account);
    console.log("QQ 已绑定，重启 pia 服务后生效。");
  } finally {
    rl.close();
  }
}

type Parts = { text: string; files: Omit<Attachment, "messageId">[] };

function parts(
  content?: string,
  attachments?: QQBotInboundMessage["attachments"],
  quoted = false,
): Parts {
  const text = [content?.trim()];
  const files: Parts["files"] = [];
  for (const a of attachments ?? []) {
    if (/^(voice$|audio\/)/i.test(a.content_type) || a.voice_wav_url) {
      const transcript = voiceText(a.asr_refer_text);
      if (!transcript && !quoted) return { text: "", files: [] };
      if (transcript) text.push(transcript);
    } else if (a.url) {
      files.push({
        fileId: a.url,
        name: typeof a.filename === "string" ? a.filename.slice(0, 200) : undefined,
        size: a.size,
        photo: a.content_type?.startsWith("image/") ?? false,
        video: /^video(?:\/|$)/i.test(a.content_type),
      });
    }
  }
  return { text: text.filter(Boolean).join("\n"), files };
}

export class QQ implements Channel {
  private wake?: () => void;
  private failure?: Error;
  constructor(
    private inbox: Inbox,
    private account: Account,
    private bot = new QQBot(validate(account)),
    private request: MediaRequest = fetch,
  ) {
    const db = inbox.db;
    db.exec(`CREATE TABLE IF NOT EXISTS qq(id INTEGER PRIMARY KEY,app TEXT,owner TEXT);
      CREATE TABLE IF NOT EXISTS qq_input(seq INTEGER PRIMARY KEY,remote TEXT UNIQUE NOT NULL,received INTEGER,body TEXT);
      CREATE INDEX IF NOT EXISTS qq_pending ON qq_input(seq) WHERE body IS NOT NULL;
      CREATE TABLE IF NOT EXISTS qq_reply(message INTEGER PRIMARY KEY,seq INTEGER);
      CREATE TABLE IF NOT EXISTS qq_refs(idx TEXT PRIMARY KEY, content TEXT NOT NULL)`);
    db.run("INSERT OR IGNORE INTO qq VALUES(1,?,?)", [account.appId, account.userOpenid]);
    if (
      !db.query("SELECT 1 FROM qq WHERE app=? AND owner=?").get(account.appId, account.userOpenid)
    )
      throw Error("QQ 绑定不匹配");
    if (!db.query("SELECT 1 FROM pragma_table_info('qq_input') WHERE name='quote'").get())
      db.exec("ALTER TABLE qq_input ADD COLUMN quote TEXT");
    if (!db.query("SELECT 1 FROM pragma_table_info('qq_input') WHERE name='files'").get())
      db.exec("ALTER TABLE qq_input ADD COLUMN files TEXT");
    inbox.onReply = (seq, ids) => {
      for (const id of ids.slice(0, 4)) db.run("INSERT INTO qq_reply VALUES(?,?)", [id, seq]);
    };
    inbox.gateway = "idle";
    bot.on("connection", (state) => {
      inbox.gateway = state;
    });
    bot.on("message", (_, m) => {
      if (!direct(m) || m.author.id !== account.userOpenid) return;
      try {
        // Persist before returning to the SDK, even while the consumer is steering a turn.
        const time = Date.parse(m.timestamp);
        const current = parts(m.content, m.attachments);
        const quote = m.refMsgIdx ? this.quoted(m.refMsgIdx, m.msgElements?.[0]) : undefined;
        const files = [...current.files];
        if (quote && (current.text || files.length))
          files.push(...quote.files.map((f) => ({ ...f, quoted: true })));
        db.transaction(() => {
          const row = db.run("INSERT OR IGNORE INTO qq_input(remote,received) VALUES(?,?)", [
            m.messageId,
            Number.isFinite(time) ? Math.min(time, Date.now()) : Date.now(),
          ]);
          if (!row.changes) return;
          const id = Number(row.lastInsertRowid);
          const replacement = current.text
            ? inbox.secrets.capture(
                id,
                m.content?.trim() ? m.content : current.text,
                !quote && !m.attachments?.length,
              )
            : undefined;
          const idx = m.msgIdx ?? m.messageId;
          if (replacement !== undefined) {
            this.inbox.protectMessage(idx);
            if (idx !== m.messageId) this.inbox.protectMessage(m.messageId);
          } else this.remember(idx, current);
          if (replacement === "") return;
          db.run("UPDATE qq_input SET body=?,quote=?,files=? WHERE seq=?", [
            replacement ?? current.text,
            quote?.text.slice(0, 1501) ?? null,
            files.length ? JSON.stringify(files) : null,
            id,
          ]);
          this.wake?.();
        })();
      } catch {
        this.failure = Error("QQ 收件写入失败");
        this.wake?.();
      }
    });
  }
  private remember(idx: string, { text, files }: Parts) {
    if (!text && !files.length) return;
    const db = this.inbox.db;
    db.run("INSERT OR REPLACE INTO qq_refs(idx,content) VALUES(?,?)", [
      idx,
      JSON.stringify({ text: text.slice(0, 1501), files }),
    ]);
    db.run(
      "DELETE FROM qq_refs WHERE rowid <= (SELECT rowid FROM qq_refs ORDER BY rowid DESC LIMIT 1 OFFSET 200)",
    );
  }

  private quoted(
    idx: string,
    element?: NonNullable<QQBotInboundMessage["msgElements"]>[number],
  ): Parts {
    if (this.inbox.isProtected(idx)) return { text: "[临时秘密]", files: [] };
    const pushed = parts(element?.content, element?.attachments, true);
    const row = this.inbox.db
      .query<{ content: string }, [string]>("SELECT content FROM qq_refs WHERE idx=?")
      .get(idx);
    const cached: Parts | undefined = row ? JSON.parse(row.content) : undefined;
    if (cached?.text === "[临时秘密]") return cached;
    const files = pushed.files.length ? pushed.files : (cached?.files ?? []);
    return {
      text: pushed.text || cached?.text || (files.length ? "[附件]" : "[未找到引用原文]"),
      files,
    };
  }

  async connect(signal: AbortSignal) {
    // The SDK resumes transient disconnects. Retry startup/token failures separately.
    while (!signal.aborted) {
      try {
        await this.bot.start(signal);
      } catch {
        /* never log SDK errors containing credentials */
      }
      if (signal.aborted) return;
      this.inbox.gateway = "disconnected";
      console.warn("pia: QQ 网关连接中断，30 秒后重试");
      await pause(30000, undefined, { signal }).catch(() => {});
    }
  }
  async poll(_offset: number, signal: AbortSignal): Promise<IncomingBatch | []> {
    const db = this.inbox.db;
    while (!signal.aborted) {
      if (this.failure) throw this.failure;
      const rows = db
        .query<{ seq: number; body: string; quote: string | null; files: string | null }, []>(
          "SELECT seq,body,quote,files FROM qq_input WHERE body IS NOT NULL ORDER BY seq LIMIT 100",
        )
        .all();
      const last = rows.at(-1);
      if (last)
        return {
          accept: (consume) =>
            db.transaction(() => {
              const stop = consume(
                rows.map(({ seq, body, quote, files }) => ({
                  update_id: seq,
                  message: {
                    message_id: seq,
                    chat: { type: "private", id: localPeer },
                    from: { id: localPeer, is_bot: false },
                    text: body,
                    files: files ? JSON.parse(files) : undefined,
                    quote: quote ? { text: quote } : undefined,
                  },
                })),
              );
              db.run(
                "UPDATE qq_input SET body=NULL,quote=NULL,files=NULL WHERE body IS NOT NULL AND seq<=?",
                [last.seq],
              );
              return stop;
            })(),
        };
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          this.wake = undefined;
          resolve();
        };
        this.wake = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    return [];
  }
  readonly typingIntervalMs: number = 5000;
  readonly typingUntilDelivered = true;
  async typing(peer: number, signal: AbortSignal, replyingTo?: number) {
    if (peer !== localPeer || signal.aborted) return false;
    // The gateway callback ends before inference starts. Refresh against the
    // foreground message, including the brief aggregation window before claim.
    const since = Date.now() - 59 * 60000;
    const row =
      replyingTo !== undefined
        ? this.inbox.db
            .query<{ remote: string }, [number, number]>(
              "SELECT remote FROM qq_input WHERE seq=? AND received>?",
            )
            .get(replyingTo, since)
        : this.inbox.db
            .query<{ remote: string }, [number]>(
              `SELECT remote FROM inbox JOIN qq_input ON seq=inbox.id
         WHERE state IN ('pending','running') AND command IS NULL AND qq_input.received>?
         ORDER BY inbox.id LIMIT 1`,
            )
            .get(since);
    if (!row) return false;
    await this.bot.sendTyping(
      { scope: "c2c", targetId: this.account.userOpenid, msgId: row.remote },
      30,
    );
    return true;
  }

  async *download(id: string, limit: number, signal: AbortSignal) {
    const url = mediaUrl(id, ["qpic.cn", "qq.com", "qqbot.cn", "qq.com.cn"]);
    yield* downloadMedia(this.request, url, limit, signal);
  }

  sendDocument(
    peer: number,
    name: string,
    data: Uint8Array | string,
    signal?: AbortSignal,
    outbox?: number,
    asDocument = false,
  ) {
    return this.deliver(peer, name, signal, outbox, { data, asDocument });
  }

  async send(
    peer: number,
    text: string,
    _entities?: unknown,
    signal?: AbortSignal,
    outbox?: number,
    markdown = false,
  ) {
    return this.deliver(peer, text, signal, outbox, { markdown });
  }

  private async deliver(
    peer: number,
    text: string,
    signal?: AbortSignal,
    outbox?: number,
    {
      data,
      asDocument,
      markdown,
    }: { data?: Uint8Array | string; asDocument?: boolean; markdown?: boolean } = {},
  ) {
    if (peer !== localPeer) throw new ChannelError(400);
    if (signal?.aborted) throw new ChannelError(0);
    const reply =
      outbox === undefined
        ? null
        : this.inbox.db
            .query<{ remote: string }, [number, number]>(
              `SELECT remote FROM qq_reply JOIN qq_input USING(seq) WHERE message=? AND received>?`,
            )
            .get(outbox, Date.now() - 59 * 60000);
    try {
      const target = {
        scope: "c2c" as const,
        targetId: this.account.userOpenid,
        msgId: reply?.remote,
      };
      let sent: MessageResponse | undefined;
      if (data) {
        const source =
          typeof data === "string" ? { localPath: data } : { buffer: Buffer.from(data) };
        const type = asDocument ? undefined : await uploadType(text, data);
        sent = (
          type === "mp4"
            ? await this.bot.sendVideo(target, source)
            : type
              ? await this.bot.sendImage(target, source)
              : await this.bot.sendFile(target, source, { fileName: text })
        ).message;
      } else if (markdown) {
        try {
          sent = await this.bot.sendMarkdown(target, text);
        } catch (error) {
          if (
            !(error instanceof ApiError) ||
            ![400, 403].includes(error.httpStatus) ||
            signal?.aborted
          )
            throw error;
          text = formatReply(text, true).text;
          sent = await this.bot.sendText(target, text);
        }
      } else sent = await this.bot.sendText(target, text);
      if (typeof sent?.id !== "string" || !sent.id.trim())
        throw new ChannelError(0, undefined, "missing receipt");
      try {
        this.remember(sent.ext_info?.ref_idx ?? sent.id, { text, files: [] });
      } catch {
        console.warn("pia: QQ 引用索引写入失败");
      }
      return { message_id: `qq:${sent.id}` };
    } catch (e) {
      if (e instanceof ChannelError) throw e;
      if (e instanceof ApiError) {
        // Proactive sends may be forbidden while normal replies still work.
        const status = e.httpStatus === 403 ? 400 : e.httpStatus;
        throw new ChannelError(status, 60, `QQ ${e.bizCode ?? e.httpStatus}`);
      }
      throw new ChannelError(0, undefined, "QQ transport");
    }
  }
}
