import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { preparePdfjs } from "../../../utils/pdfjs/pdfjsAssets";
import { encodeThumbnails, releaseCanvas } from "./thumbnailCanvas";
import { MAX_THUMBNAIL_SOURCE_PIXELS } from "./thumbnailImageSize";

// pdf.js names the errors a file causes; anything else (a worker or asset
// that failed to load) is worth trying again later.
const UNDRAWABLE_PDF_ERRORS = new Set([
  "InvalidPDFException",
  "MissingPDFException",
  "PasswordException",
  "UnexpectedResponseException",
]);

/** Whether a pdf.js error is the file's own fault, so retrying cannot help. */
export function isUndrawablePdfError(error: unknown): boolean {
  return error instanceof Error && UNDRAWABLE_PDF_ERRORS.has(error.name);
}

type PdfLoadingTask = ReturnType<typeof getDocument>;

/** Opens a PDF for drawing; tests pass a stand-in for pdf.js. */
export type OpenPdf = (
  bytes: Uint8Array<ArrayBuffer>,
) => Pick<PdfLoadingTask, "destroy" | "promise">;

const openWithPdfjs: OpenPdf = (bytes) =>
  getDocument({
    ...preparePdfjs(),
    data: bytes,
    enableXfa: false,
    // An embedded image above this is skipped rather than decoded.
    maxImageSize: MAX_THUMBNAIL_SOURCE_PIXELS,
  });

/**
 * Draws a PDF's first page, once at the largest edge, then scales that for
 * each thumbnail. pdf.js parses in its worker and runs no document scripts or
 * XFA forms. Resolves null for a damaged or password-protected file; rejects
 * when aborted or when pdf.js itself failed, so a later pass tries again.
 */
export async function renderPdfThumbnails(
  input: {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly edges: ReadonlyArray<number>;
    readonly signal?: AbortSignal | undefined;
  },
  open: OpenPdf = openWithPdfjs,
): Promise<RenderedBlobThumbnails | null> {
  const task = open(input.bytes);
  let canvas: HTMLCanvasElement | null = null;
  const stop = () => void task.destroy();
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    const document = await task.promise;
    const page = await document.getPage(1);
    const natural = page.getViewport({ scale: 1 });
    const largest = Math.max(...input.edges);
    const viewport = page.getViewport({
      scale: largest / Math.max(natural.width, natural.height, 1),
    });
    canvas = window.document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return await encodeThumbnails({
      edges: input.edges,
      height: canvas.height,
      signal: input.signal,
      source: canvas,
      width: canvas.width,
    });
  } catch (error) {
    if (input.signal?.aborted || !isUndrawablePdfError(error)) throw error;
    return null;
  } finally {
    // The page is drawn at the largest edge: free it before the next source.
    if (canvas) releaseCanvas(canvas);
    input.signal?.removeEventListener("abort", stop);
    await task.destroy();
  }
}
