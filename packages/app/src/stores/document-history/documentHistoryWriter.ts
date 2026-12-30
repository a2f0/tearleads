import type { DocumentHistoryStop } from "@tearleads/client-sdk";

interface AttributionSegment {
  readonly authorKeyFingerprint?: string | null | undefined;
  readonly authorUserId?: string | null | undefined;
  readonly endCounter: number;
  readonly peerId: string;
  readonly startCounter: number;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

function effectiveWriterUserId(segment: AttributionSegment): string {
  return segment.authorUserId && segment.authorUserId.length > 0
    ? segment.authorUserId
    : segment.writerUserId;
}

function effectiveWriterKeyFingerprint(segment: AttributionSegment): string {
  return segment.authorKeyFingerprint && segment.authorKeyFingerprint.length > 0
    ? segment.authorKeyFingerprint
    : segment.writerKeyFingerprint;
}

export type DocumentHistoryAttributionSegments =
  ReadonlyArray<AttributionSegment>;

/** The signing identity whose signed upload first delivered a stop. */
export interface DocumentHistoryStopWriter {
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

type HistoryStopSpan = Pick<
  DocumentHistoryStop,
  "endCounter" | "peerId" | "startCounter"
>;

interface PeerSegmentIndex {
  readonly maxEndPrefix: readonly number[];
  readonly segments: readonly AttributionSegment[];
}

function segmentContinuesWriter(
  first: AttributionSegment,
  segment: AttributionSegment,
  coveredThrough: number,
): boolean {
  return (
    effectiveWriterUserId(segment) === effectiveWriterUserId(first) &&
    effectiveWriterKeyFingerprint(segment) ===
      effectiveWriterKeyFingerprint(first) &&
    segment.startCounter <= coveredThrough
  );
}

function resolveStopWriterFromOrderedSegments(
  ordered: readonly AttributionSegment[],
  firstCandidateIndex: number,
  stop: HistoryStopSpan,
): DocumentHistoryStopWriter | null {
  let first: AttributionSegment | null = null;
  let coveredThrough = stop.startCounter;

  // Walk the stop's operations in order: each segment must continue where the
  // coverage so far ends, under the same direct signing identity.
  for (let index = firstCandidateIndex; index < ordered.length; index += 1) {
    const segment = ordered[index];
    if (segment === undefined || segment.startCounter >= stop.endCounter) {
      break;
    }
    if (segment.endCounter <= stop.startCounter) {
      continue;
    }
    first ??= segment;
    if (!segmentContinuesWriter(first, segment, coveredThrough)) {
      return null;
    }
    coveredThrough = Math.max(coveredThrough, segment.endCounter);
  }

  return first !== null && coveredThrough >= stop.endCounter
    ? {
        writerKeyFingerprint: effectiveWriterKeyFingerprint(first),
        writerUserId: effectiveWriterUserId(first),
      }
    : null;
}

/** First index in `maxEndPrefix` strictly greater than `target`. */
function firstIndexWithEndAfter(
  maxEndPrefix: readonly number[],
  target: number,
): number {
  let low = 0;
  let high = maxEndPrefix.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((maxEndPrefix[middle] ?? 0) <= target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Index attribution segments by peer so resolving every stop in a long history
 * stays `O((stops + segments) log segments)` instead of scanning every segment
 * per stop. Exact semantics match {@link resolveDocumentHistoryStopWriter}.
 */
export function createDocumentHistoryStopWriterResolver(
  segments: DocumentHistoryAttributionSegments,
): (stop: HistoryStopSpan) => DocumentHistoryStopWriter | null {
  const byPeer = new Map<string, AttributionSegment[]>();
  for (const segment of segments) {
    const list = byPeer.get(segment.peerId);
    if (list) {
      list.push(segment);
    } else {
      byPeer.set(segment.peerId, [segment]);
    }
  }

  const indexed = new Map<string, PeerSegmentIndex>();
  for (const [peerId, peerSegments] of byPeer) {
    peerSegments.sort((left, right) => left.startCounter - right.startCounter);
    const maxEndPrefix: number[] = [];
    let runningMax = Number.NEGATIVE_INFINITY;
    for (const segment of peerSegments) {
      runningMax = Math.max(runningMax, segment.endCounter);
      maxEndPrefix.push(runningMax);
    }
    indexed.set(peerId, { maxEndPrefix, segments: peerSegments });
  }

  return (stop) => {
    if (stop.endCounter <= stop.startCounter) {
      return null;
    }
    const peerIndex = indexed.get(stop.peerId);
    if (!peerIndex) {
      return null;
    }
    const startIndex = firstIndexWithEndAfter(
      peerIndex.maxEndPrefix,
      stop.startCounter,
    );
    if (startIndex >= peerIndex.segments.length) {
      return null;
    }
    return resolveStopWriterFromOrderedSegments(
      peerIndex.segments,
      startIndex,
      stop,
    );
  };
}

/**
 * Resolve who uploaded a stop, from the local SQLite verified attribution
 * ledger (served by Rust ViewModels) or from the ranges a history verification
 * built on this device, which share the same span shape.
 *
 * A stop is credited only when every one of its operations was first
 * delivered under the same signing identity. Anything else stays unknown: part
 * of it has no span (unverified or unsigned) or it spans two identities.
 * Checking only the ends would credit a stop whose middle someone else
 * uploaded. Like every attribution here, this names the signed uploader, not
 * proof of who typed the change.
 */
export function resolveDocumentHistoryStopWriter(
  segments: DocumentHistoryAttributionSegments,
  stop: HistoryStopSpan,
): DocumentHistoryStopWriter | null {
  if (stop.endCounter <= stop.startCounter) {
    return null;
  }
  const overlapping = segments
    .filter(
      (segment) =>
        segment.peerId === stop.peerId &&
        segment.endCounter > stop.startCounter &&
        segment.startCounter < stop.endCounter,
    )
    .sort((left, right) => left.startCounter - right.startCounter);
  return resolveStopWriterFromOrderedSegments(overlapping, 0, stop);
}
