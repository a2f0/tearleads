import {
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  isBareErrorName,
  type ThumbnailDraw,
  type ThumbnailDrawMeasurement,
  type ThumbnailDrawRun,
  type ThumbnailDrawStage,
  type ThumbnailDrawTrigger,
  type ThumbnailNotDrawnReason,
} from "../../../data/blobs/blobThumbnails";
import {
  readUserTimingClock,
  recordUserTimingEntry,
} from "../../../data/shared/userTiming";

/** Where a run's lines and draws go. */
export interface ThumbnailDrawSink {
  readonly log: (message: string) => unknown;
  /** A failed draw's line: shown as an error, with no `Error` attached. */
  readonly logError: (message: string) => unknown;
  readonly notify: (draw: ThumbnailDraw) => unknown;
}

// A backfill can visit thousands of sources, and the System Monitor keeps the
// last thousand lines: a run logs only its first few draws one by one, and
// its summary counts the rest.
const DRAWN_LINES_PER_RUN = 5;
const NOT_DRAWN_LINES_PER_RUN = 10;
const ERROR_TEXT_LIMIT = 200;

const RUN_LABELS: Record<ThumbnailDrawTrigger, string> = {
  backfill: "A backfill pass",
  commit: "Uploads and downloads",
};

const STAGE_LABELS: Record<ThumbnailDrawStage, string> = {
  read: "reading it",
  render: "drawing it",
  store: "storing it",
};

const REASON_LABELS: Record<ThumbnailNotDrawnReason, string> = {
  "mismatched-type": "its bytes are not the format its type declares",
  malformed: "its image header is malformed",
  "no-pages": "the PDF has no pages",
  "password-pdf": "the PDF is password-protected",
  "too-large": `it is over the ${formatBytes(BLOB_THUMBNAIL_MAX_SOURCE_BYTES)} source limit`,
  "too-many-pixels": "it declares more pixels than a thumbnail may decode",
  undecodable: "the image decoder rejected it",
  "unreadable-pdf": "the PDF reader could not read it",
  unspecified: "the renderer could not draw it",
  unusable: "the renderer returned images that could not be used",
};

/** A size in bytes, as the System Monitor shows sizes. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  // Rounded as shown before choosing the unit, so 1023.9 KB reads 1.0 MB.
  while (Math.round(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 9.95 ? 0 : 1)} ${units[unit]}`;
}

/** A duration: milliseconds below a second, else seconds. */
export function formatDuration(ms: number): string {
  // Rounded as shown before choosing the unit, so 999.6 ms reads 1.0 s.
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  return `${seconds.toFixed(seconds >= 9.95 ? 0 : 1)} s`;
}

function describeSource(draw: ThumbnailDrawMeasurement): string {
  const size =
    draw.sourceBytes === null ? "size unknown" : formatBytes(draw.sourceBytes);
  return `${draw.sourceType} (${size})`;
}

// The first line of what was thrown, bounded. Renderers see only bytes, never
// a name, so their errors carry none. Reading the source and storing go
// through the blob store and SQLite, whose text the SDK cannot vouch for, so
// their failures give only the error's name.
function describeError(error: unknown, stage: ThumbnailDrawStage): string {
  if (stage !== "render")
    return error instanceof Error && isBareErrorName(error.name)
      ? error.name
      : "Error";
  let text: string;
  try {
    text =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
  } catch {
    text = "a value that could not be printed";
  }
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > ERROR_TEXT_LIMIT
    ? `${line.slice(0, ERROR_TEXT_LIMIT)}…`
    : line;
}

/** The line one draw logs. */
export function describeThumbnailDraw(draw: ThumbnailDrawMeasurement): string {
  const source = describeSource(draw);
  const elapsed = formatDuration(draw.elapsedMs);
  switch (draw.outcome) {
    case "drawn":
      return `Thumbnails: drew ${source} in ${elapsed}: render ${formatDuration(draw.renderMs)}, store ${formatDuration(draw.storeMs)}; ${formatBytes(draw.thumbnailBytes)} of ${draw.thumbnailType}.`;
    case "refused": {
      const cause = draw.errorName ? ` (${draw.errorName})` : "";
      return `Thumbnails: did not draw ${source} after ${elapsed}: ${REASON_LABELS[draw.reason]}${cause}.`;
    }
    case "failed":
      return `Thumbnails: could not draw ${source} while ${STAGE_LABELS[draw.stage]}, after ${elapsed}; a later pass tries again: ${describeError(draw.error, draw.stage)}`;
  }
}

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

interface RunTally {
  readonly drawnMs: Map<string, number[]>;
  drawn: number;
  failed: number;
  refused: number;
  omitted: number;
}

function describeTypes(drawnMs: Map<string, number[]>): string {
  return [...drawnMs.entries()]
    .sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1))
    .map(
      ([type, times]) =>
        ` ${type}: ${times.length} drawn, median ${formatDuration(median(times))}, slowest ${formatDuration(times.reduce((max, ms) => Math.max(max, ms), 0))}.`,
    )
    .join("");
}

function describeRun(
  trigger: ThumbnailDrawTrigger,
  tally: RunTally,
  elapsedMs: number,
): string {
  const total = tally.drawn + tally.refused + tally.failed;
  const omitted = tally.omitted
    ? ` ${tally.omitted} of their lines were left out.`
    : "";
  return `Thumbnails: ${RUN_LABELS[trigger]} drew ${tally.drawn} of ${total} sources in ${formatDuration(elapsedMs)}; ${tally.refused} not drawn, ${tally.failed} failed.${describeTypes(tally.drawnMs)}${omitted}`;
}

function recordTiming(
  trigger: ThumbnailDrawTrigger,
  draw: ThumbnailDrawMeasurement,
  endMs: number,
): void {
  recordUserTimingEntry({
    endMs,
    failed: draw.outcome === "failed",
    name: `Thumbnail: ${draw.sourceType}`,
    properties: [
      ["outcome", draw.outcome],
      ["trigger", trigger],
      ["source", describeSource(draw)],
    ],
    startMs: endMs - draw.elapsedMs,
    track: "Thumbnails",
  });
}

// A host's logger or listener that throws, or returns a promise that rejects,
// loses its line, never the draw, and never stops the queue or pass that
// recorded it.
function quietly(call: () => unknown): void {
  try {
    void Promise.resolve(call()).catch(() => undefined);
  } catch {
    // Diagnostics must never change a draw's outcome.
  }
}

/**
 * A run of draws: each is announced and timed on the DevTools "Thumbnails"
 * track; the first few are logged one by one, and a run of more than one ends
 * with a summary of every draw, with each type's median and slowest times.
 */
export function createThumbnailDrawRun(
  trigger: ThumbnailDrawTrigger,
  sink: ThumbnailDrawSink,
  clock: () => number = readUserTimingClock,
): ThumbnailDrawRun {
  const startedAt = clock();
  const tally: RunTally = {
    drawn: 0,
    drawnMs: new Map(),
    failed: 0,
    omitted: 0,
    refused: 0,
  };
  let finished = false;
  return {
    record(draw) {
      quietly(() => sink.notify({ ...draw, trigger }));
      recordTiming(trigger, draw, clock());
      if (draw.outcome === "drawn") {
        tally.drawn += 1;
        const times = tally.drawnMs.get(draw.sourceType) ?? [];
        times.push(draw.elapsedMs);
        tally.drawnMs.set(draw.sourceType, times);
      } else tally[draw.outcome === "failed" ? "failed" : "refused"] += 1;
      const logged =
        draw.outcome === "drawn"
          ? tally.drawn <= DRAWN_LINES_PER_RUN
          : tally.refused + tally.failed <= NOT_DRAWN_LINES_PER_RUN;
      if (!logged) {
        tally.omitted += 1;
        return;
      }
      const line = describeThumbnailDraw(draw);
      const write = draw.outcome === "failed" ? sink.logError : sink.log;
      quietly(() => write(line));
    },
    finish() {
      if (finished) return;
      finished = true;
      if (tally.drawn + tally.refused + tally.failed < 2) return;
      const summary = describeRun(trigger, tally, clock() - startedAt);
      quietly(() => sink.log(summary));
    },
  };
}
