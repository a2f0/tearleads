import { expect, test } from "bun:test";
import { decodeTextPreview } from "../TextPreview";
import { getFilePreviewKind } from "./filePreviewKind";

test.each([
  ["image/png", "image"],
  ["image/svg+xml; charset=utf-8", "image"],
  ["audio/wav", "audio"],
  ["Video/MP4", "video"],
  ["Application/PDF; version=1.7", "pdf"],
  ["text/x-python", "text"],
  ["application/json; charset=utf-8", "text"],
  ["application/xml", "text"],
  ["application/zip", null],
  ["application/octet-stream", null],
  ["", null],
  [null, null],
] as const)("%s previews as %s", (mimeType, kind) => {
  expect(getFilePreviewKind(mimeType)).toBe(kind);
});

test("a long text is cut to its first 64 KiB and says so", () => {
  const limit = 64 * 1024;
  expect(decodeTextPreview(new Uint8Array(limit).fill(97))).toEqual({
    text: "a".repeat(limit),
    truncated: false,
  });
  expect(decodeTextPreview(new Uint8Array(limit + 1).fill(97))).toEqual({
    text: "a".repeat(limit),
    truncated: true,
  });
});
