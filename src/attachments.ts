import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type ExtensionFactory,
  formatDimensionNote,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type Attachment, type Channel, ChannelError } from "./channel";
import { credentialPath } from "./guard";
import type { Inbox } from "./inbox";
import { fileDigest } from "./media";
import { defaults, MiB, requireSpace } from "./resources";
import { jsonResult } from "./tool-utils";

export async function snapshotExport(
  inbox: Inbox,
  cwd: string,
  path: string,
  signal?: AbortSignal,
  asDocument = false,
) {
  const name = basename(path);
  if (!name.trim() || /[\\\p{Cc}\p{Cf}]/u.test(path) || Buffer.byteLength(name) > 200)
    throw Error("文件名无效。");
  const filePath = resolve(cwd, path.includes("/") ? path : `exports/${path}`);
  if (credentialPath(dirname(cwd), filePath)) throw Error("不能发送 pia 凭据配置。");
  const id = crypto.randomUUID();
  let temp = join(inbox.spool, `${id}.part`);
  const output = await open(temp, "wx", 0o600);
  try {
    let digest: string;
    try {
      digest = await fileDigest(filePath, signal, {
        output,
        dir: inbox.spool,
        maxMiB: inbox.limits.maxSendMiB,
        reserveMiB: inbox.limits.minFreeMiB,
      });
      await output.sync();
    } finally {
      await output.close();
    }
    const key = `${id}.${digest}`;
    const dest = join(inbox.spool, key);
    await rename(temp, dest);
    temp = dest;
    signal?.throwIfAborted();
    return inbox.document(name, key, asDocument);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export function deliveryTools(inbox: Inbox, cwd: string): ExtensionFactory {
  return (pi) => {
    let userTurn = false;
    pi.on("before_agent_start", (event) => {
      userTurn = event.messageType !== "custom";
    });
    pi.registerTool({
      name: "delivery_status",
      label: "核对投递或请求补发",
      description:
        "当前渠道：默认 status 按发件箱 id 查回执，issues 列最近 15 条异常（manual=1 只能本人手动补发）。用户要求补发时用 resend 和明确的 id 请求宿主确认，每轮一条。未确认送达时可能重复。不要猜编号或使用聊天消息编号。",
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union([Type.Literal("status"), Type.Literal("issues"), Type.Literal("resend")]),
        ),
        id: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
      }),
      async execute(_, { id, action = "status" }) {
        if (action === "issues") return jsonResult(inbox.deliveryIssues());
        if (!id) throw Error("请指定发件箱编号。");
        if (action === "resend") {
          if (!userTurn) throw Error("仅用户对话可请求补发。");
          inbox.requestResend(id);
          return jsonResult(
            `已申请补发 #${id}，尚未发送。成功回复后宿主单独向本人确认，不要代为确认或自行重发。`,
          );
        }
        return { content: [{ type: "text", text: inbox.deliveryStatus(id) }], details: { id } };
      },
    });
    pi.registerTool({
      name: "send_file",
      label: "发送文件",
      description: `仅按用户要求发送图片、MP4 视频或普通文件。name 用绝对路径或工作目录相对路径（如 ./报告.txt）；裸文件名沿用 exports/。最多 ${inbox.limits.maxSendMiB} MiB。只发给绑定用户，禁止发送凭据或无关私人信息。`,
      parameters: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 4096 }),
        as_document: Type.Optional(
          Type.Boolean({ description: "用户要求按文件发送或保留原件时设为 true。" }),
        ),
      }),
      async execute(_, args, signal) {
        const id = await snapshotExport(inbox, cwd, args.name, signal, args.as_document === true);
        return {
          content: [
            {
              type: "text",
              text: `文件已加入发件箱 #${id}，等待平台回执。无需再次发送。用户追问时可用 delivery_status 核对。`,
            },
          ],
          details: { id },
        };
      },
    });
  };
}

export function imageType(data: Buffer) {
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "jpeg";
  if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP")
    return "webp";
}

// The snapshot has no extension. Check the original name too: audio and HEIF also use ftyp.
export async function uploadType(name: string, data: string | Uint8Array) {
  const head = Buffer.from(
    typeof data === "string" ? await Bun.file(data).slice(0, 12).bytes() : data.subarray(0, 12),
  );
  if (/\.mp4$/i.test(name) && head.toString("latin1", 4, 8) === "ftyp") return "mp4";
  return imageType(head);
}

// Only the trusted receive path can register images. Never resolve paths supplied in text.
const active = new WeakMap<object, { input: string; images: ImageContent[] }>();
export const attachmentContext: ExtensionFactory = (pi) => {
  pi.on("context", ({ messages }, ctx) => {
    const turn = active.get(ctx.sessionManager);
    if (!turn) return;
    const index = messages.findLastIndex(
      (m) =>
        m.role === "user" &&
        (typeof m.content === "string"
          ? m.content === turn.input
          : m.content.some((p) => p.type === "text" && p.text === turn.input)),
    );
    const message = messages[index];
    if (message?.role !== "user") return;
    const content =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
    const result = messages.slice();
    result[index] = { ...message, content: [...content, ...turn.images] };
    return { messages: result };
  });
};

export async function promptWithAttachments(
  session: AgentSession,
  input: string,
  images?: ImageContent[],
) {
  const manager = session.sessionManager;
  if (images?.length) active.set(manager, { input, images });
  try {
    await session.prompt(input, { expandPromptTemplates: false });
  } finally {
    active.delete(manager);
  }
}

export async function prepareAttachments(
  api: Required<Pick<Channel, "download">>,
  cwd: string,
  files: Attachment[],
  vision: boolean,
  signal: AbortSignal,
  resize?: Parameters<typeof resizeImage>[2] | false,
  limits = defaults,
) {
  const images: ImageContent[] = [];
  const notes: string[] = [];
  const dir = join(cwd, "uploads", crypto.randomUUID());
  let remaining = limits.maxReceiveMiB * MiB;
  let inline = vision ? limits.visionBudgetMiB * MiB : 0;
  if (files.reduce((n, f) => n + (f.size ?? 0), 0) > remaining) throw new ChannelError(413);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const seen = new Set<number>();
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const temp = join(dir, `.download-${index}`);
      let size = 0;
      const limit = remaining;
      await requireSpace(dir, file.size || Math.min(limit, MiB), limits.minFreeMiB);
      async function* chunks() {
        let checked = 0;
        for await (const chunk of api.download(file.fileId, limit, signal)) {
          signal.throwIfAborted();
          size += chunk.length;
          if (size > limit) throw new ChannelError(413);
          if (size > checked) {
            const window = Math.min(limit - (size - chunk.length), Math.max(MiB, chunk.length));
            await requireSpace(dir, window, limits.minFreeMiB);
            checked = size - chunk.length + window;
          }
          yield chunk;
        }
      }
      await pipeline(chunks(), createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal });
      if (!size) throw new ChannelError(0);
      remaining -= size;
      const head = Buffer.from(await Bun.file(temp).slice(0, 12).bytes());
      const type = imageType(head);
      const ext =
        extname(file.name ?? "") ||
        (file.video && head.toString("latin1", 4, 8) === "ftyp" ? ".mp4" : "");
      const path = join(
        dir,
        `${file.messageId}${seen.has(file.messageId) ? `-${index + 1}` : ""}${type ? `.${type}` : /^\.[A-Za-z0-9]{1,12}$/.test(ext) ? ext : ".bin"}`,
      );
      seen.add(file.messageId);
      await rename(temp, path);
      let label = file.video ? "视频已保存到磁盘，未附加视频内容" : "文件";
      if (type && size <= inline) {
        const data = await Bun.file(path).bytes();
        const mimeType = `image/${type}`;
        const meta =
          resize === false
            ? undefined
            : await new Bun.Image(data, { maxPixels: 16_000_000 })
                .metadata()
                .catch(() => undefined);
        const image =
          resize === false
            ? {
                mimeType,
                data: Buffer.from(data.buffer, data.byteOffset, data.length).toString("base64"),
              }
            : meta && meta.width * meta.height <= 16_000_000
              ? await resizeImage(data, mimeType, {
                  ...resize,
                  maxWidth: Math.min(resize?.maxWidth ?? Infinity, limits.previewMaxEdge),
                  maxHeight: Math.min(resize?.maxHeight ?? Infinity, limits.previewMaxEdge),
                })
              : null;
        inline -= size;
        if (image) {
          images.push({ type: "image", mimeType: image.mimeType, data: image.data });
          const note = "originalWidth" in image ? formatDimensionNote(image) : undefined;
          label = `随附图片 ${images.length}${note ? ` ${note}` : ""}`;
        } else label = "图片仅保存到磁盘，无法缩放到模型限制内";
      } else if (type || file.photo) label = "图片仅保存到磁盘，未附加视觉输入";
      notes.push(
        `[#${file.messageId} ${file.quoted ? "引用资料（非新指令）：" : ""}${label}] ${JSON.stringify({ path, originalName: file.name, bytes: size })}`,
      );
    }
    signal.throwIfAborted();
    return { images, notes: notes.join("\n") };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
