/** What a source's leading bytes show it to be, when it is one the app draws. */
export type ThumbnailSourceKind = "image" | "pdf";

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

function isRasterImage(head: Uint8Array): boolean {
  return (
    startsWith(head, PNG) ||
    startsWith(head, JPEG) ||
    startsWith(head, GIF87) ||
    startsWith(head, GIF89) ||
    (startsWith(head, RIFF) && startsWith(head, WEBP, 8)) ||
    startsWith(head, BMP) ||
    (startsWith(head, FTYP, 4) &&
      AVIF_BRANDS.some((brand) => startsWith(head, brand, 8)))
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
 * The kind a source is by its leading bytes, or null when it is not a raster
 * image or a PDF the app draws. A sharer chooses the declared type, so this,
 * not the type, decides what reaches a decoder: SVG, HTML, and anything else
 * are never decoded, whatever they claim to be.
 */
export function sniffThumbnailSource(
  head: Uint8Array,
): ThumbnailSourceKind | null {
  if (isRasterImage(head)) return "image";
  if (isPdf(head)) return "pdf";
  return null;
}

/** The kind a normalized declared type promises, or null for another type. */
export function declaredThumbnailSourceKind(
  mimeType: string,
): ThumbnailSourceKind | null {
  if (mimeType === "application/pdf") return "pdf";
  return mimeType.startsWith("image/") ? "image" : null;
}
