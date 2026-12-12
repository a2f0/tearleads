import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";
import { encodeThumbnails } from "./thumbnailCanvas";
import { isDecodableImageSize, readImageSize } from "./thumbnailImageSize";

// Browsers reject undecodable image data with this name; any other failure
// (such as running short of memory) may pass on a later try.
function isUndecodable(error: unknown): boolean {
  return error instanceof DOMException && error.name === "InvalidStateError";
}

/**
 * Decodes a raster image off the main thread and draws its thumbnails.
 * Resolves null, without decoding, for an image whose header is malformed or
 * declares more pixels than a thumbnail source may have, and for bytes the
 * browser cannot decode: the file is damaged, or its format is one this
 * browser does not read.
 */
export async function renderImageThumbnails(input: {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly edges: ReadonlyArray<number>;
  readonly mimeType: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<RenderedBlobThumbnails | null> {
  if (!isDecodableImageSize(readImageSize(input.bytes, input.mimeType))) {
    return null;
  }
  // Decoding is the costly step: a cancelled draw stops before it.
  if (input.signal?.aborted) return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(
      new Blob([input.bytes], { type: input.mimeType }),
    );
  } catch (error) {
    if (isUndecodable(error)) return null;
    throw error;
  }
  try {
    return await encodeThumbnails({
      edges: input.edges,
      height: bitmap.height,
      signal: input.signal,
      source: bitmap,
      width: bitmap.width,
    });
  } finally {
    bitmap.close();
  }
}
