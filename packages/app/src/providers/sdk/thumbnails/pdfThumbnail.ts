import type {
  BlobThumbnailRefusal,
  RenderedBlobThumbnails,
} from "@tearleads/client-sdk";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { preparePdfjs } from "../../../utils/pdfjs/pdfjsAssets";
import { encodeThumbnails, releaseCanvas } from "./thumbnailCanvas";
import { MAX_THUMBNAIL_SOURCE_PIXELS } from "./thumbnailImageSize";

// What pdf.js 6 unambiguously raises for a file it cannot read. Its worker
// wraps other failures (including transient worker/fetch faults as well as
// parse errors) as UnknownErrorException, which throws so the engine's bounded
// retry budget retries transient faults and settles broken files after 3 tries.
const UNREADABLE_PDF_ERRORS = new Set([
  "InvalidPDFException",
  "PasswordException",
]);
// What `getPage(1)` rejects with when the document has no pages.
const NO_PAGE = "Invalid page request.";

/**
 * Why a pdf.js error is the file's own fault, so retrying cannot help, or
 * null for anything else (a worker that failed to load, a canvas the browser
 * would not give, running short of memory while drawing), which may pass on a
 * later try.
 */
export function unreadablePdfRefusal(
  error: unknown,
): BlobThumbnailRefusal | null {
  if (!(error instanceof Error)) return null;
  if (error.message === NO_PAGE) return { refused: "no-pages" };
  if (error.name === "PasswordException")
    return { errorName: error.name, refused: "password-pdf" };
  return UNREADABLE_PDF_ERRORS.has(error.name)
    ? { errorName: error.name, refused: "unreadable-pdf" }
    : null;
}

interface PdfViewport {
  readonly height: number;
  readonly width: number;
}

/**
 * The parts of a pdf.js page the drawer uses. `render` is only ever given
 * the viewport this page's `getViewport` returned; its parameters are a
 * supertype of pdf.js's `RenderParameters`, so a real page fits.
 */
interface PdfPage {
  getViewport(params: { scale: number }): PdfViewport;
  render(params: { canvas: HTMLCanvasElement | null; viewport: PdfViewport }): {
    readonly promise: Promise<unknown>;
  };
}

/** Opens a PDF for drawing; tests pass a stand-in for pdf.js. */
export type OpenPdf = (bytes: Uint8Array<ArrayBuffer>) => {
  readonly destroy: () => Promise<void>;
  readonly promise: Promise<{ getPage(pageNumber: number): Promise<PdfPage> }>;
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

// Opens the file and draws its first page at `edge` onto `canvas`.
async function drawFirstPage(
  task: ReturnType<OpenPdf>,
  canvas: HTMLCanvasElement,
  edge: number,
): Promise<void> {
  const document = await task.promise;
  const page = await document.getPage(1);
  const natural = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({
    scale: edge / Math.max(natural.width, natural.height, 1),
  });
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, viewport }).promise;
}

/**
 * Draws a PDF's first page, once at the largest edge, then scales that for
 * each thumbnail. pdf.js parses in its worker and runs no document scripts or
 * XFA forms. Refuses a file pdf.js cannot read: damaged, empty, or
 * password-protected. Rejects when aborted, and for any other failure, so a
 * later pass tries again.
 */
export async function renderPdfThumbnails(
  input: {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly edges: ReadonlyArray<number>;
    readonly signal?: AbortSignal | undefined;
  },
  open: OpenPdf = openWithPdfjs,
): Promise<RenderedBlobThumbnails | BlobThumbnailRefusal | null> {
  // Create the canvas before opening the pdf.js task so a failed allocation
  // never leaves an un-destroyed worker task behind.
  const canvas = window.document.createElement("canvas");
  const task = open(input.bytes);
  const stop = () => void destroyQuietly(task);
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    try {
      await drawFirstPage(task, canvas, Math.max(...input.edges));
    } catch (error) {
      const refusal = input.signal?.aborted
        ? null
        : unreadablePdfRefusal(error);
      if (!refusal) throw error;
      return refusal;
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
