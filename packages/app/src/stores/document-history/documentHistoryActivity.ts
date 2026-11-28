import type { DocumentHistoryStop } from "@tearleads/client-sdk";
import {
  createDocumentHistoryStopWriterResolver,
  type DocumentHistoryAttributionSegments,
  type DocumentHistoryStopWriter,
} from "./documentHistoryWriter";

/** Maximum horizontal heatmap columns before stops are bucketed together. */
const DEFAULT_HISTORY_ACTIVITY_MAX_BINS = 72;

/** Maximum individually named author lanes before remaining uploaders roll up. */
const DEFAULT_HISTORY_ACTIVITY_MAX_NAMED_LANES = 5;

/** Minimum visible heat intensity for any non-empty bin (0..1 scale). */
const MIN_ACTIVE_INTENSITY = 0.28;

/** A contiguous horizontal run of non-empty bins inside one author lane. */
export interface DocumentHistoryActivityRun {
  /** Inclusive first bin index (`0 <= startBin <= endBin < binCount`). */
  readonly startBin: number;
  /** Inclusive last bin index. */
  readonly endBin: number;
  /**
   * Normalized heat intensity (`MIN_ACTIVE_INTENSITY..1`) for every bin in
   * `[startBin..endBin]`, scaled logarithmically by operation count so a large
   * paste does not erase smaller edits.
   */
  readonly intensities: readonly number[];
}

export type DocumentHistoryActivityLaneKind =
  | "activity"
  | "others"
  | "unattributed"
  | "writer";

export interface DocumentHistoryActivityLane {
  /** Stable React key for this lane. */
  readonly id: string;
  readonly kind: DocumentHistoryActivityLaneKind;
  /** Signed uploader identity when `kind === "writer"`, else null. */
  readonly writer: DocumentHistoryStopWriter | null;
  /** Number of distinct uploaders rolled up when `kind === "others"`, else 0. */
  readonly otherWriterCount: number;
  /** Total operation counters attributed to this lane across the history. */
  readonly totalOps: number;
  /** Contiguous non-empty horizontal runs along `0..binCount-1`. */
  readonly runs: readonly DocumentHistoryActivityRun[];
}

export interface DocumentHistoryActivity {
  readonly binCount: number;
  readonly lanes: readonly DocumentHistoryActivityLane[];
  /** Lane index (`0..lanes.length-1`) for each stop index (`0..stops.length-1`). */
  readonly laneIndexByStop: readonly number[];
}

export interface BuildDocumentHistoryActivityOptions {
  readonly maxBins?: number;
  readonly maxNamedLanes?: number;
}

type ActivityStop = Pick<
  DocumentHistoryStop,
  "endCounter" | "peerId" | "startCounter"
>;

interface WriterAccum {
  readonly firstStopIndex: number;
  readonly writer: DocumentHistoryStopWriter;
  totalOps: number;
}

function stopOpCount(stop: ActivityStop): number {
  return Math.max(1, stop.endCounter - stop.startCounter);
}

function binForStop(
  stopIndex: number,
  stopCount: number,
  binCount: number,
): number {
  return Math.min(binCount - 1, Math.floor((stopIndex * binCount) / stopCount));
}

function normalizeIntensity(ops: number, maxBinOps: number): number {
  if (ops <= 0) return 0;
  if (maxBinOps <= 1) return 1;
  const ratio = Math.log1p(ops) / Math.log1p(maxBinOps);
  return Math.min(
    1,
    Math.max(
      MIN_ACTIVE_INTENSITY,
      MIN_ACTIVE_INTENSITY + (1 - MIN_ACTIVE_INTENSITY) * ratio,
    ),
  );
}

function buildRuns(
  bins: readonly number[],
  maxBinOps: number,
): DocumentHistoryActivityRun[] {
  const runs: DocumentHistoryActivityRun[] = [];
  let startBin = -1;
  let intensities: number[] = [];

  for (let bin = 0; bin < bins.length; bin += 1) {
    const ops = bins[bin] ?? 0;
    if (ops > 0) {
      if (startBin === -1) {
        startBin = bin;
        intensities = [];
      }
      intensities.push(normalizeIntensity(ops, maxBinOps));
    } else if (startBin !== -1) {
      runs.push({ endBin: bin - 1, intensities, startBin });
      startBin = -1;
      intensities = [];
    }
  }
  if (startBin !== -1) {
    runs.push({ endBin: bins.length - 1, intensities, startBin });
  }
  return runs;
}

interface LaneSlot {
  readonly id: string;
  readonly kind: DocumentHistoryActivityLaneKind;
  readonly otherWriterCount: number;
  readonly writer: DocumentHistoryStopWriter | null;
  readonly bins: number[];
  totalOps: number;
}

interface ResolvedStopWriters {
  readonly hasUnattributed: boolean;
  readonly writersByStop: ReadonlyArray<DocumentHistoryStopWriter | null>;
  readonly writersByUserId: ReadonlyMap<string, WriterAccum>;
}

interface LaneLayout {
  readonly laneIndexByUserId: ReadonlyMap<string, number>;
  readonly othersLaneIndex: number;
  readonly slots: LaneSlot[];
  readonly unattributedLaneIndex: number;
}

function emptySlot(
  id: string,
  kind: DocumentHistoryActivityLaneKind,
  binCount: number,
  writer: DocumentHistoryStopWriter | null = null,
  otherWriterCount = 0,
): LaneSlot {
  return {
    bins: new Array<number>(binCount).fill(0),
    id,
    kind,
    otherWriterCount,
    totalOps: 0,
    writer,
  };
}

function resolveStopWriters(
  stops: ReadonlyArray<ActivityStop>,
  segments: DocumentHistoryAttributionSegments,
): ResolvedStopWriters {
  const resolveWriter = createDocumentHistoryStopWriterResolver(segments);
  const writersByStop: Array<DocumentHistoryStopWriter | null> = [];
  const writersByUserId = new Map<string, WriterAccum>();
  let hasUnattributed = false;

  for (const [index, stop] of stops.entries()) {
    const writer = resolveWriter(stop);
    writersByStop.push(writer);
    if (writer === null) {
      hasUnattributed = true;
      continue;
    }
    const ops = stopOpCount(stop);
    const existing = writersByUserId.get(writer.writerUserId);
    if (existing) {
      existing.totalOps += ops;
    } else {
      writersByUserId.set(writer.writerUserId, {
        firstStopIndex: index,
        totalOps: ops,
        writer,
      });
    }
  }

  return { hasUnattributed, writersByStop, writersByUserId };
}

function selectVisibleWriters(
  allWriters: readonly WriterAccum[],
  maxNamedLanes: number,
): readonly WriterAccum[] {
  if (allWriters.length <= maxNamedLanes) {
    return allWriters;
  }
  // Keep the highest-volume uploaders, displayed in first-contribution order.
  return [...allWriters]
    .sort(
      (left, right) =>
        right.totalOps - left.totalOps ||
        left.firstStopIndex - right.firstStopIndex,
    )
    .slice(0, maxNamedLanes)
    .sort((left, right) => left.firstStopIndex - right.firstStopIndex);
}

function createLaneLayout(
  resolved: ResolvedStopWriters,
  binCount: number,
  maxNamedLanes: number,
): LaneLayout {
  const allWriters = [...resolved.writersByUserId.values()];
  const laneIndexByUserId = new Map<string, number>();

  if (allWriters.length === 0) {
    return {
      laneIndexByUserId,
      othersLaneIndex: -1,
      slots: [emptySlot("activity", "activity", binCount)],
      unattributedLaneIndex: 0,
    };
  }

  const slots: LaneSlot[] = [];
  const visibleWriters = selectVisibleWriters(allWriters, maxNamedLanes);
  for (const entry of visibleWriters) {
    laneIndexByUserId.set(entry.writer.writerUserId, slots.length);
    slots.push(
      emptySlot(
        `writer:${entry.writer.writerUserId}`,
        "writer",
        binCount,
        entry.writer,
      ),
    );
  }

  const overflowCount = allWriters.length - visibleWriters.length;
  const othersLaneIndex = overflowCount > 0 ? slots.length : -1;
  if (overflowCount > 0) {
    slots.push(emptySlot("others", "others", binCount, null, overflowCount));
  }

  const unattributedLaneIndex = resolved.hasUnattributed ? slots.length : -1;
  if (resolved.hasUnattributed) {
    slots.push(emptySlot("unattributed", "unattributed", binCount));
  }

  return {
    laneIndexByUserId,
    othersLaneIndex,
    slots,
    unattributedLaneIndex,
  };
}

function populateLaneBins(
  stops: ReadonlyArray<ActivityStop>,
  writersByStop: ReadonlyArray<DocumentHistoryStopWriter | null>,
  layout: LaneLayout,
  binCount: number,
): { readonly laneIndexByStop: number[]; readonly maxBinOps: number } {
  const laneIndexByStop: number[] = [];
  let maxBinOps = 0;

  for (const [index, stop] of stops.entries()) {
    const writer = writersByStop[index] ?? null;
    const laneIndex =
      writer === null
        ? layout.unattributedLaneIndex
        : (layout.laneIndexByUserId.get(writer.writerUserId) ??
          layout.othersLaneIndex);
    laneIndexByStop.push(laneIndex);
    const slot = layout.slots[laneIndex];
    if (slot === undefined) continue;
    const ops = stopOpCount(stop);
    const bin = binForStop(index, stops.length, binCount);
    const nextOps = (slot.bins[bin] ?? 0) + ops;
    slot.bins[bin] = nextOps;
    slot.totalOps += ops;
    if (nextOps > maxBinOps) {
      maxBinOps = nextOps;
    }
  }

  return { laneIndexByStop, maxBinOps };
}

/**
 * Group a document's history stops into stacked uploader activity lanes across
 * a fixed-resolution horizontal timeline.
 *
 * - Named lanes group all devices/peers belonging to one `writerUserId` and
 *   appear in first-contribution order. When more than `maxNamedLanes`
 *   distinct uploaders exist, the top `maxNamedLanes` by operation volume keep
 *   their own lanes (in first-appearance order) and the rest roll into one
 *   `others` lane so the track height stays bounded on small viewports.
 * - Stops with no direct single-signer attribution (offline, unsynced,
 *   rotation-baseline, ambiguous, or truncated attribution) land in an
 *   `unattributed` lane when mixed with named uploaders, or in a single
 *   `activity` lane when no stop is attributed at all.
 */
export function buildDocumentHistoryActivity(
  stops: ReadonlyArray<ActivityStop>,
  segments: DocumentHistoryAttributionSegments,
  options: BuildDocumentHistoryActivityOptions = {},
): DocumentHistoryActivity {
  if (stops.length === 0) {
    return { binCount: 0, laneIndexByStop: [], lanes: [] };
  }

  const maxBins = Math.max(
    1,
    Math.floor(options.maxBins ?? DEFAULT_HISTORY_ACTIVITY_MAX_BINS),
  );
  const maxNamedLanes = Math.max(
    1,
    Math.floor(
      options.maxNamedLanes ?? DEFAULT_HISTORY_ACTIVITY_MAX_NAMED_LANES,
    ),
  );
  const binCount = Math.min(stops.length, maxBins);
  const resolved = resolveStopWriters(stops, segments);
  const layout = createLaneLayout(resolved, binCount, maxNamedLanes);
  const { laneIndexByStop, maxBinOps } = populateLaneBins(
    stops,
    resolved.writersByStop,
    layout,
    binCount,
  );

  const lanes: DocumentHistoryActivityLane[] = layout.slots.map((slot) => ({
    id: slot.id,
    kind: slot.kind,
    otherWriterCount: slot.otherWriterCount,
    runs: buildRuns(slot.bins, maxBinOps),
    totalOps: slot.totalOps,
    writer: slot.writer,
  }));

  return { binCount, laneIndexByStop, lanes };
}
