import type { Entity } from "./format";

type RemoteFile = { file_id: string; file_size?: number };
export interface Attachment {
  messageId: number;
  fileId: string;
  name?: string;
  size?: number;
  photo: boolean;
}

export interface Update {
  update_id: number;
  message?: {
    message_id: number;
    forward_origin?: unknown;
    chat: { id: number; type: string };
    from?: { id: number; is_bot: boolean };
    text?: string;
    photo?: (RemoteFile & { width: number; height: number })[];
    document?: RemoteFile & { file_name?: string };
    caption?: string;
    quote?: { text: string };
    reply_to_message?: {
      message_id: number;
      text?: string;
      caption?: string;
      document?: { file_name?: string };
    };
  };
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

export class TelegramError extends Error {
  constructor(
    readonly code: number,
    readonly retryAfter?: number,
    readonly reason?: string,
  ) {
    super(
      code
        ? `Telegram API error ${code}`
        : "Telegram transport failure: check DNS, TLS and PIA_TELEGRAM_PROXY",
    );
  }
}

export class Telegram {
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
      method === "sendDocument"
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
        ...(body instanceof FormData
          ? { body }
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
    const bot = await this.call<{ id: number }>("getMe", {}, signal);
    if (!Number.isSafeInteger(bot?.id) || bot.id <= 0)
      throw new TelegramError(0, undefined, "invalid response");
    return bot;
  }

  typing(chatId: number, signal: AbortSignal) {
    return this.call<boolean>("sendChatAction", { chat_id: chatId, action: "typing" }, signal);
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

  async download(fileId: string, limit: number, signal: AbortSignal) {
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
      const chunks: Uint8Array[] = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) throw new TelegramError(413);
        chunks.push(chunk);
      }
      if (info.file_size !== undefined && length !== info.file_size) throw new TelegramError(0);
      return Buffer.concat(chunks, length);
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(0);
    }
  }

  private async sendWithReceipt(
    method: "sendMessage" | "sendDocument",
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

  sendDocument(chatId: number, name: string, data: Uint8Array, signal?: AbortSignal) {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new Blob([new Uint8Array(data)]), name);
    return this.sendWithReceipt("sendDocument", form, signal);
  }
}
