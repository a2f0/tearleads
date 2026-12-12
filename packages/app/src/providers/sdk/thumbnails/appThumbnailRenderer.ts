import {
  type BlobThumbnailRefusal,
  type BlobThumbnailRenderer,
  type BlobThumbnailRenderRequest,
  type RenderedBlobThumbnails,
  readBlobByteSource,
} from "@tearleads/client-sdk";
import { renderImageThumbnails } from "./imageThumbnail";
import {
  declaredThumbnailSourceKind,
  sniffThumbnailSource,
  THUMBNAIL_SNIFF_BYTES,
  type ThumbnailSourceKind,
} from "./thumbnailSourceSniffing";

interface ThumbnailDrawInput {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly edges: ReadonlyArray<number>;
  /** The format the bytes were sniffed as, never the sharer's declared type. */
  readonly mimeType: string;
  readonly signal?: AbortSignal | undefined;
}

/** Draws one kind of source; the PDF drawer loads pdf.js on first use. */
export type ThumbnailDrawers = Record<
  ThumbnailSourceKind,
  (
    input: ThumbnailDrawInput,
  ) => Promise<RenderedBlobThumbnails | BlobThumbnailRefusal | null>
>;

const browserDrawers: ThumbnailDrawers = {
  image: renderImageThumbnails,
  pdf: async (input) =>
    (await import("./pdfThumbnail")).renderPdfThumbnails(input),
};

async function render(
  drawers: ThumbnailDrawers,
  { edges, mimeType, signal, source }: BlobThumbnailRenderRequest,
): Promise<RenderedBlobThumbnails | BlobThumbnailRefusal | null> {
  // The declared type is the sharer's claim: the leading bytes must agree with
  // it before anything decodes them.
  const head = await source.read(
    0,
    Math.min(source.byteLength, THUMBNAIL_SNIFF_BYTES),
  );
  const sniffed = sniffThumbnailSource(head);
  if (!sniffed || sniffed.kind !== declaredThumbnailSourceKind(mimeType)) {
    return { refused: "mismatched-type" };
  }
  // The whole source can be large: a cancelled request stops before reading it.
  if (signal?.aborted) return null;
  const bytes = await readBlobByteSource(source);
  if (signal?.aborted) return null;
  return drawers[sniffed.kind]({
    bytes,
    edges,
    mimeType: sniffed.mimeType,
    signal,
  });
}

/**
 * The app's thumbnail renderer: raster images through the browser's decoder,
 * PDFs' first pages through pdf.js. Undefined where the page cannot decode
 * images or draw on a canvas, so that host draws none.
 */
export function createAppThumbnailRenderer(
  drawers: ThumbnailDrawers = browserDrawers,
): BlobThumbnailRenderer | undefined {
  if (
    drawers === browserDrawers &&
    (typeof document === "undefined" ||
      typeof globalThis.createImageBitmap !== "function")
  ) {
    return undefined;
  }
  return { render: (request) => render(drawers, request) };
}
