import { uploadType } from "./attachments";
import { type Channel, ChannelError, type ReplyProgress, type Update } from "./channel";
import { privateEnv } from "./env";
import { type Entity, formatReply } from "./format";
import { paths } from "./paths";
import { MiB } from "./resources";

export function telegramFile(home: string) {
  return privateEnv(paths(home).channel("telegram"), "telegram.env");
}

export async function waitForPair(api: Pick<Telegram, "poll">, code: string, signal: AbortSignal) {
  let offset = 0;
  while (!signal.aborted) {
    for (const { update_id: id, message: m } of await api.poll(offset, signal)) {
      if (id < offset) continue;
      offset = id + 1;
      if (
        m?.chat.type === "private" &&
        m.from?.is_bot === false &&
        m.chat.id === m.from.id &&
        Number.isSafeInteger(m.from.id) &&
        m.from.id > 0 &&
        !m.forward_origin &&
        !m.reply_to_message &&
        m.text === `/start ${code}`
      ) {
        signal.throwIfAborted();
        return { owner: m.from.id, offset };
      }
    }
  }
  throw Error("配对已过期");
}

export function telegramConfig(env: Record<string, string | undefined>) {
  const token = env.PIA_TELEGRAM_TOKEN ?? "";
  const owner = env.PIA_TELEGRAM_OWNER ?? "";
  if (!/^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error("Set PIA_TELEGRAM_TOKEN to a BotFather token.");
  }
  if (!/^[1-9]\d*$/.test(owner) || !Number.isSafeInteger(Number(owner))) {
    throw new Error("Set PIA_TELEGRAM_OWNER to your numeric Telegram user ID.");
  }
  const proxy = env.PIA_TELEGRAM_PROXY || undefined;
  if (proxy && (!URL.canParse(proxy) || !["http:", "https:"].includes(new URL(proxy).protocol))) {
    throw Error("PIA_TELEGRAM_PROXY must be an HTTP(S) proxy URL.");
  }
  return { token, owner: Number(owner), proxy };
}

export class TelegramError extends ChannelError {
  constructor(code: number, retryAfter?: number, reason?: string) {
    super(
      code,
      retryAfter,
      reason,
      code
        ? `Telegram API error ${code}`
        : "Telegram transport failure: check DNS, TLS and PIA_TELEGRAM_PROXY",
    );
  }
}

// Bun 1.5 buffers FormData even for disk-backed files. Keep a known request
// length for proxies while reading the multipart body one chunk at a time.
class DocumentUpload {
  readonly headers;
  readonly body;
  constructor(chatId: number, name: string, file: Blob, type?: "jpeg" | "png" | "mp4") {
    const boundary = `pia-${crypto.randomUUID()}`;
    const field = type === "mp4" ? "video" : type ? "photo" : "document";
    const mime = type === "mp4" ? "video/mp4" : type ? `image/${type}` : "application/octet-stream";
    const filename = name.replace(/["\r\n]/g, (c) => encodeURIComponent(c));
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    this.headers = {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(head.length + file.size + tail.length),
    };
    const reader = file.stream().getReader();
    this.body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(head);
      },
      async pull(controller) {
        const part = await reader.read();
        if (!part.done) {
          controller.enqueue(part.value);
          return;
        }
        controller.enqueue(tail);
        controller.close();
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }
}

export class Telegram implements Channel {
  constructor(
    private readonly token: string,
    private readonly request: (
      url: string,
      options: RequestInit & { proxy?: string },
    ) => Promise<Response> = fetch,
    private readonly proxy?: string,
  ) {}

  private async call<T>(method: string, body: object, signal?: AbortSignal): Promise<T> {
    // Fetch errors can contain the token-bearing URL. Never propagate them to logs.
    const timeout = AbortSignal.timeout(
      body instanceof DocumentUpload
        ? 90000
        : method === "getUpdates"
          ? 40000
          : method === "sendMessage"
            ? 30000
            : method === "sendChatAction"
              ? 3500
              : 15000,
    );
    try {
      const response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        redirect: "error",
        ...(body instanceof DocumentUpload
          ? { body: body.body, headers: body.headers }
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(this.proxy ? { proxy: this.proxy } : {}),
      });
      const data = (await response.json()) as {
        ok: boolean;
        result: T;
        error_code?: number;
        parameters?: { retry_after?: number };
      };
      if (!response.ok || data.ok !== true) {
        const code = data.error_code;
        const retry = data.parameters?.retry_after;
        throw new TelegramError(
          typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 600
            ? code
            : response.ok
              ? 0
              : response.status,
          typeof retry === "number" && Number.isSafeInteger(retry) && retry > 0 ? retry : undefined,
        );
      }
      return data.result;
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      const reason = timeout.aborted
        ? "timeout"
        : ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"].includes(code)
          ? code
          : "transport";
      throw new TelegramError(0, undefined, reason);
    }
  }

  async me(signal: AbortSignal) {
    const bot = await this.call<{ id: number; username?: string }>("getMe", {}, signal);
    if (!Number.isSafeInteger(bot?.id) || bot.id <= 0)
      throw new TelegramError(0, undefined, "invalid response");
    return bot;
  }

  typing(chatId: number, signal: AbortSignal) {
    return this.call<boolean>("sendChatAction", { chat_id: chatId, action: "typing" }, signal);
  }

  beginReply(chatId: number): ReplyProgress {
    const draft_id = Math.floor(Math.random() * 0x7fffffff) + 1;
    let text = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let disabled = false;
    const reset = () => {
      text = "";
      clearTimeout(timer);
      timer = undefined;
      request?.abort();
      request = undefined;
    };
    const schedule = () => {
      if (!disabled && !timer && !request) timer = setTimeout(flush, 650);
    };
    const flush = async () => {
      timer = undefined;
      const current = text;
      const start = current.trimStart().toLowerCase();
      if (!start || "[silent]".startsWith(start.trimEnd()) || start.startsWith("<")) return;
      const controller = new AbortController();
      request = controller;
      try {
        const preview = formatReply(current);
        await this.call(
          "sendMessageDraft",
          {
            chat_id: chatId,
            draft_id,
            text: preview.text,
            entities: preview.entities.slice(0, 100),
          },
          AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
        );
      } catch {
        if (!controller.signal.aborted) disabled = true;
      } finally {
        if (request === controller) {
          request = undefined;
          if (current !== text) schedule();
        }
      }
    };
    return {
      delta(delta) {
        if (disabled || text.length >= 4000) return;
        text = (text + delta).slice(0, 4000);
        if (text.length === 4000 && /[\uD800-\uDBFF]$/.test(text)) text = `${text.slice(0, -1)}…`;
        schedule();
      },
      reset,
      finish() {
        disabled = true;
        reset();
      },
    };
  }

  async poll(offset: number, signal: AbortSignal) {
    const updates = await this.call<Update[]>(
      "getUpdates",
      { offset, timeout: 25, allowed_updates: ["message"] },
      signal,
    );
    if (
      !Array.isArray(updates) ||
      updates.some((u) => !Number.isSafeInteger(u?.update_id) || u.update_id < 0)
    )
      throw new TelegramError(0, undefined, "invalid response");
    return updates;
  }

  async *download(fileId: string, limit: number, signal: AbortSignal) {
    const info = await this.call<{ file_path?: string; file_size?: number }>(
      "getFile",
      { file_id: fileId },
      signal,
    );
    const path = info.file_path;
    if (!path?.split("/").every((s) => /^[a-zA-Z0-9_.-]+$/.test(s) && s !== "." && s !== ".."))
      throw new TelegramError(0);
    if ((info.file_size ?? 0) > limit) throw new TelegramError(413);
    try {
      const response = await this.request(
        `https://api.telegram.org/file/bot${this.token}/${path}`,
        {
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
          ...(this.proxy ? { proxy: this.proxy } : {}),
        },
      );
      if (!response.ok || !response.body) throw new TelegramError(response.status);
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) throw new TelegramError(413);
        yield chunk;
      }
      if (info.file_size !== undefined && length !== info.file_size) throw new TelegramError(0);
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(0);
    }
  }

  private async sendWithReceipt(
    method: "sendMessage" | "sendDocument" | "sendPhoto" | "sendVideo",
    body: object,
    signal?: AbortSignal,
  ) {
    const sent = await this.call<{ message_id: number }>(method, body, signal);
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id < 0)
      throw new TelegramError(0, undefined, "missing receipt");
    return sent;
  }

  async send(chatId: number, text: string, entities?: Entity[], signal?: AbortSignal) {
    const payload = {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    };
    try {
      return await this.sendWithReceipt("sendMessage", { ...payload, entities }, signal);
    } catch (error) {
      if (!entities?.length || !(error instanceof TelegramError) || error.code !== 400) throw error;
      return this.sendWithReceipt("sendMessage", payload, signal);
    }
  }

  async sendDocument(
    chatId: number,
    name: string,
    data: Uint8Array | string,
    signal?: AbortSignal,
    _outbox?: number,
    asDocument = false,
  ) {
    const file = typeof data === "string" ? Bun.file(data) : new Blob([new Uint8Array(data)]);
    if (!asDocument) {
      const type = await uploadType(name, data);
      if (type === "mp4" || ((type === "jpeg" || type === "png") && file.size <= 10 * MiB)) {
        try {
          return await this.sendWithReceipt(
            type === "mp4" ? "sendVideo" : "sendPhoto",
            new DocumentUpload(chatId, name, file, type),
            signal,
          );
        } catch (error) {
          // Retry as a file only after a definite rejection, e.g. invalid dimensions.
          if (!(error instanceof TelegramError) || ![400, 413].includes(error.code)) throw error;
        }
      }
    }
    return this.sendWithReceipt("sendDocument", new DocumentUpload(chatId, name, file), signal);
  }
}
