import { expect, test } from "bun:test";
import {
  blobThumbnailSourceType,
  isBlobThumbnailSourceType,
} from "./blobThumbnails";

test("a source's type is read without case, parameters, or surrounding space", () => {
  const cases: Array<[string | null, string | null]> = [
    ["image/png", "image/png"],
    ["IMAGE/PNG", "image/png"],
    ["image/jpeg; quality=90", "image/jpeg"],
    [" application/PDF ", "application/pdf"],
    // SVG is a document that can carry scripts, however its type is written.
    ["image/svg+xml", null],
    ["image/SVG+XML", null],
    ["image/svg+xml; charset=utf-8", null],
    [" Image/Svg+Xml ;x=1", null],
    ["text/plain", null],
    ["application/pdfx", null],
    ["", null],
    [null, null],
  ];
  for (const [mimeType, drawnAs] of cases) {
    expect(blobThumbnailSourceType(mimeType)).toBe(drawnAs);
    expect(isBlobThumbnailSourceType(mimeType)).toBe(drawnAs !== null);
  }
});
