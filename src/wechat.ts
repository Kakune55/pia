import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as pause } from "node:timers/promises";
import qr from "qrcode-terminal";
import { type Channel, ChannelError, localPeer, type Update } from "./channel";
import type { Inbox } from "./inbox";

// Wire format: Tencent's @tencent-weixin/openclaw-weixin 2.4.10.
const origin = "https://ilinkai.weixin.qq.com";
const version = "2.4.10";
type Request = (url: string, init: RequestInit) => Promise<Response>;
type Account = { bot: string; owner: string; token: string; base: string };
type Item = {
  type: number;
  text_item?: { text?: string };
  ref_msg?: { title?: string; message_item?: { text_item?: { text?: string } } };
};
type Message = {
  message_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  group_id?: string;
  message_type?: number;
  context_token?: string;
  item_list?: Item[];
};
type ResponseData = {
  typing_ticket?: string;
  ret?: number;
  errcode?: number;
  msgs?: Message[];
  get_updates_buf?: string;
  message_id?: string;
  qrcode?: string;
  qrcode_img_content?: string;
  status?: string;
  redirect_host?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
};

function endpoint(base: string) {
  const url = new URL(base);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !url.hostname.endsWith(".weixin.qq.com") ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw Error("微信接口地址无效");
  return url.origin;
}

async function call(
  request: Request,
  base: string,
  path: string,
  body?: object,
  token?: string,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(
    path === "getconfig" || path === "sendtyping" ? 3500 : path.startsWith("get") ? 40000 : 15000,
  );
  const headers: Record<string, string> = {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(0x02040a),
  };
  if (body) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64");
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await request(`${endpoint(base)}/ilink/bot/${path}`, {
      method: body ? "POST" : "GET",
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new ChannelError(res.status);
    // Bun exposes the original JSON token before uint64 rounding.
    const text = await res.text();
    if (path === "sendtyping" && !text.trim()) return {};
    const data: ResponseData = JSON.parse(text, (key, value, ctx?: { source?: string }) =>
      key === "message_id" && typeof value === "number" ? ctx?.source : value,
    );
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    if (data.errcode === -14 || data.ret === -14) throw new ChannelError(401);
    if ((data.ret ?? 0) !== 0 || (data.errcode ?? 0) !== 0)
      throw new ChannelError(0, undefined, "iLink refused");
    return data;
  } catch (e) {
    // URLs and server errors may contain login tokens.
    if (e instanceof ChannelError) throw e;
    throw new ChannelError(0, undefined, timeout.aborted ? "timeout" : "iLink transport");
  }
}

function validate(a: Account) {
  for (const id of [a.owner, a.bot])
    if (typeof id !== "string" || !/^[\w.@+-]{1,120}$/.test(id)) throw Error("微信账号标识无效");
  if (typeof a.token !== "string" || !a.token.trim() || /[\r\n]/.test(a.token))
    throw Error("微信登录凭据无效");
  return { ...a, base: endpoint(a.base) };
}

export function wechatAccount(home: string): Account | undefined {
  const file = join(home, "wechat.json");
  if (!existsSync(file)) return;
  const info = lstatSync(file);
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw Error("微信凭据权限不安全");
  return validate(JSON.parse(readFileSync(file, "utf8")));
}

export async function pairWechat(
  request: Request,
  display: (url: string) => void,
  code: () => Promise<string>,
  signal: AbortSignal,
) {
  const qr = await call(
    request,
    origin,
    "get_bot_qrcode?bot_type=3",
    { local_token_list: [] },
    undefined,
    signal,
  );
  if (!qr.qrcode || !qr.qrcode_img_content || !/^[^\s\p{Cc}]+$/u.test(qr.qrcode_img_content))
    throw Error("无法获取微信二维码");
  display(qr.qrcode_img_content);
  let base = origin;
  let pin = "";
  for (;;) {
    signal.throwIfAborted();
    const query = new URLSearchParams({ qrcode: qr.qrcode });
    if (pin) query.set("verify_code", pin);
    let result: ResponseData;
    try {
      result = await call(
        request,
        base,
        `get_qrcode_status?${query}`,
        undefined,
        undefined,
        signal,
      );
    } catch (error) {
      if (error instanceof ChannelError && error.reason === "timeout") continue;
      throw error;
    }
    pin = "";
    switch (result.status) {
      case "scaned_but_redirect":
        base = endpoint(`https://${result.redirect_host}`);
        break;
      case "need_verifycode":
        pin = (await code()).trim();
        if (!/^\d{1,12}$/.test(pin)) throw Error("验证码格式无效");
        continue;
      case "confirmed":
        return validate({
          bot: result.ilink_bot_id ?? "",
          owner: result.ilink_user_id ?? "",
          token: result.bot_token ?? "",
          base: result.baseurl || base,
        });
      case "wait":
      case "scaned":
        break;
      default:
        throw Error("微信登录过期或未获确认");
    }
    await pause(1000, undefined, { signal });
  }
}

export function displayWechatQr(url: string, display: (code: string) => void = console.log) {
  qr.generate(url, { small: true }, display);
}

export async function loginWechat(home: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("请在交互终端中登录");
  const previous = wechatAccount(home);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const signal = AbortSignal.timeout(300000);
    const account = await pairWechat(
      fetch,
      (url) => {
        console.log("用自己的微信扫码并确认。请勿分享登录二维码。");
        displayWechatQr(url);
      },
      () => rl.question("请输入微信显示的数字：", { signal }),
      signal,
    );
    if (previous && (previous.owner !== account.owner || previous.bot !== account.bot))
      throw Error("微信绑定与原账号不同");
    if (
      (await rl.question("确认是本人扫码，并授权此微信私聊使用 pia 的系统工具？输入 YES：", {
        signal,
      })) !== "YES"
    )
      return;
    const file = join(home, "wechat.json");
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(account), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    console.log("微信已绑定，重启 pia 服务后生效。");
  } finally {
    rl.close();
  }
}

const base_info = { channel_version: version, bot_agent: "pia/1.0" };

// One verified peer per database. These numeric IDs are local queue positions,
// never WeChat identity or delivery evidence.
export { localPeer };
export class Wechat implements Channel {
  constructor(
    private inbox: Inbox,
    private account: Account,
    private request: Request = fetch,
  ) {
    validate(account);
    const db = inbox.db;
    db.exec(`CREATE TABLE IF NOT EXISTS wechat(id INTEGER PRIMARY KEY,bot TEXT,owner TEXT,cursor TEXT,context TEXT);
      CREATE TABLE IF NOT EXISTS seen(seq INTEGER PRIMARY KEY AUTOINCREMENT,remote TEXT UNIQUE NOT NULL)`);
    db.run("INSERT OR IGNORE INTO wechat VALUES(1,?,?,'','')", [account.bot, account.owner]);
    if (!db.query("SELECT 1 FROM wechat WHERE bot=? AND owner=?").get(account.bot, account.owner))
      throw Error("微信绑定不匹配");
  }

  private state() {
    const row = this.inbox.db
      .query<{ cursor: string; context: string }, []>(
        "SELECT cursor,context FROM wechat WHERE id=1",
      )
      .get();
    if (!row) throw Error("微信绑定缺失");
    return row;
  }

  async poll(_offset: number, signal: AbortSignal) {
    const { base, token, owner, bot } = this.account;
    const data = await call(
      this.request,
      base,
      "getupdates",
      { get_updates_buf: this.state().cursor, base_info },
      token,
      signal,
    );
    const cursor = data.get_updates_buf;
    // Empty long polls may leave the previous cursor unchanged.
    if (
      data.ret === 0 &&
      !cursor &&
      (data.msgs === undefined || (Array.isArray(data.msgs) && !data.msgs.length))
    )
      return { accept: () => false };
    if (typeof cursor !== "string" || !cursor || !Array.isArray(data.msgs ?? []))
      throw new ChannelError(0, undefined, "invalid cursor");
    const items = (data.msgs ?? []).filter(
      (m) =>
        m?.message_type === 1 &&
        m.from_user_id === owner &&
        !m.group_id &&
        (!m.to_user_id || m.to_user_id === bot),
    );
    const verified = items.map((m) => {
      const { message_id, context_token } = m;
      if (
        typeof message_id !== "string" ||
        !/^[1-9]\d*$/.test(message_id) ||
        typeof context_token !== "string" ||
        !context_token
      )
        throw new ChannelError(0, undefined, "missing message identity");
      return { message_id, context_token, item_list: m.item_list };
    });
    return {
      accept: (consume: (updates: Update[]) => boolean) =>
        this.inbox.db.transaction(() => {
          const db = this.inbox.db;
          const updates: Update[] = [];
          for (const m of verified) {
            const result = db.run("INSERT OR IGNORE INTO seen(remote) VALUES(?)", [m.message_id]);
            if (!result.changes) continue;
            const id = Number(result.lastInsertRowid);
            db.run("UPDATE wechat SET context=? WHERE id=1", [m.context_token]);
            const parts = Array.isArray(m.item_list) ? m.item_list : [];
            const text = parts.map((p) => (p?.type === 1 ? p.text_item?.text : undefined));
            if (!text.length || text.some((t) => typeof t !== "string" || !t.trim())) {
              this.inbox.notify("微信目前仅支持纯文字消息，请用文字重发。");
              continue;
            }
            const ref = parts[0]?.ref_msg;
            const quote = ref?.message_item?.text_item?.text ?? ref?.title;
            updates.push({
              update_id: id,
              message: {
                message_id: id,
                chat: { id: localPeer, type: "private" },
                from: { id: localPeer, is_bot: false },
                text: text.join("\n"),
                quote: typeof quote === "string" ? { text: quote } : undefined,
              },
            });
          }
          db.run("UPDATE wechat SET cursor=? WHERE id=1", [cursor]);
          return consume(updates);
        })(),
    };
  }

  readonly typingIntervalMs = 5000;
  private readonly tickets = new WeakMap<AbortSignal, string>();
  async typing(peer: number, signal: AbortSignal) {
    if (peer !== localPeer || signal.aborted) return false;
    const { base, token, owner } = this.account;
    let ticket = this.tickets.get(signal);
    if (ticket === undefined) {
      const context_token = this.state().context;
      if (!context_token) return false;
      const config = await call(
        this.request,
        base,
        "getconfig",
        { ilink_user_id: owner, context_token, base_info },
        token,
        signal,
      );
      if (signal.aborted) return false;
      const issued = typeof config.typing_ticket === "string" ? config.typing_ticket : "";
      ticket = issued;
      this.tickets.set(signal, ticket);
      if (ticket)
        signal.addEventListener(
          "abort",
          () => {
            void this.sendTyping(issued, 2).catch(() => {});
          },
          { once: true },
        );
    }
    if (!ticket) return false;
    await this.sendTyping(ticket, 1, signal);
    return true;
  }

  private sendTyping(typing_ticket: string, status: 1 | 2, signal?: AbortSignal) {
    const { base, token, owner } = this.account;
    return call(
      this.request,
      base,
      "sendtyping",
      { ilink_user_id: owner, typing_ticket, status, base_info },
      token,
      signal,
    );
  }

  async send(peer: number, text: string, _entities?: unknown, signal?: AbortSignal) {
    if (peer !== localPeer) throw new ChannelError(400);
    const { base, token, owner } = this.account;
    const context_token = this.state().context;
    if (!context_token) throw new ChannelError(400);
    const result = await call(
      this.request,
      base,
      "sendmessage",
      {
        base_info,
        msg: {
          from_user_id: "",
          to_user_id: owner,
          client_id: `pia-${crypto.randomUUID()}`,
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text } }],
          context_token,
        },
      },
      token,
      signal,
    );
    if (typeof result.message_id !== "string" || !/^[1-9]\d*$/.test(result.message_id))
      throw new ChannelError(0, undefined, "missing receipt");
    return { message_id: `wx:${result.message_id}` };
  }
}
