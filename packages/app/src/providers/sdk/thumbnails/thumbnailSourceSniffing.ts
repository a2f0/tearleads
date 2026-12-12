/** What a source's leading bytes show it to be, when it is one the app draws. */
export type ThumbnailSourceKind = "image" | "pdf";

/** The format a source's bytes are, as the type its decoder is given. */
export interface SniffedThumbnailSource {
  readonly kind: ThumbnailSourceKind;
  readonly mimeType: string;
}

/** Enough leading bytes to tell every accepted format apart. */
export const THUMBNAIL_SNIFF_BYTES = 1024;

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0) {
  return signature.every((byte, index) => bytes[at + index] === byte);
}

function ascii(text: string): number[] {
  return [...text].map((char) => char.charCodeAt(0));
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = ascii("GIF87a");
const GIF89 = ascii("GIF89a");
const RIFF = ascii("RIFF");
const WEBP = ascii("WEBP");
const BMP = ascii("BM");
const FTYP = ascii("ftyp");
const AVIF_BRANDS = [ascii("avif"), ascii("avis")];
const PDF = ascii("%PDF-");

function rasterImageType(head: Uint8Array): string | null {
  if (startsWith(head, PNG)) return "image/png";
  if (startsWith(head, JPEG)) return "image/jpeg";
  if (startsWith(head, GIF87) || startsWith(head, GIF89)) return "image/gif";
  if (startsWith(head, RIFF) && startsWith(head, WEBP, 8)) return "image/webp";
  if (startsWith(head, BMP)) return "image/bmp";
  return isAvif(head) ? "image/avif" : null;
}

function u32be(bytes: Uint8Array, at: number): number {
  return (
    (((bytes[at] ?? 0) << 24) >>> 0) +
    ((bytes[at + 1] ?? 0) << 16) +
    ((bytes[at + 2] ?? 0) << 8) +
    (bytes[at + 3] ?? 0)
  );
}

// An AVIF's `ftyp` box names the AVIF brand as its major brand or among its
// compatible brands, after a major brand such as `mif1`. A size field of 1
// means a 64-bit size follows the type; 0 means the box runs to the end.
function isAvif(head: Uint8Array): boolean {
  if (!startsWith(head, FTYP, 4)) return false;
  const size = u32be(head, 0);
  const header = size === 1 ? 16 : 8;
  const declaredEnd =
    size === 1
      ? u32be(head, 8) * 0x100000000 + u32be(head, 12)
      : size === 0
        ? head.byteLength
        : size;
  const boxEnd = Math.min(head.byteLength, declaredEnd);
  // The major brand, then a minor version, then the compatible brands.
  const brandOffsets = [header];
  for (let at = header + 8; at + 4 <= boxEnd; at += 4) brandOffsets.push(at);
  return brandOffsets.some((at) =>
    AVIF_BRANDS.some((brand) => startsWith(head, brand, at)),
  );
}

// Readers accept a PDF header anywhere in the first kilobyte.
function isPdf(head: Uint8Array): boolean {
  const last = Math.min(head.byteLength, THUMBNAIL_SNIFF_BYTES) - PDF.length;
  for (let at = 0; at <= last; at += 1) {
    if (startsWith(head, PDF, at)) return true;
  }
  return false;
}

/**
 * What a source is by its leading bytes, or null when it is not a raster
 * image or a PDF the app draws. A sharer chooses the declared type, so this,
 * not the type, decides what reaches a decoder: SVG, HTML, and anything else
 * are never decoded, whatever they claim to be.
 */
export function sniffThumbnailSource(
  head: Uint8Array,
): SniffedThumbnailSource | null {
  const imageType = rasterImageType(head);
  if (imageType) return { kind: "image", mimeType: imageType };
  return isPdf(head) ? { kind: "pdf", mimeType: "application/pdf" } : null;
}

/** The kind a normalized declared type promises, or null for another type. */
export function declaredThumbnailSourceKind(
  mimeType: string,
): ThumbnailSourceKind | null {
  if (mimeType === "application/pdf") return "pdf";
  return mimeType.startsWith("image/") ? "image" : null;
}
