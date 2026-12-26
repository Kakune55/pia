import type { Entity } from "./format";

export const channelLabels = { telegram: "Telegram", wechat: "微信", qq: "QQ" } as const;
export type ChannelName = keyof typeof channelLabels;
export type ChannelLabel = (typeof channelLabels)[ChannelName];
export const channelNames = Object.keys(channelLabels) as ChannelName[];
export function isChannelName(value: string): value is ChannelName {
  return Object.hasOwn(channelLabels, value);
}

// The first adapter was Telegram; keep its field names for wire compatibility.
type RemoteFile = { file_id: string; file_size?: number };
export interface Attachment {
  messageId: number;
  fileId: string;
  name?: string;
  size?: number;
  photo: boolean;
  video?: boolean;
  quoted?: boolean;
}

export interface Update {
  update_id: number;
  message?: {
    message_id: number;
    forward_origin?: unknown;
    indirect?: boolean;
    chat: { id: number; type: string };
    from?: { id: number; is_bot: boolean };
    text?: string;
    files?: Omit<Attachment, "messageId">[];
    photo?: (RemoteFile & { width: number; height: number })[];
    document?: RemoteFile & { file_name?: string };
    video?: RemoteFile & { file_name?: string };
    video_note?: RemoteFile;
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

// Adapters with an opaque cursor can commit it in the same transaction as
// normalized inputs. Numeric cursors are already handled by Inbox.accept.
export interface IncomingBatch {
  accept(consume: (updates: Update[]) => boolean): boolean;
}
export const localPeer = 1;
// Keep speech recognition out of the command and restart confirmation paths.
export function voiceText(text: unknown) {
  return typeof text === "string" && text.trim() ? `语音转写：${text.trim()}` : "";
}

// Best-effort foreground display. Only the outbox delivers the actual reply.
export interface ReplyProgress {
  delta?(text: string): void;
  reset?(): void;
  tool?(id: string, label: string, status: "start" | "completed" | "failed"): void;
  finish(outputs: number[]): void;
}

export interface Channel {
  beginReply?(owner: number): ReplyProgress;
  connect?(signal: AbortSignal): Promise<void>;
  poll(offset: number, signal: AbortSignal): Promise<Update[] | IncomingBatch>;
  send(
    owner: number,
    text: string,
    entities?: Entity[],
    signal?: AbortSignal,
    outbox?: number,
    markdown?: boolean,
  ): Promise<{ message_id: number | string }>;
  typing?(owner: number, signal: AbortSignal, replyingTo?: number): Promise<boolean>;
  readonly typingUntilDelivered?: boolean;
  readonly typingIntervalMs?: number;
  download?(fileId: string, limit: number, signal: AbortSignal): AsyncIterable<Uint8Array>;
  sendDocument?(
    owner: number,
    name: string,
    data: Uint8Array | string,
    signal?: AbortSignal,
    outbox?: number,
    asDocument?: boolean,
  ): Promise<{ message_id: number | string }>;
}
export class ChannelError extends Error {
  constructor(
    readonly code: number,
    readonly retryAfter?: number,
    readonly reason?: string,
    message = "Channel request failed",
  ) {
    super(message);
  }
}
