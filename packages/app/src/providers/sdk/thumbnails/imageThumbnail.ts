import type {
  BlobThumbnailRefusal,
  RenderedBlobThumbnails,
} from "@tearleads/client-sdk";
import { encodeThumbnails } from "./thumbnailCanvas";
import { isDecodableImageSize, readImageSize } from "./thumbnailImageSize";

// The names browsers reject undecodable or unsupported image data with: the
// specification's `InvalidStateError`, and the `EncodingError` and
// `NotSupportedError` some engines use. Any other failure (such as running
// short of memory) may pass on a later try.
const UNDECODABLE_IMAGE_ERRORS = new Set([
  "EncodingError",
  "InvalidStateError",
  "NotSupportedError",
]);

function isUndecodable(error: unknown): error is DOMException {
  return (
    error instanceof DOMException && UNDECODABLE_IMAGE_ERRORS.has(error.name)
  );
}

/**
 * Decodes a raster image off the main thread and draws its thumbnails.
 * Refuses, without decoding, an image whose header is malformed or declares
 * more pixels than a thumbnail source may have, and refuses bytes the browser
 * cannot decode (the file is damaged, or its format is one this browser does
 * not read), naming the decoder's error.
 */
export async function renderImageThumbnails(input: {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly edges: ReadonlyArray<number>;
  readonly mimeType: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<RenderedBlobThumbnails | BlobThumbnailRefusal | null> {
  const size = readImageSize(input.bytes, input.mimeType);
  if (!size) return { refused: "malformed" };
  if (!isDecodableImageSize(size)) return { refused: "too-many-pixels" };
  // Decoding is the costly step: a cancelled draw stops before it.
  if (input.signal?.aborted) return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(
      new Blob([input.bytes], { type: input.mimeType }),
    );
  } catch (error) {
    if (isUndecodable(error))
      return { errorName: error.name, refused: "undecodable" };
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
