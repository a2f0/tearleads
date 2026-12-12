import type { RenderedBlobThumbnails } from "@tearleads/client-sdk";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { preparePdfjs } from "../../../utils/pdfjs/pdfjsAssets";
import { encodeThumbnails } from "./thumbnailCanvas";

// pdf.js names the errors a file causes; anything else (a worker or asset
// that failed to load) is worth trying again later.
const UNDRAWABLE_PDF_ERRORS = new Set([
  "InvalidPDFException",
  "MissingPDFException",
  "PasswordException",
  "UnexpectedResponseException",
]);

function isUndrawablePdf(error: unknown): boolean {
  return error instanceof Error && UNDRAWABLE_PDF_ERRORS.has(error.name);
}

/**
 * Draws a PDF's first page, once at the largest edge, then scales that for
 * each thumbnail. pdf.js parses in its worker and runs no document scripts or
 * XFA forms. Resolves null for a damaged or password-protected file.
 */
export async function renderPdfThumbnails(input: {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly edges: ReadonlyArray<number>;
  readonly signal?: AbortSignal | undefined;
}): Promise<RenderedBlobThumbnails | null> {
  const task = getDocument({
    ...preparePdfjs(),
    data: input.bytes,
    enableXfa: false,
  });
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
    const canvas = window.document.createElement("canvas");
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
    if (input.signal?.aborted || !isUndrawablePdf(error)) throw error;
    return null;
  } finally {
    input.signal?.removeEventListener("abort", stop);
    await task.destroy();
  }
}
