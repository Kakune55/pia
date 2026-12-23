export async function collect(chunks: AsyncIterable<Uint8Array>) {
  return Buffer.concat(await Array.fromAsync(chunks));
}
