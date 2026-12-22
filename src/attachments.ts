import { mkdir, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type Attachment, type Telegram, TelegramError } from "./telegram";

const batchLimit = 20 * 1024 * 1024;
const visionLimit = 8 * 1024 * 1024;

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
