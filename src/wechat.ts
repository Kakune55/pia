import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import qr from "qrcode-terminal";
import { uploadType } from "./attachments";
import {
  type Channel,
  ChannelError,
  localPeer,
  type ReplyProgress,
  type Update,
  voiceText,
} from "./channel";
import { privateAccount } from "./env";
import type { Inbox } from "./inbox";
import { downloadMedia, mediaUrl } from "./media";
import { paths } from "./paths";
import { requireSpace } from "./resources";

// Wire format: Tencent's @tencent-weixin/openclaw-weixin 2.4.10.
const origin = "https://ilinkai.weixin.qq.com";
const version = "2.4.10";
type Request = (url: string, init: RequestInit) => Promise<Response>;
type Account = { bot: string; owner: string; token: string; base: string };
const cdn = "https://novac2c.cdn.weixin.qq.com/c2c";
type Media = { full_url?: string; encrypt_query_param?: string; aes_key?: string };
type Item = {
  image_item?: { media?: Media; aeskey?: string };
  video_item?: { media?: Media };
  file_item?: { media?: Media; file_name?: string; len?: string };
  type: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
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
  upload_param?: string;
  upload_full_url?: string;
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

export function wechatAccount(home: string) {
  return privateAccount(paths(home).account("wechat"), validate);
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
  const { account: previous, save } = wechatAccount(home);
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
    save(account);
    console.log("微信已绑定，重启 pia 服务后生效。");
  } finally {
    rl.close();
  }
}

const base_info = { channel_version: version, bot_agent: "pia/1.0" };

// One verified peer per database. These numeric IDs are local queue positions,
// never WeChat identity or delivery evidence.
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
            const text = parts
              .filter((p) => p?.type === 1 || p?.type === 3)
              .map((p) => (p.type === 3 ? voiceText(p.voice_item?.text) : p.text_item?.text));
            const files = parts.flatMap((p) => {
              const image = p?.type === 2 ? p.image_item : undefined;
              const file = p?.type === 4 ? p.file_item : undefined;
              const video = p?.type === 5 ? p.video_item : undefined;
              const media = image?.media ?? file?.media ?? video?.media;
              if (!media?.full_url && !media?.encrypt_query_param) return [];
              const size = Number(file?.len);
              return [
                {
                  fileId: JSON.stringify({ media, hex: image?.aeskey }),
                  photo: !!image,
                  video: !!video,
                  name:
                    typeof file?.file_name === "string" ? file.file_name.slice(0, 200) : undefined,
                  size: size > 0 ? size : undefined,
                },
              ];
            });
            if (
              !parts.length ||
              text.length + files.length !== parts.length ||
              text.some((t) => typeof t !== "string" || !t.trim())
            ) {
              this.inbox.notify("未收到语音转写或消息格式不支持，请用文字、图片、视频或文件重发。");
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
                indirect: parts.some((p) => p.type !== 1 || !!p.ref_msg),
                files: files.length ? files : undefined,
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

  async *download(id: string, limit: number, signal: AbortSignal) {
    const { media, hex }: { media: Media; hex?: string } = JSON.parse(id);
    const url = mediaUrl(
      media.full_url ||
        `${cdn}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param ?? "")}`,
      ["weixin.qq.com"],
    );
    if (!hex && !media.aes_key) {
      yield* downloadMedia(this.request, url, limit, signal);
      return;
    }
    const raw = hex ? Buffer.from(hex) : Buffer.from(media.aes_key ?? "", "base64");
    const key = /^[a-f0-9]{32}$/i.test(raw.toString()) ? Buffer.from(raw.toString(), "hex") : raw;
    if (key.length !== 16) throw new ChannelError(400);
    const cipher = createDecipheriv("aes-128-ecb", key, null);
    let size = 0;
    for await (const chunk of downloadMedia(this.request, url, limit + 16, signal)) {
      const data = cipher.update(chunk);
      size += data.length;
      if (size > limit) throw new ChannelError(413);
      if (data.length) yield data;
    }
    const tail = cipher.final();
    size += tail.length;
    if (!size || size > limit) throw new ChannelError(size ? 413 : 400);
    if (tail.length) yield tail;
  }

  async sendDocument(
    peer: number,
    name: string,
    data: Uint8Array | string,
    signal?: AbortSignal,
    _outbox?: number,
    asDocument = false,
  ) {
    if (peer !== localPeer || !this.state().context) throw new ChannelError(400);
    const key = randomBytes(16);
    const aeskey = key.toString("hex");
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const hash = createHash("md5");
    const type = asDocument ? undefined : await uploadType(name, data);
    if (typeof data !== "string") {
      const body = Buffer.concat([cipher.update(data), cipher.final()]);
      return this.upload(
        peer,
        name,
        type,
        data.length,
        hash.update(data).digest("hex"),
        aeskey,
        body,
        body.length,
        signal,
      );
    }
    // The CDN ticket requires the plaintext digest and a fixed ciphertext length.
    const temp = join(dirname(data), `${crypto.randomUUID()}.upload`);
    try {
      const source = Bun.file(data);
      await requireSpace(dirname(data), source.size + 16, this.inbox.limits.minFreeMiB);
      async function* encrypt() {
        for await (const chunk of source.stream()) {
          hash.update(chunk);
          yield cipher.update(chunk);
        }
        yield cipher.final();
      }
      await pipeline(encrypt(), createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal });
      const body = Bun.file(temp);
      return await this.upload(
        peer,
        name,
        type,
        source.size,
        hash.digest("hex"),
        aeskey,
        body,
        body.size,
        signal,
      );
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  private async upload(
    peer: number,
    name: string,
    type: Awaited<ReturnType<typeof uploadType>>,
    rawsize: number,
    rawfilemd5: string,
    aeskey: string,
    body: BodyInit,
    filesize: number,
    signal?: AbortSignal,
  ) {
    const { base, token, owner } = this.account;
    const filekey = randomBytes(16).toString("hex");
    const ticket = await call(
      this.request,
      base,
      "getuploadurl",
      {
        base_info,
        filekey,
        aeskey,
        to_user_id: owner,
        media_type: type === "mp4" ? 2 : type ? 1 : 3,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
      },
      token,
      signal,
    );
    if (!ticket.upload_full_url && !ticket.upload_param) throw new ChannelError(0);
    const url = mediaUrl(
      ticket.upload_full_url ||
        `${cdn}/upload?encrypted_query_param=${encodeURIComponent(ticket.upload_param ?? "")}&filekey=${filekey}`,
      ["weixin.qq.com"],
    );
    const timeout = AbortSignal.timeout(45000);
    const res = await this.request(url, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/octet-stream" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => {
      throw new ChannelError(0);
    });
    await res.body?.cancel();
    const param = res.headers.get("x-encrypted-param");
    if (!res.ok || !param) throw new ChannelError(res.ok ? 0 : res.status);
    const media = {
      encrypt_query_param: param,
      aes_key: Buffer.from(aeskey).toString("base64"),
      encrypt_type: 1,
    };
    if (type === "mp4")
      return this.deliver(peer, { type: 5, video_item: { media, video_size: filesize } }, signal);
    return this.deliver(
      peer,
      type
        ? { type: 2, image_item: { media, mid_size: filesize } }
        : { type: 4, file_item: { media, file_name: name, len: String(rawsize) } },
      signal,
    );
  }

  private readonly runs = new Map<number, { id: string; drained: Promise<void> }>();

  beginReply(peer: number): ReplyProgress {
    const id = crypto.randomUUID();
    const stop = new AbortController();
    const calls = new Map<string, string>();
    let pending = Promise.resolve();
    let started = false;
    return {
      tool: (key, tool_name, status) => {
        if (stop.signal.aborted) return;
        const start = status === "start";
        const tool_call_id = start ? crypto.randomUUID() : calls.get(key);
        if (!tool_call_id) return;
        if (start) calls.set(key, tool_call_id);
        else calls.delete(key);
        started = true;
        const item = {
          create_time_ms: Date.now(),
          is_completed: !start,
          ...(start
            ? { type: 11, tool_call_start_item: { tool_name, tool_call_id } }
            : { type: 12, tool_call_result_item: { tool_name, tool_call_id, status } }),
        };
        pending = pending
          .then(async () => {
            if (stop.signal.aborted) return;
            await this.post(
              peer,
              item,
              AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
              id,
            );
          })
          .catch(() => stop.abort());
      },
      finish: (outputs) => {
        if (!started || !outputs.length || stop.signal.aborted) {
          stop.abort();
          return;
        }
        // Let the last status arrive first, without holding up delivery on a slow gateway.
        const deadline = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            stop.abort();
            resolve();
          }, 600);
          void pending.then(() => clearTimeout(timer));
        });
        const drained = Promise.race([pending, deadline]);
        for (const output of outputs) this.runs.set(output, { id, drained });
      },
    };
  }

  async send(
    peer: number,
    text: string,
    _entities?: unknown,
    signal?: AbortSignal,
    outbox?: number,
  ) {
    const run = outbox === undefined ? undefined : this.runs.get(outbox);
    if (run && outbox !== undefined) {
      this.runs.delete(outbox);
      await run.drained;
    }
    const receipt = await this.deliver(peer, { type: 1, text_item: { text } }, signal, run?.id);
    this.inbox.rememberWechatText(text);
    return receipt;
  }
  private async post(peer: number, item: object, signal?: AbortSignal, run_id?: string) {
    if (peer !== localPeer) throw new ChannelError(400);
    const { base, token, owner } = this.account;
    const context_token = this.state().context;
    if (!context_token) throw new ChannelError(400);
    return call(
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
          run_id,
          item_list: [item],
          context_token,
        },
      },
      token,
      signal,
    );
  }
  private async deliver(peer: number, item: object, signal?: AbortSignal, runId?: string) {
    const result = await this.post(peer, item, signal, runId);
    if (typeof result.message_id !== "string" || !/^[1-9]\d*$/.test(result.message_id))
      throw new ChannelError(0, undefined, "missing receipt");
    return { message_id: `wx:${result.message_id}` };
  }
}
