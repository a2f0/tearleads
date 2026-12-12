import { expect, test } from "bun:test";
import {
  type BlobThumbnailRefusal,
  blobThumbnailSourceType,
  isBlobThumbnailSourceType,
  reportedThumbnailRefusal,
  reportedThumbnailSourceType,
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

test("a draw names only well-known source types", () => {
  const cases: Array<[string | null, string]> = [
    ["image/png", "image/png"],
    ["IMAGE/JPEG; q=1", "image/jpeg"],
    ["application/pdf", "application/pdf"],
    ["image/heic", "image/heic"],
    // After `image/` the sharer writes what they like: never repeated.
    ["image/x-quarterly-results", "image/other"],
    ["image/svg+xml", "other"],
    ["text/plain", "other"],
    [null, "other"],
  ];
  for (const [mimeType, reported] of cases)
    expect(reportedThumbnailSourceType(mimeType)).toBe(reported);
});

test("a host's refusal is reported only in the reviewed vocabulary", () => {
  expect(
    reportedThumbnailRefusal({
      errorName: "EncodingError",
      refused: "undecodable",
    }),
  ).toEqual({ errorName: "EncodingError", reason: "undecodable" });
  // A host the compiler did not check can send anything.
  const unchecked: unknown = {
    errorName: "Error: /Users/someone/Taxes 2026.pdf",
    refused: "the user's file is called Taxes 2026",
  };
  const refusal = unchecked as BlobThumbnailRefusal;
  expect(reportedThumbnailRefusal(refusal)).toEqual({
    errorName: null,
    reason: "unspecified",
  });
  expect(reportedThumbnailRefusal({ refused: "no-pages" })).toEqual({
    errorName: null,
    reason: "no-pages",
  });
});
