/**
 * The most pixels a thumbnail source may decode to: about 256 MB as RGBA.
 * That covers phone and camera photos (a 48-megapixel photo is 8064 by 6048)
 * while refusing a small file whose header claims an enormous image, which
 * would exhaust the tab's memory on every launch's backfill.
 */
export const MAX_THUMBNAIL_SOURCE_PIXELS = 64 * 1024 * 1024;

export interface ImageSize {
  readonly height: number;
  readonly width: number;
}

function u16be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

function u16le(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u24le(bytes: Uint8Array, at: number): number {
  return u16le(bytes, at) | ((bytes[at + 2] ?? 0) << 16);
}

function u32be(bytes: Uint8Array, at: number): number {
  return u16be(bytes, at) * 0x10000 + u16be(bytes, at + 2);
}

function i32le(bytes: Uint8Array, at: number): number {
  return u16le(bytes, at) | (u16le(bytes, at + 2) << 16);
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + 4));
}

function sized(width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { height, width } : null;
}

function pngSize(bytes: Uint8Array): ImageSize | null {
  return fourcc(bytes, 12) === "IHDR"
    ? sized(u32be(bytes, 16), u32be(bytes, 20))
    : null;
}

const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;

// Skips a GIF extension's data sub-blocks, each led by its length, up to the
// empty one that ends them; `at` is the first sub-block's length byte.
function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let at = start;
  while (at < bytes.byteLength && bytes[at] !== 0) at += (bytes[at] ?? 0) + 1;
  return at + 1;
}

// A GIF declares a screen size, and its first frame, which is what a decoder
// draws, its own offset and size, which may reach past the screen. Both bound
// the decode, so the larger extent of each counts.
function gifSize(bytes: Uint8Array): ImageSize | null {
  const packed = bytes[10] ?? 0;
  let at = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);
  while (bytes[at] === GIF_EXTENSION) at = skipGifSubBlocks(bytes, at + 2);
  if (bytes[at] !== GIF_IMAGE || at + 9 > bytes.byteLength) return null;
  return sized(
    Math.max(u16le(bytes, 6), u16le(bytes, at + 1) + u16le(bytes, at + 5)),
    Math.max(u16le(bytes, 8), u16le(bytes, at + 3) + u16le(bytes, at + 7)),
  );
}

function bmpSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.byteLength < 26) return null;
  // The OS/2 core header stores 16-bit sizes; every later header 32-bit ones,
  // with a negative height for a top-down bitmap.
  if (i32le(bytes, 14) === 12) return sized(u16le(bytes, 18), u16le(bytes, 20));
  return sized(Math.abs(i32le(bytes, 18)), Math.abs(i32le(bytes, 22)));
}

function webpSize(bytes: Uint8Array): ImageSize | null {
  switch (fourcc(bytes, 12)) {
    case "VP8 ":
      return bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a
        ? sized(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff)
        : null;
    case "VP8L": {
      if (bytes[20] !== 0x2f || bytes.byteLength < 25) return null;
      const bits = i32le(bytes, 21) >>> 0;
      return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    case "VP8X":
      return bytes.byteLength < 30
        ? null
        : sized(u24le(bytes, 24) + 1, u24le(bytes, 27) + 1);
    default:
      return null;
  }
}

// Start-of-frame markers carry the size; DHT, JPG, and DAC share the range.
function isStartOfFrame(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

// Markers that stand alone, with no length or payload after them.
function isStandalone(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

/** One step of the marker walk: where the next marker is, or the outcome. */
type JpegStep = { readonly next: number } | { readonly size: ImageSize | null };

function jpegStep(bytes: Uint8Array, at: number): JpegStep {
  if (bytes[at] !== 0xff) return { size: null };
  const marker = bytes[at + 1] ?? 0;
  // A fill byte before the marker.
  if (marker === 0xff) return { next: at + 1 };
  if (isStandalone(marker)) return { next: at + 2 };
  // A scan or the end before any frame header: nothing says how big it is.
  if (marker === 0xda || marker === 0xd9) return { size: null };
  if (!isStartOfFrame(marker)) return { next: at + 2 + u16be(bytes, at + 2) };
  return {
    size:
      at + 9 <= bytes.byteLength
        ? sized(u16be(bytes, at + 7), u16be(bytes, at + 5))
        : null,
  };
}

function jpegSize(bytes: Uint8Array): ImageSize | null {
  let at = 2;
  while (at + 4 <= bytes.byteLength) {
    const step = jpegStep(bytes, at);
    if ("size" in step) return step.size;
    at = step.next;
  }
  return null;
}

interface Box {
  readonly end: number;
  readonly start: number;
  readonly type: string;
}

function* boxes(bytes: Uint8Array, start: number, end: number): Generator<Box> {
  let at = start;
  while (at + 8 <= end) {
    let size = u32be(bytes, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = u32be(bytes, at + 8) * 0x100000000 + u32be(bytes, at + 12);
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return;
    yield { end: at + size, start: at + header, type: fourcc(bytes, at + 4) };
    at += size;
  }
}

function child(bytes: Uint8Array, parent: Box, type: string): Box | null {
  for (const box of boxes(bytes, parent.start, parent.end))
    if (box.type === type) return box;
  return null;
}

// AVIF keeps each image item's size in an `ispe` property. Grid tiles, alpha
// planes, and the primary image each have one, so the largest stands for all.
function avifSize(bytes: Uint8Array): ImageSize | null {
  const file: Box = { end: bytes.byteLength, start: 0, type: "" };
  const meta = child(bytes, file, "meta");
  // `meta` is a full box: a version and flags precede its children.
  const iprp = meta && child(bytes, { ...meta, start: meta.start + 4 }, "iprp");
  const ipco = iprp && child(bytes, iprp, "ipco");
  if (!ipco) return null;
  let largest: ImageSize | null = null;
  for (const box of boxes(bytes, ipco.start, ipco.end)) {
    if (box.type !== "ispe" || box.start + 12 > box.end) continue;
    const size = sized(
      u32be(bytes, box.start + 4),
      u32be(bytes, box.start + 8),
    );
    if (
      size &&
      size.width * size.height > (largest ? largest.width * largest.height : 0)
    )
      largest = size;
  }
  return largest;
}

/**
 * The size a raster image's header declares, read without decoding it, or
 * null when the header is missing or malformed.
 */
export function readImageSize(
  bytes: Uint8Array,
  mimeType: string,
): ImageSize | null {
  switch (mimeType) {
    case "image/png":
      return pngSize(bytes);
    case "image/gif":
      return gifSize(bytes);
    case "image/bmp":
      return bmpSize(bytes);
    case "image/webp":
      return webpSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/avif":
      return avifSize(bytes);
    default:
      return null;
  }
}

/** Whether an image of this size may be decoded for a thumbnail. */
export function isDecodableImageSize(size: ImageSize | null): boolean {
  return (
    size !== null && size.width * size.height <= MAX_THUMBNAIL_SOURCE_PIXELS
  );
}
