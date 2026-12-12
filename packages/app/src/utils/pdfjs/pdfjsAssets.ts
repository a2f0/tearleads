import { GlobalWorkerOptions, version } from "pdfjs-dist/legacy/build/pdf.mjs";

/** `getDocument` options that load pdf.js assets from the app's own origin. */
export interface PdfjsAssetOptions {
  readonly cMapPacked: true;
  readonly cMapUrl: string;
  readonly standardFontDataUrl: string;
  readonly wasmUrl: string;
}

/**
 * Points pdf.js at the worker the app serves under `/pdfjs/<version>/` and
 * returns the options that load the character maps, fonts, and image decoders
 * served beside it, so a document never fetches them from elsewhere.
 */
export function preparePdfjs(): PdfjsAssetOptions {
  const assetBase = new URL(`/pdfjs/${version}/`, window.location.href);
  GlobalWorkerOptions.workerSrc = new URL("pdf.worker.js", assetBase).href;
  return {
    cMapPacked: true,
    cMapUrl: new URL("cmaps/", assetBase).href,
    standardFontDataUrl: new URL("standard_fonts/", assetBase).href,
    wasmUrl: new URL("wasm/", assetBase).href,
  };
}
