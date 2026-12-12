import { expect, test } from "bun:test";
import {
  declaredThumbnailSourceKind,
  sniffThumbnailSource,
} from "./thumbnailSourceSniffing";

const ascii = (text: string) => new TextEncoder().encode(text);

function bytes(...parts: Array<string | number[]>): Uint8Array {
  const chunks = parts.map((part) =>
    typeof part === "string" ? ascii(part) : Uint8Array.from(part),
  );
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

test("raster images are recognized by their signatures", () => {
  const images: Array<[string, Uint8Array]> = [
    ["image/avif", bytes([0, 0, 0, 0x1c], "ftypavif")],
    ["image/bmp", bytes("BM", [0, 0, 0, 0])],
    ["image/gif", bytes("GIF87a")],
    ["image/gif", bytes("GIF89a")],
    ["image/jpeg", bytes([0xff, 0xd8, 0xff, 0xe0])],
    ["image/png", bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["image/webp", bytes("RIFF", [0, 0, 0, 0], "WEBP")],
  ];
  for (const [mimeType, head] of images) {
    expect(sniffThumbnailSource(head)).toEqual({ kind: "image", mimeType });
  }
});

const PDF = { kind: "pdf", mimeType: "application/pdf" } as const;

test("a PDF header counts anywhere in the first kilobyte", () => {
  expect(sniffThumbnailSource(bytes("%PDF-1.7\n"))).toEqual(PDF);
  const late = new Uint8Array(1024);
  late.set(ascii("%PDF-1.4"), 1000);
  expect(sniffThumbnailSource(late)).toEqual(PDF);
  const tooLate = new Uint8Array(2048);
  tooLate.set(ascii("%PDF-1.4"), 1500);
  expect(sniffThumbnailSource(tooLate)).toBeNull();
});

test("SVG, HTML, and other text never reach a decoder", () => {
  for (const text of [
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<?xml version="1.0"?><svg></svg>',
    "<!doctype html><html></html>",
    "RIFF....AVI ",
    "",
  ]) {
    expect([text, sniffThumbnailSource(ascii(text))]).toEqual([text, null]);
  }
});

test("a declared type promises an image, a PDF, or nothing", () => {
  expect(declaredThumbnailSourceKind("image/png")).toBe("image");
  expect(declaredThumbnailSourceKind("application/pdf")).toBe("pdf");
  expect(declaredThumbnailSourceKind("text/html")).toBeNull();
});

test("an AVIF may list its brand after another major brand", () => {
  const ftyp = (...brands: string[]) =>
    bytes(
      [0, 0, 0, 8 + 4 * brands.length + 4],
      "ftyp",
      brands[0] ?? "",
      [0, 0, 0, 0],
      brands.slice(1).join(""),
    );
  expect(sniffThumbnailSource(ftyp("mif1", "miaf", "avif"))).toEqual({
    kind: "image",
    mimeType: "image/avif",
  });
  // HEIC shares the container but is not a format the app decodes.
  expect(sniffThumbnailSource(ftyp("mif1", "heic"))).toBeNull();
});

test("an AVIF's ftyp box may give a 64-bit size or run to the end", () => {
  const avif = { kind: "image", mimeType: "image/avif" } as const;
  // Size 1: the 64-bit size follows the type, then the brands.
  expect(
    sniffThumbnailSource(
      bytes(
        [0, 0, 0, 1],
        "ftyp",
        [0, 0, 0, 0, 0, 0, 0, 28],
        "mif1",
        [0, 0, 0, 0],
        "avif",
      ),
    ),
  ).toEqual(avif);
  // Size 0: the box runs to the end of the file.
  expect(
    sniffThumbnailSource(
      bytes([0, 0, 0, 0], "ftyp", "mif1", [0, 0, 0, 0], "avif"),
    ),
  ).toEqual(avif);
});
