import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { ChannelError } from "./channel";

import { MiB, requireSpace } from "./resources";

// Wait for the destination before reusing the buffer. Check the same open inode
// before and after reading, including when verifying a queued snapshot.
export async function fileDigest(
  path: string,
  signal?: AbortSignal,
  copy?: { output: FileHandle; dir: string; maxMiB: number; reserveMiB: number },
) {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const limit = copy?.maxMiB ?? 100;
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit * MiB)
      throw Error(`仅可发送不超过 ${limit} MiB 的非空普通文件，不允许硬链接。`);
    if (copy) await requireSpace(copy.dir, stat.size, copy.reserveMiB);
    const output = copy?.output;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 128 * 1024));
    let pos = 0;
    while (pos < stat.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, stat.size - pos), pos);
      if (!bytesRead) throw Error("文件读取中断。");
      hash.update(buf.subarray(0, bytesRead));
      if (output) {
        let start = 0;
        while (start < bytesRead) {
          const { bytesWritten } = await output.write(buf, start, bytesRead - start, pos + start);
          if (!bytesWritten) throw Error("快照写入中断。");
          start += bytesWritten;
        }
      }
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
    return hash.digest("hex");
  } finally {
    await file.close();
  }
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
