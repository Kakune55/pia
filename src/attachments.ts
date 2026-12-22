import { constants } from "node:fs";
import { lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Inbox } from "./inbox";
import { type Attachment, type Telegram, TelegramError } from "./telegram";

const batchLimit = 20 * 1024 * 1024;
const visionLimit = 8 * 1024 * 1024;

export async function snapshotExport(cwd: string, name: string) {
  if (
    !name.trim() ||
    name.startsWith(".") ||
    /[/\\\p{Cc}\p{Cf}]/u.test(name) ||
    Buffer.byteLength(name) > 200
  )
    throw Error("只允许 exports 目录下的普通文件名。");
  const dir = join(cwd, "exports");
  if (!(await lstat(dir)).isDirectory()) throw Error("exports 必须是普通目录。");
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > batchLimit)
      throw Error("仅可发送不超过 20 MiB 的非空普通文件，不允许硬链接。");
    const data = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < data.length) {
      const { bytesRead } = await file.read(data, pos, data.length - pos, pos);
      if (!bytesRead) throw Error("文件读取中断。");
      pos += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      throw Error("文件仍在变化，请稍后再试。");
    return data;
  } finally {
    await file.close();
  }
}

export function deliveryTools(inbox: Inbox, cwd: string): ExtensionFactory {
  return (pi) =>
    pi.registerTool({
      name: "send_file",
      label: "发送文件",
      description:
        "仅在用户要求交付文件时使用。先在工作目录 exports/ 中准备好文件，再传入文件名（无目录）。最多 20 MiB。只发给已绑定的 Telegram 用户，不得发送凭据或无关私人信息。",
      parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }),
      async execute(_, args, signal) {
        const data = await snapshotExport(cwd, args.name);
        signal?.throwIfAborted();
        const id = inbox.document(args.name, data);
        return {
          content: [
            { type: "text", text: `文件已加入发件箱 #${id}，等待 Telegram 回执。无需再次发送。` },
          ],
          details: { id },
        };
      },
    });
}

function imageType(data: Buffer) {
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "jpeg";
  if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP")
    return "webp";
}

export async function prepareAttachments(
  api: Pick<Telegram, "download">,
  cwd: string,
  files: Attachment[],
  vision: boolean,
  signal: AbortSignal,
) {
  const images: ImageContent[] = [];
  const notes: string[] = [];
  const dir = join(cwd, "uploads", crypto.randomUUID());
  let remaining = batchLimit;
  let inline = vision ? visionLimit : 0;
  if (files.reduce((n, f) => n + (f.size ?? 0), 0) > remaining) throw new TelegramError(413);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    for (const file of files) {
      signal.throwIfAborted();
      const data = await api.download(file.fileId, remaining, signal);
      remaining -= data.length;
      const type = imageType(data);
      const ext = extname(file.name ?? "");
      const path = join(
        dir,
        `${file.messageId}${type ? `.${type}` : /^\.[A-Za-z0-9]{1,12}$/.test(ext) ? ext : ".bin"}`,
      );
      await writeFile(path, data, { mode: 0o600, flag: "wx", signal });
      let label = "文件";
      if (type && data.length <= inline) {
        images.push({ type: "image", mimeType: `image/${type}`, data: data.toString("base64") });
        inline -= data.length;
        label = `随附图片 ${images.length}`;
      } else if (type || file.photo) label = "图片仅保存到磁盘，未附加视觉输入";
      notes.push(
        `[#${file.messageId} ${label}] ${JSON.stringify({ path, originalName: file.name, bytes: data.length })}`,
      );
    }
    signal.throwIfAborted();
    return { images, notes: notes.join("\n") };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
