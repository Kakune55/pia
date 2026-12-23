import { parentPort } from "node:worker_threads";
import { crop, PhotonImage } from "@silvia-odwyer/photon-node";

// Photon is already used by Pi. Isolate synchronous WASM work and release its
// linear memory when this request ends.
parentPort?.once("message", async ({ data, region }) => {
  try {
    // Match the orientation of the JPEG preview before applying coordinates.
    const image = new Bun.Image(data, { maxPixels: 16_000_000 });
    const bytes = (await image.metadata()).format === "jpeg" ? await image.png().bytes() : data;
    const source = PhotonImage.new_from_byteslice(bytes);
    const { x, y, width, height } = region;
    if (x + width > source.get_width() || y + height > source.get_height()) throw Error();
    const result = crop(source, x, y, x + width, y + height);
    parentPort?.postMessage(result.get_bytes());
  } catch {
    parentPort?.postMessage(null);
  }
});
