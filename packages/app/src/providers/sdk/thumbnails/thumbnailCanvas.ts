import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";

/** The encoding thumbnails ask for; a browser without it answers with PNG. */
const THUMBNAIL_ENCODING = "image/webp";
const THUMBNAIL_QUALITY = 0.82;

/** Frees a canvas's pixels now rather than when it is collected. */
export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** A size that fits `edge` on its longest side, never larger than the source. */
export function scaledThumbnailSize(
  width: number,
  height: number,
  edge: number,
): { readonly height: number; readonly width: number } {
  const scale = Math.min(1, edge / Math.max(width, height, 1));
  return {
    height: Math.max(1, Math.round(height * scale)),
    width: Math.max(1, Math.round(width * scale)),
  };
}

/**
 * A failure the browser, not the file, caused. Its name says which, since a
 * log line gives only an error's name, never its message.
 */
function canvasError(
  name:
    | "ThumbnailCanvasUnavailable"
    | "ThumbnailCanvasNotEncoded"
    | "ThumbnailEncodingsDiffer",
  message: string,
): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function encodeCanvas(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) =>
    canvas.toBlob(resolve, THUMBNAIL_ENCODING, THUMBNAIL_QUALITY),
  );
}

/**
 * Draws `source` once per edge, scaled to fit, and encodes each. Resolves null
 * only when cancelled. A canvas the browser would not give or encode, or sizes
 * it encoded differently (one record holds one encoding for every size),
 * throw instead: the browser, not the file, is at fault, and a throw leaves
 * no record, so a later pass tries again.
 */
export async function encodeThumbnails(input: {
  readonly edges: ReadonlyArray<number>;
  readonly height: number;
  readonly signal?: AbortSignal | undefined;
  readonly source: CanvasImageSource;
  readonly width: number;
}): Promise<RenderedBlobThumbnails | null> {
  const images: Uint8Array<ArrayBuffer>[] = [];
  const encodings = new Set<string>();
  for (const edge of input.edges) {
    if (input.signal?.aborted) return null;
    const size = scaledThumbnailSize(input.width, input.height, edge);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context)
      throw canvasError(
        "ThumbnailCanvasUnavailable",
        "No 2D canvas for a thumbnail.",
      );
    context.imageSmoothingQuality = "high";
    context.drawImage(input.source, 0, 0, size.width, size.height);
    const blob = await encodeCanvas(canvas);
    releaseCanvas(canvas);
    if (!blob)
      throw canvasError(
        "ThumbnailCanvasNotEncoded",
        "A thumbnail canvas could not be encoded.",
      );
    encodings.add(blob.type);
    images.push(new Uint8Array(await blob.arrayBuffer()));
  }
  const [mimeType] = encodings;
  if (encodings.size !== 1 || !mimeType)
    throw canvasError(
      "ThumbnailEncodingsDiffer",
      "Thumbnail sizes were encoded differently.",
    );
  return { images, mimeType };
}
