import type { Event } from "@sentry/core";
import {
  bucketLabel,
  type CoarseBuckets,
  ELAPSED_LABELS,
  elapsedLabel,
} from "./coarseTags";

/**
 * A thumbnail the device failed to draw, as the SDK's draw report gives it,
 * typed structurally so diagnostics imports no SDK code. Only the coarse
 * values {@link thumbnailFailureTags} derives from it leave the device; the
 * thrown value's own text never does.
 */
export interface ThumbnailFailureInput {
  /** `commit` (an upload or download) or `backfill`. */
  readonly trigger: string;
  /** The SDK's reported type, such as `image/png` or `image/other`. */
  readonly sourceType: string;
  readonly sourceBytes: number | null;
  /** Where the draw stopped: `read`, `render`, or `store`. */
  readonly stage: string;
  readonly elapsedMs: number;
  /** What was thrown. Its stack can locate the failure in the app's bundle. */
  readonly error: unknown;
}

// The SDK's reported types: keep in step with `REPORTED_SOURCE_TYPES` in
// packages/client-sdk/src/data/blobs/blobThumbnails.ts, plus `other` for a
// missing or non-image type. A type missing here is sent as `image/other`,
// never as itself.
const SOURCE_TYPES = [
  "application/pdf",
  "other",
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/jpg",
  "image/other",
  "image/png",
  "image/tiff",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/x-icon",
];
// Runtime and DOM error names a decoder, canvas, local store, or pdf.js throws,
// and the app renderer's names for its own canvas failures.
const ERROR_NAMES = [
  "ThumbnailCanvasUnavailable",
  "ThumbnailCanvasNotEncoded",
  "ThumbnailEncodingsDiffer",
  "Error",
  "TypeError",
  "RangeError",
  "AbortError",
  "DataCloneError",
  "EncodingError",
  "InvalidStateError",
  "NotFoundError",
  "NotReadableError",
  "NotSupportedError",
  "OperationError",
  "QuotaExceededError",
  "SecurityError",
  "TimeoutError",
  "UnknownError",
  "InvalidPDFException",
  "PasswordException",
  "ResponseException",
  "UnknownErrorException",
];
// Fixed phrasings from the app's renderer and pdf.js. A message is reduced to
// one of these labels by its prefix; nothing after the prefix is kept.
const MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ["No 2D canvas for a thumbnail.", "no-canvas"],
  ["A thumbnail canvas could not be encoded.", "canvas-not-encoded"],
  ["Thumbnail sizes were encoded differently.", "mixed-encodings"],
  ["Setting up fake worker failed", "pdf-worker-setup"],
  ["Worker was destroyed", "pdf-worker-destroyed"],
  ["Out of memory", "out-of-memory"],
];
const BYTES: CoarseBuckets = [
  [100 * 1024, "lt-100kib"],
  [1024 * 1024, "lt-1mib"],
  [10 * 1024 * 1024, "lt-10mib"],
  [64 * 1024 * 1024, "lt-64mib"],
];
const TAG_VALUES = {
  thumbnail_trigger: new Set(["commit", "backfill"]),
  thumbnail_stage: new Set(["read", "render", "store"]),
  thumbnail_source: new Set(SOURCE_TYPES),
  thumbnail_bytes: new Set([
    ...BYTES.map(([, label]) => label),
    "gte-64mib",
    "unknown",
  ]),
  thumbnail_elapsed: new Set(ELAPSED_LABELS),
  thumbnail_error: new Set([...ERROR_NAMES, "other"]),
  thumbnail_message: new Set([...MESSAGES.map(([, label]) => label), "other"]),
} satisfies Record<string, ReadonlySet<string>>;

export type ThumbnailTagName = keyof typeof TAG_VALUES;
export type ThumbnailTags = Readonly<Record<ThumbnailTagName, string>>;

function thrownName(error: unknown): string {
  const name = error instanceof Error ? error.name : null;
  return name !== null && ERROR_NAMES.includes(name) ? name : "other";
}

function thrownMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return (
    MESSAGES.find(([prefix]) => message.startsWith(prefix))?.[1] ?? "other"
  );
}

/**
 * The reviewed, coarse tags for one failed draw, or null when it is not
 * reported (an unknown trigger or stage).
 */
export function thumbnailFailureTags(
  failure: ThumbnailFailureInput,
): ThumbnailTags | null {
  if (
    !TAG_VALUES.thumbnail_trigger.has(failure.trigger) ||
    !TAG_VALUES.thumbnail_stage.has(failure.stage)
  )
    return null;
  return {
    thumbnail_trigger: failure.trigger,
    thumbnail_stage: failure.stage,
    thumbnail_source: TAG_VALUES.thumbnail_source.has(failure.sourceType)
      ? failure.sourceType
      : "image/other",
    thumbnail_bytes:
      failure.sourceBytes === null
        ? "unknown"
        : bucketLabel(failure.sourceBytes, BYTES, "gte-64mib"),
    thumbnail_elapsed: elapsedLabel(failure.elapsedMs),
    thumbnail_error: thrownName(failure.error),
    thumbnail_message: thrownMessage(failure.error),
  };
}

// A tag's value, if it is one of the reviewed values for its name.
function reviewedTag(
  tags: Event["tags"],
  name: ThumbnailTagName,
): string | null {
  const value: unknown = tags?.[name];
  return typeof value === "string" && TAG_VALUES[name].has(value)
    ? value
    : null;
}

/**
 * Re-validates thumbnail tags at the event boundary: every tag must hold a
 * reviewed value, or the whole set is dropped (and with it the event).
 */
export function sanitizeThumbnailTags(
  tags: Event["tags"],
): ThumbnailTags | null {
  const bytes = reviewedTag(tags, "thumbnail_bytes");
  const elapsed = reviewedTag(tags, "thumbnail_elapsed");
  const error = reviewedTag(tags, "thumbnail_error");
  const message = reviewedTag(tags, "thumbnail_message");
  const source = reviewedTag(tags, "thumbnail_source");
  const stage = reviewedTag(tags, "thumbnail_stage");
  const trigger = reviewedTag(tags, "thumbnail_trigger");
  if (
    bytes === null ||
    elapsed === null ||
    error === null ||
    message === null ||
    source === null ||
    stage === null ||
    trigger === null
  )
    return null;
  return {
    thumbnail_bytes: bytes,
    thumbnail_elapsed: elapsed,
    thumbnail_error: error,
    thumbnail_message: message,
    thumbnail_source: source,
    thumbnail_stage: stage,
    thumbnail_trigger: trigger,
  };
}

/** The fixed event message for a stage; never derived from runtime text. */
export function thumbnailFailureMessage(stage: string): string {
  return `Thumbnail could not be drawn (${stage})`;
}

export interface ThumbnailFailureSink {
  readonly captureEvent: (tags: ThumbnailTags, error: unknown) => void;
}

/**
 * Rate limits thumbnail reports for one page load: the first failure of each
 * kind (the stage, whether the source is a PDF, and the error's name and
 * message label) becomes an event, and later ones are dropped, so a failing
 * backfill over many sources sends one event, not one per source.
 */
export function createThumbnailFailureReporter(
  sink: ThumbnailFailureSink,
): (failure: ThumbnailFailureInput) => void {
  const reported = new Set<string>();
  return (failure) => {
    const tags = thumbnailFailureTags(failure);
    if (!tags) return;
    const key = JSON.stringify([
      tags.thumbnail_stage,
      tags.thumbnail_source === "application/pdf",
      tags.thumbnail_error,
      tags.thumbnail_message,
    ]);
    if (reported.has(key)) return;
    // Bounded by the vocabulary: stages, two families, names, and labels.
    reported.add(key);
    sink.captureEvent(tags, failure.error);
  };
}
