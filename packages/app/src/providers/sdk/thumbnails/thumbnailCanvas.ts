import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";

/** The encoding thumbnails ask for; a browser without it answers with PNG. */
const THUMBNAIL_ENCODING = "image/webp";
const THUMBNAIL_QUALITY = 0.82;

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

function encodeCanvas(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) =>
    canvas.toBlob(resolve, THUMBNAIL_ENCODING, THUMBNAIL_QUALITY),
  );
}

/**
 * Draws `source` once per edge, scaled to fit, and encodes each. Resolves null
 * when the browser cannot encode them, or encodes them differently, since one
 * record holds one encoding for every size.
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
    if (!context) return null;
    context.imageSmoothingQuality = "high";
    context.drawImage(input.source, 0, 0, size.width, size.height);
    const blob = await encodeCanvas(canvas);
    if (!blob) return null;
    encodings.add(blob.type);
    images.push(new Uint8Array(await blob.arrayBuffer()));
  }
  const [mimeType] = encodings;
  return encodings.size === 1 && mimeType ? { images, mimeType } : null;
}
