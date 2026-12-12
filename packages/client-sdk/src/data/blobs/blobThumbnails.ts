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
 * Why a renderer declined a source. Trying again cannot help, so the source
 * is recorded as unrenderable.
 */
export type BlobThumbnailRefusalReason =
  /** Its leading bytes are not the format its type declares. */
  | "mismatched-type"
  /** Its image header is missing or malformed. */
  | "malformed"
  /** Its header declares more pixels than a thumbnail source may decode to. */
  | "too-many-pixels"
  /** The image decoder rejected it: damaged, or a format it does not read. */
  | "undecodable"
  /** The PDF reader could not read it. */
  | "unreadable-pdf"
  /** The PDF is password-protected. */
  | "password-pdf"
  /** The PDF has no first page. */
  | "no-pages";

export interface BlobThumbnailRefusal {
  readonly refused: BlobThumbnailRefusalReason;
  /** The decoder's error name, such as `EncodingError`, when one refused it. */
  readonly errorName?: string | undefined;
}

// Every reason, so one from a host the compiler did not check (plain
// JavaScript, or an older build) can be told apart.
const REFUSAL_REASONS: Record<BlobThumbnailRefusalReason, true> = {
  malformed: true,
  "mismatched-type": true,
  "no-pages": true,
  "password-pdf": true,
  "too-many-pixels": true,
  undecodable: true,
  "unreadable-pdf": true,
};
const BARE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;

/** Whether an error name is a bare identifier, safe to repeat in a log line. */
function isBareErrorName(name: unknown): name is string {
  return typeof name === "string" && BARE_ERROR_NAME.test(name);
}

/**
 * What a thumbnail log line says was thrown: its name, never its message (a
 * decoder's or pdf.js's text can quote the file, and SQLite's or the blob
 * store's can name a storage key). A name that is not a bare identifier, or a
 * thrown value that is not an `Error`, reads `Error`.
 */
export function reportedErrorName(error: unknown): string {
  return error instanceof Error && isBareErrorName(error.name)
    ? error.name
    : "Error";
}

/**
 * A renderer's refusal as a draw reports it. An unknown reason reads
 * `unspecified`, and an error name that is not a bare identifier is dropped,
 * so a host cannot put its own text in a line.
 */
export function reportedThumbnailRefusal(refusal: BlobThumbnailRefusal): {
  readonly errorName: string | null;
  readonly reason: ThumbnailNotDrawnReason;
} {
  const reason: unknown = refusal.refused;
  const { errorName } = refusal;
  return {
    errorName: isBareErrorName(errorName) ? errorName : null,
    reason:
      typeof reason === "string" && Object.hasOwn(REFUSAL_REASONS, reason)
        ? refusal.refused
        : "unspecified",
  };
}

/**
 * Host port that draws thumbnails: an image scaled down, or a PDF's first
 * page. Resolves a refusal, saying why, when the source cannot be drawn (an
 * unsupported or damaged file), or null when it gives no reason; rejects only
 * for a failure worth trying again later.
 *
 * Sources include attachments other people shared, drawn before anyone opens
 * them, so a host draws them as untrusted input: off the main thread where it
 * can, and with any active content off (for PDFs, no script evaluation).
 * A failed `source.read` must reject the render: refusing instead would record
 * a source that could not be read as unrenderable, and it would never be
 * tried again.
 */
export interface BlobThumbnailRenderer {
  render(
    request: BlobThumbnailRenderRequest,
  ): Promise<RenderedBlobThumbnails | BlobThumbnailRefusal | null>;
}

/** What started a draw: a committed upload or download, or a backfill pass. */
export type ThumbnailDrawTrigger = "commit" | "backfill";

/** Where a failed draw stopped: reading the source, drawing, or storing. */
export type ThumbnailDrawStage = "read" | "render" | "store";

/**
 * Why a source was not drawn, without failing: the renderer's refusal, a
 * source over `BLOB_THUMBNAIL_MAX_SOURCE_BYTES` (`too-large`), images the
 * SDK could not use (`unusable`), or a renderer that gave no reason.
 */
export type ThumbnailNotDrawnReason =
  | BlobThumbnailRefusalReason
  | "too-large"
  | "unusable"
  | "unspecified";

/** What every draw reports, whatever its outcome. */
export interface ThumbnailDrawFacts {
  /**
   * The source's type, from a fixed list (`image/other` for the rest), never
   * the sharer's own text or the attachment's name.
   */
  readonly sourceType: string;
  /** The source's size, or null when it could not be opened. */
  readonly sourceBytes: number | null;
  /** From the start of the draw to its outcome. */
  readonly elapsedMs: number;
}

/** One draw's outcome and timings, as the workflow measured it. */
export type ThumbnailDrawMeasurement = ThumbnailDrawFacts &
  (
    | {
        readonly outcome: "drawn";
        readonly renderMs: number;
        readonly storeMs: number;
        /** Every size's bytes together. */
        readonly thumbnailBytes: number;
        readonly thumbnailType: string;
      }
    | {
        readonly outcome: "refused";
        readonly reason: ThumbnailNotDrawnReason;
        readonly errorName: string | null;
      }
    | {
        readonly outcome: "failed";
        readonly stage: ThumbnailDrawStage;
        /** What was thrown; a later pass tries the source again. */
        readonly error: unknown;
      }
  );

/** One attempted draw, as `Thumbnails.subscribeDraws` announces it. */
export type ThumbnailDraw = ThumbnailDrawMeasurement & {
  readonly trigger: ThumbnailDrawTrigger;
};

/** Collects a run's draws: `finish` once no more are coming. */
export interface ThumbnailDrawRun {
  readonly record: (draw: ThumbnailDrawMeasurement) => void;
  readonly finish: () => void;
}

// The types a draw reports by name; any other image type is `image/other`.
// Diagnostics keeps the same list (packages/diagnostics/src/client/
// thumbnailFailure.ts): a type added here is reported as `image/other` there
// until it is added too.
const REPORTED_SOURCE_TYPES = new Set([
  "application/pdf",
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/tiff",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/x-icon",
]);

/**
 * A source's type as a draw reports it. The sharer chooses the type, and
 * after `image/` it is free text, so only well-known types keep their name.
 */
export function reportedThumbnailSourceType(mimeType: string | null): string {
  const type = blobThumbnailSourceType(mimeType);
  if (type === null) return "other";
  return REPORTED_SOURCE_TYPES.has(type) ? type : "image/other";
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
  /**
   * Starts a run of draws (a backfill pass, or the draws queued by commits
   * until that queue empties), which logs and announces each one.
   */
  readonly startDraws: (trigger: ThumbnailDrawTrigger) => ThumbnailDrawRun;
  /** The identity's thumbnail namespace, bound to the current session. */
  readonly store: BlobStore;
}
