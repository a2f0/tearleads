import type { BlobByteSource, BlobBytes, BlobStore } from "./blobContracts";

/**
 * The sizes every thumbnail comes in, by the length of the image's longest
 * edge in pixels: `small` for list rows, grid tiles, and avatars in a list;
 * `large` for attachment cards and a document's own avatar.
 */
export const BLOB_THUMBNAIL_EDGES = { small: 192, large: 640 } as const;

export type BlobThumbnailSize = keyof typeof BLOB_THUMBNAIL_EDGES;

export const BLOB_THUMBNAIL_SIZES: ReadonlyArray<BlobThumbnailSize> = [
  "small",
  "large",
];

/** A renderer reads its whole source into memory, so larger ones are skipped. */
export const BLOB_THUMBNAIL_MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/**
 * The type a source is drawn as, or null when it gets no thumbnail. Images get
 * one (the image itself) and PDFs (their first page). SVG does not: it is a
 * document that can carry scripts and references, not pixels. A sharer
 * chooses the type, so it is read as MIME types are compared: without case,
 * parameters, or surrounding space.
 */
export function blobThumbnailSourceType(
  mimeType: string | null,
): string | null {
  const essence = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (essence === "application/pdf") return essence;
  return essence.startsWith("image/") && essence !== "image/svg+xml"
    ? essence
    : null;
}

/** Whether a source of this type gets thumbnails. */
export function isBlobThumbnailSourceType(mimeType: string | null): boolean {
  return blobThumbnailSourceType(mimeType) !== null;
}

/**
 * The identity's thumbnail namespace sits beside its blob namespace, so
 * clearing the cache removes one directory and leaves attachments alone.
 */
export function blobThumbnailNamespace(identityNamespace: string): string {
  return `${identityNamespace}.thumbnails`;
}

/** A thumbnail's key in the thumbnail namespace: its source's key and size. */
export function blobThumbnailStorageKey(
  sourceStorageKey: string,
  size: BlobThumbnailSize,
): string {
  return `${sourceStorageKey}@${size}`;
}

export interface BlobThumbnailRenderRequest {
  /** The longest edge of each image to draw, in pixels. */
  readonly edges: ReadonlyArray<number>;
  readonly mimeType: string;
  /** The source's plaintext. */
  readonly source: BlobByteSource;
  /**
   * Aborted once the drawing is no longer wanted: the setting was turned off,
   * the database changed, or the client was disposed. A renderer may stop and
   * reject; what it returns after that is discarded.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface RenderedBlobThumbnails {
  /** One encoded image per requested edge, in request order. */
  readonly images: ReadonlyArray<BlobBytes>;
  /** The encoding every image shares, such as `image/webp`. */
  readonly mimeType: string;
}

/**
 * Host port that draws thumbnails: an image scaled down, or a PDF's first
 * page. Resolves null when the source cannot be drawn (an unsupported or
 * damaged file); rejects only for a failure worth trying again later.
 *
 * Sources include attachments other people shared, drawn before anyone opens
 * them, so a host draws them as untrusted input: off the main thread where it
 * can, and with any active content off (for PDFs, no script evaluation).
 */
export interface BlobThumbnailRenderer {
  render(
    request: BlobThumbnailRenderRequest,
  ): Promise<RenderedBlobThumbnails | null>;
}

/** What a workflow needs to draw, store, and announce a source's thumbnails. */
export interface BlobThumbnailRuntime {
  /** The device setting: nothing is drawn while it is off. */
  readonly isEnabled: () => boolean;
  /** Tells readers a source's thumbnails were written or removed. */
  readonly notifyChanged: (storageKey: string) => void;
  /** Null when the host draws no thumbnails. */
  readonly renderer: BlobThumbnailRenderer | null;
  /**
   * Aborted when the open database or the setting changes, or the client is
   * disposed. Work queued before then reads it to stop.
   */
  readonly scopeSignal: () => AbortSignal;
  /** The identity's thumbnail namespace, bound to the current session. */
  readonly store: BlobStore;
}
