import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { preparePdfjs } from "../../../utils/pdfjs/pdfjsAssets";
import { encodeThumbnails, releaseCanvas } from "./thumbnailCanvas";
import { MAX_THUMBNAIL_SOURCE_PIXELS } from "./thumbnailImageSize";

// The errors pdf.js 6 raises for a file it cannot open. Anything else while
// opening (a worker or asset that failed to load) may pass on a later try.
const UNOPENABLE_PDF_ERRORS = new Set([
  "InvalidPDFException",
  "PasswordException",
]);

/** Whether a pdf.js error opening a file is the file's own fault. */
export function isUndrawablePdfError(error: unknown): boolean {
  return error instanceof Error && UNOPENABLE_PDF_ERRORS.has(error.name);
}

type PdfLoadingTask = ReturnType<typeof getDocument>;
type PdfDocument = Awaited<PdfLoadingTask["promise"]>;

/** Opens a PDF for drawing; tests pass a stand-in for pdf.js. */
export type OpenPdf = (bytes: Uint8Array<ArrayBuffer>) => {
  readonly destroy: () => Promise<void>;
  readonly promise: Promise<Pick<PdfDocument, "getPage">>;
};

const openWithPdfjs: OpenPdf = (bytes) =>
  getDocument({
    ...preparePdfjs(),
    data: bytes,
    enableXfa: false,
    // An embedded image above this is skipped rather than decoded.
    maxImageSize: MAX_THUMBNAIL_SOURCE_PIXELS,
  });

// Tearing down a document that failed or was cancelled may itself fail; the
// draw's own result or error is what the caller needs.
function destroyQuietly(task: ReturnType<OpenPdf>): Promise<void> {
  return task.destroy().catch(() => undefined);
}

/**
 * Draws the first page at `edge` onto `canvas`. A file that opened but has no
 * first page, or whose page cannot be drawn, is the file's fault: it resolves
 * false. A cancelled draw rejects.
 */
async function drawFirstPage(
  document: Pick<PdfDocument, "getPage">,
  canvas: HTMLCanvasElement,
  edge: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const page = await document.getPage(1);
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: edge / Math.max(natural.width, natural.height, 1),
    });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/**
 * Draws a PDF's first page, once at the largest edge, then scales that for
 * each thumbnail. pdf.js parses in its worker and runs no document scripts or
 * XFA forms. Resolves null for a damaged, empty, or password-protected file.
 * Rejects when aborted, when pdf.js itself failed to open, or when the browser
 * would not encode the canvas, so a later pass tries again.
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
  const canvas = window.document.createElement("canvas");
  const stop = () => void destroyQuietly(task);
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    let document: Pick<PdfDocument, "getPage">;
    try {
      document = await task.promise;
    } catch (error) {
      if (input.signal?.aborted || !isUndrawablePdfError(error)) throw error;
      return null;
    }
    const edge = Math.max(...input.edges);
    if (!(await drawFirstPage(document, canvas, edge, input.signal))) {
      return null;
    }
    return await encodeThumbnails({
      edges: input.edges,
      height: canvas.height,
      signal: input.signal,
      source: canvas,
      width: canvas.width,
    });
  } finally {
    // The page is drawn at the largest edge: free it before the next source.
    releaseCanvas(canvas);
    input.signal?.removeEventListener("abort", stop);
    await destroyQuietly(task);
  }
}
