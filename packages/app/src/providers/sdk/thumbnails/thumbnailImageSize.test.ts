import { afterEach, expect, test } from "bun:test";
import { renderImageThumbnails } from "./imageThumbnail";
import {
  isDecodableImageSize,
  MAX_THUMBNAIL_SOURCE_PIXELS,
  readImageSize,
} from "./thumbnailImageSize";

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const be32 = (n: number) => [
  n >>> 24,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const le16 = (n: number) => [n & 255, n >>> 8];
const le24 = (n: number) => [n & 255, (n >>> 8) & 255, n >>> 16];
const le32 = (n: number) => [...le16(n & 0xffff), ...le16(n >>> 16)];
const of = (...parts: number[][]) => Uint8Array.from(parts.flat());

function png(width: number, height: number) {
  return of(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    ascii("IHDR"),
    be32(width),
    be32(height),
  );
}

// A GIF: its screen, a colour table and a frame-control extension when
// asked, then its first frame's descriptor at `frame` [left, top, w, h].
function gif(
  screen: [number, number],
  frame: [number, number, number, number] | null,
  colours = false,
) {
  return of(
    ascii("GIF89a"),
    le16(screen[0]),
    le16(screen[1]),
    [colours ? 0x81 : 0, 0, 0],
    colours ? Array(12).fill(0) : [],
    [0x21, 0xf9, 4, 0, 0, 0, 0, 0],
    frame ? [0x2c, ...frame.flatMap(le16), 0] : [0x3b],
  );
}

function box(type: string, ...body: number[][]) {
  const content = body.flat();
  return [...be32(8 + content.length), ...ascii(type), ...content];
}

function avif(...sizes: Array<[number, number]>) {
  const ispes = sizes.map(([w, h]) =>
    box("ispe", [0, 0, 0, 0], be32(w), be32(h)),
  );
  return of(
    box("ftyp", ascii("avif"), be32(0)),
    box("meta", [0, 0, 0, 0], box("iprp", box("ipco", ...ispes))),
  );
}

test("each accepted format's header gives its size", () => {
  const cases: Array<[string, Uint8Array, number, number]> = [
    ["image/png", png(4032, 3024), 4032, 3024],
    ["image/gif", gif([320, 200], [0, 0, 320, 200]), 320, 200],
    ["image/gif", gif([320, 200], [0, 0, 320, 200], true), 320, 200],
    [
      "image/bmp",
      of(ascii("BM"), Array(12).fill(0), le32(40), le32(640), le32(-480)),
      640,
      480,
    ],
    [
      "image/bmp",
      of(
        ascii("BM"),
        Array(12).fill(0),
        le32(12),
        le16(64),
        le16(32),
        [1, 0, 24, 0],
      ),
      64,
      32,
    ],
    [
      "image/webp",
      of(
        ascii("RIFF"),
        [0, 0, 0, 0],
        ascii("WEBPVP8 "),
        [0, 0, 0, 0, 0, 0, 0],
        [0x9d, 0x01, 0x2a],
        le16(800),
        le16(600),
      ),
      800,
      600,
    ],
    [
      "image/webp",
      of(
        ascii("RIFF"),
        [0, 0, 0, 0],
        ascii("WEBPVP8L"),
        [0, 0, 0, 0],
        [0x2f],
        le32((1023 & 0x3fff) | ((767 & 0x3fff) << 14)),
      ),
      1024,
      768,
    ],
    [
      "image/webp",
      of(
        ascii("RIFF"),
        [0, 0, 0, 0],
        ascii("WEBPVP8X"),
        [0, 0, 0, 0, 0, 0, 0, 0],
        le24(1919),
        le24(1079),
      ),
      1920,
      1080,
    ],
    [
      "image/jpeg",
      // An APP0 segment, then a baseline frame header.
      of(
        [0xff, 0xd8],
        [0xff, 0xe0, 0, 4, 0, 0],
        [0xff, 0xc0, 0, 11, 8],
        [0x0b, 0xb8],
        [0x0f, 0xa0],
        [3],
      ),
      4000,
      3000,
    ],
    ["image/avif", avif([512, 512], [2048, 1536]), 2048, 1536],
  ];
  for (const [mimeType, bytes, width, height] of cases) {
    expect([mimeType, readImageSize(bytes, mimeType)]).toEqual([
      mimeType,
      { height, width },
    ]);
  }
});

test("a malformed or truncated header gives no size", () => {
  expect(readImageSize(of([0x89, 0x50]), "image/png")).toBeNull();
  // A scan before any frame header.
  expect(
    readImageSize(of([0xff, 0xd8], [0xff, 0xda, 0, 2]), "image/jpeg"),
  ).toBeNull();
  expect(
    readImageSize(of([0xff, 0xd8], [0x00, 0x00]), "image/jpeg"),
  ).toBeNull();
  expect(
    readImageSize(of(box("ftyp", ascii("avif"))), "image/avif"),
  ).toBeNull();
  expect(readImageSize(png(0, 10), "image/png")).toBeNull();
  // A GIF with no frame to draw.
  expect(readImageSize(gif([320, 200], null), "image/gif")).toBeNull();
  expect(readImageSize(png(10, 10), "image/svg+xml")).toBeNull();
});

test("a GIF's first frame counts where it reaches past the screen", () => {
  expect(readImageSize(gif([10, 10], [5, 0, 9000, 9000]), "image/gif")).toEqual(
    { height: 9000, width: 9005 },
  );
  expect(
    isDecodableImageSize(
      readImageSize(gif([10, 10], [0, 0, 9000, 9000]), "image/gif"),
    ),
  ).toBe(false);
});

test("only a known size within the pixel limit may be decoded", () => {
  expect(isDecodableImageSize({ height: 6048, width: 8064 })).toBe(true);
  expect(isDecodableImageSize({ height: 30_000, width: 30_000 })).toBe(false);
  expect(
    isDecodableImageSize({ height: 1, width: MAX_THUMBNAIL_SOURCE_PIXELS + 1 }),
  ).toBe(false);
  expect(isDecodableImageSize(null)).toBe(false);
});

const originalCreateImageBitmap = Object.getOwnPropertyDescriptor(
  globalThis,
  "createImageBitmap",
);

afterEach(() => {
  Reflect.deleteProperty(globalThis, "createImageBitmap");
  if (originalCreateImageBitmap)
    Object.defineProperty(
      globalThis,
      "createImageBitmap",
      originalCreateImageBitmap,
    );
});

test("an image whose header claims too many pixels is never decoded", async () => {
  let decoded = 0;
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: async () => {
      decoded += 1;
      throw new DOMException("not decodable here", "InvalidStateError");
    },
  });
  const draw = (bytes: Uint8Array) =>
    renderImageThumbnails({
      bytes: Uint8Array.from(bytes),
      edges: [192],
      mimeType: "image/png",
    });

  expect(await draw(png(30_000, 30_000))).toEqual({
    refused: "too-many-pixels",
  });
  expect(await draw(of([0x89, 0x50, 0x4e, 0x47]))).toEqual({
    refused: "malformed",
  });
  expect(decoded).toBe(0);
  // A size within the limit reaches the decoder.
  expect(await draw(png(4032, 3024))).toEqual({
    errorName: "InvalidStateError",
    refused: "undecodable",
  });
  expect(decoded).toBe(1);
});

test("only data the browser cannot decode is undrawable; other failures retry", async () => {
  let failure: unknown = new DOMException("cannot decode", "InvalidStateError");
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: async () => {
      throw failure;
    },
  });
  const draw = () =>
    renderImageThumbnails({
      bytes: Uint8Array.from(png(64, 64)),
      edges: [192],
      mimeType: "image/png",
    });
  expect(await draw()).toEqual({
    errorName: "InvalidStateError",
    refused: "undecodable",
  });
  // Names other engines use for data they cannot decode.
  for (const name of ["EncodingError", "NotSupportedError"]) {
    failure = new DOMException("cannot decode", name);
    expect(await draw()).toEqual({ errorName: name, refused: "undecodable" });
  }
  failure = new DOMException("no memory", "UnknownError");
  await expect(draw()).rejects.toThrow("no memory");
  failure = new RangeError("Out of memory");
  await expect(draw()).rejects.toThrow("Out of memory");
});

test("a draw cancelled before decoding never decodes", async () => {
  let decoded = 0;
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: async () => {
      decoded += 1;
      throw new DOMException("not decodable here", "InvalidStateError");
    },
  });
  const controller = new AbortController();
  controller.abort();
  expect(
    await renderImageThumbnails({
      bytes: Uint8Array.from(png(64, 64)),
      edges: [192],
      mimeType: "image/png",
      signal: controller.signal,
    }),
  ).toBeNull();
  expect(decoded).toBe(0);
});
