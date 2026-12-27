import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { ChannelError } from "./channel";

import { MiB, requireSpace } from "./resources";

// Read exactly the initial length, then recheck the same open inode. Never
// follow a link or read indefinitely if another process appends to the file.
async function readStable(
  path: string,
  limit: number,
  signal: AbortSignal | undefined,
  consume: (chunk: Buffer, pos: number, size: number) => void | Promise<void>,
  copy?: { dir: string; reserveMiB: number },
) {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit)
      throw Error(`仅可发送不超过 ${limit / MiB} MiB 的非空普通文件，不允许硬链接。`);
    if (copy) await requireSpace(copy.dir, stat.size, copy.reserveMiB);
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 128 * 1024));
    let pos = 0;
    while (pos < stat.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, stat.size - pos), pos);
      if (!bytesRead) throw Error("文件读取中断。");
      await consume(buf.subarray(0, bytesRead), pos, stat.size);
      pos += bytesRead;
    }
    const after = await file.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs ||
      after.nlink !== 1
    )
      throw Error("文件仍在变化，请稍后再试。");
    signal?.throwIfAborted();
  } finally {
    await file.close();
  }
}

export async function fileDigest(
  path: string,
  signal?: AbortSignal,
  copy?: { output: FileHandle; dir: string; maxMiB: number; reserveMiB: number },
) {
  const hash = createHash("sha256");
  await readStable(
    path,
    (copy?.maxMiB ?? 100) * MiB,
    signal,
    async (chunk, pos) => {
      hash.update(chunk);
      if (!copy) return;
      let start = 0;
      while (start < chunk.length) {
        const { bytesWritten } = await copy.output.write(
          chunk,
          start,
          chunk.length - start,
          pos + start,
        );
        if (!bytesWritten) throw Error("快照写入中断。");
        start += bytesWritten;
      }
    },
    copy,
  );
  return hash.digest("hex");
}

export async function readAttachment(path: string, limit: number, signal?: AbortSignal) {
  let content: Buffer | undefined;
  await readStable(path, limit, signal, (chunk, pos, size) => {
    content ??= Buffer.allocUnsafe(size);
    chunk.copy(content, pos);
  });
  if (!content) throw Error("附件为空。");
  return content;
}

export type MediaRequest = (url: string, init: RequestInit) => Promise<Response>;

// CDN requests never carry bot credentials or follow redirects.
export function mediaUrl(raw: string, hosts: string[]) {
  const url = URL.parse(raw.startsWith("//") ? `https:${raw}` : raw);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))
  )
    throw new ChannelError(400);
  return url.href;
}

export async function* downloadMedia(
  request: MediaRequest,
  url: string,
  limit: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const res = await request(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
  }).catch(() => {
    throw new ChannelError(0);
  });
  if (!res.ok || !res.body) throw new ChannelError(res.status);
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body.cancel();
    throw new ChannelError(413);
  }
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new ChannelError(413);
    yield chunk;
  }
  if (!size) throw new ChannelError(0);
}
