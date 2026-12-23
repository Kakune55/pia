import { ChannelError } from "./channel";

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

export async function downloadMedia(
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
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new ChannelError(413);
    chunks.push(chunk);
  }
  if (!size) throw new ChannelError(0);
  return Buffer.concat(chunks, size);
}
