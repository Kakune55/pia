import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as pause } from "node:timers/promises";
import { type QrConnectCredentials, qrConnect } from "@tencent-connect/qqbot-connector";
import { ApiError, QQBot, type QQBotInboundMessage } from "@tencent-connect/qqbot-nodejs";
import { type Channel, ChannelError, type IncomingBatch, localPeer } from "./channel";
import type { Inbox } from "./inbox";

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
  const file = join(home, "qq.json");
  if (!existsSync(file)) return;
  const info = lstatSync(file);
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw Error("QQ 凭据权限不安全");
  return validate(JSON.parse(readFileSync(file, "utf8")));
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
  const previous = qqAccount(home);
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
    const file = join(home, "qq.json");
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(account), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    console.log("QQ 已绑定，重启 pia 服务后生效。");
  } finally {
    rl.close();
  }
}

export class QQ implements Channel {
  private wake?: () => void;
  private failure?: Error;
  constructor(
    private inbox: Inbox,
    private account: Account,
    private bot = new QQBot(validate(account)),
  ) {
    const db = inbox.db;
    db.exec(`CREATE TABLE IF NOT EXISTS qq(id INTEGER PRIMARY KEY,app TEXT,owner TEXT);
      CREATE TABLE IF NOT EXISTS qq_input(seq INTEGER PRIMARY KEY,remote TEXT UNIQUE NOT NULL,received INTEGER,body TEXT);
      CREATE INDEX IF NOT EXISTS qq_pending ON qq_input(seq) WHERE body IS NOT NULL;
      CREATE TABLE IF NOT EXISTS qq_reply(message INTEGER PRIMARY KEY,seq INTEGER)`);
    db.run("INSERT OR IGNORE INTO qq VALUES(1,?,?)", [account.appId, account.userOpenid]);
    if (
      !db.query("SELECT 1 FROM qq WHERE app=? AND owner=?").get(account.appId, account.userOpenid)
    )
      throw Error("QQ 绑定不匹配");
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
        const { changes } = db.run(
          "INSERT OR IGNORE INTO qq_input(remote,received,body) VALUES(?,?,?)",
          [
            m.messageId,
            Number.isFinite(time) ? Math.min(time, Date.now()) : Date.now(),
            m.content?.trim() || "",
          ],
        );
        if (changes) this.wake?.();
      } catch {
        this.failure = Error("QQ 收件写入失败");
        this.wake?.();
      }
    });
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
        .query<{ seq: number; body: string }, []>(
          "SELECT seq,body FROM qq_input WHERE body IS NOT NULL ORDER BY seq LIMIT 100",
        )
        .all();
      const last = rows.at(-1);
      if (last)
        return {
          accept: (consume) =>
            db.transaction(() => {
              const stop = consume(
                rows.map(({ seq, body }) => ({
                  update_id: seq,
                  message: {
                    message_id: seq,
                    chat: { type: "private", id: localPeer },
                    from: { id: localPeer, is_bot: false },
                    text: body,
                  },
                })),
              );
              db.run("UPDATE qq_input SET body=NULL WHERE body IS NOT NULL AND seq<=?", [last.seq]);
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
  async send(
    peer: number,
    text: string,
    _entities?: unknown,
    signal?: AbortSignal,
    outbox?: number,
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
      const sent = await this.bot.sendText(
        { scope: "c2c", targetId: this.account.userOpenid, msgId: reply?.remote },
        text,
      );
      if (typeof sent?.id !== "string" || !sent.id.trim())
        throw new ChannelError(0, undefined, "missing receipt");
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
