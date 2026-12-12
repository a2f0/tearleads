import type { BlobStore } from "../../../data/blobs/blobContracts";
import {
  type BlobThumbnailRuntime,
  isBlobThumbnailSourceType,
  reportedThumbnailSourceType,
  type ThumbnailDrawRun,
} from "../../../data/blobs/blobThumbnails";
import {
  type BlobThumbnailCandidate,
  countBlobThumbnailCandidates,
  ensureBlobThumbnailTables,
  listBlobThumbnailCandidates,
} from "../../../data/persistence/documents/attachmentThumbnailRows";
import { readUserTimingClock } from "../../../data/shared/userTiming";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  drawHeldAttachmentThumbnails,
  recordUndrawnAttachment,
} from "./attachmentThumbnails";

const THUMBNAIL_BACKFILL_BATCH_SIZE = 16;

export interface AttachmentThumbnailBackfillProgress {
  /** Sources this pass has visited, drawn or not. */
  readonly done: number;
  /** Sources without a thumbnail record when the pass began. */
  readonly total: number;
}

interface BackfillInput {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly onProgress?:
    | ((progress: AttachmentThumbnailBackfillProgress) => void)
    | undefined;
  readonly signal: AbortSignal;
  readonly thumbnails: BlobThumbnailRuntime;
}

interface BackfillTally {
  done: number;
  readonly total: number;
}

// A held source whose type gets no thumbnail is only recorded, so the next
// pass passes it over; a failure to record it is a failure to store.
async function recordUndrawn(
  input: BackfillInput,
  candidate: BlobThumbnailCandidate,
  run: ThumbnailDrawRun,
): Promise<void> {
  const { blobStore, execSql, signal, thumbnails } = input;
  const startedAt = readUserTimingClock();
  try {
    await recordUndrawnAttachment({
      blobStore,
      execSql,
      storageKey: candidate.storageKey,
      thumbnails,
    });
  } catch (error) {
    if (signal.aborted) return;
    run.record({
      elapsedMs: readUserTimingClock() - startedAt,
      error,
      outcome: "failed",
      sourceBytes: null,
      sourceType: reportedThumbnailSourceType(candidate.mimeType),
      stage: "store",
    });
  }
}

/**
 * Draws one candidate if its bytes are held; the run logs the outcome. Needs
 * no catch: drawing reports its failures and resolves, and a run's logging and
 * listeners are guarded.
 */
async function drawCandidate(
  input: BackfillInput,
  candidate: BlobThumbnailCandidate,
  run: ThumbnailDrawRun,
): Promise<void> {
  const { mimeType, storageKey } = candidate;
  if (!isBlobThumbnailSourceType(mimeType)) {
    await recordUndrawn(input, candidate, run);
    return;
  }
  await drawHeldAttachmentThumbnails({
    blobStore: input.blobStore,
    execSql: input.execSql,
    mimeType,
    onDraw: run.record,
    signal: input.signal,
    storageKey,
    thumbnails: input.thumbnails,
  });
}

function shouldContinue(input: BackfillInput): boolean {
  return !input.signal.aborted && input.thumbnails.isEnabled();
}

async function drawBatch(
  input: BackfillInput,
  candidates: ReadonlyArray<BlobThumbnailCandidate>,
  tally: BackfillTally,
  run: ThumbnailDrawRun,
): Promise<void> {
  for (const candidate of candidates) {
    if (!shouldContinue(input)) return;
    await drawCandidate(input, candidate, run);
    tally.done += 1;
    input.onProgress?.({ done: tally.done, total: tally.total });
  }
}

/**
 * Draws thumbnails for every held attachment that has no thumbnail record:
 * ones that arrived while the setting was off, ones restored from a backup,
 * and ones whose drawing was interrupted. A source whose bytes are not held
 * yet is passed over; hydrating it draws its thumbnails. A failure is logged
 * and passed over, so a later pass tries it again; the pass ends with a
 * summary of its draws.
 */
export async function backfillAttachmentThumbnails(
  input: BackfillInput,
): Promise<AttachmentThumbnailBackfillProgress> {
  const { execSql } = input;
  await ensureBlobThumbnailTables(execSql);
  const tally: BackfillTally = {
    done: 0,
    total: await countBlobThumbnailCandidates(execSql),
  };
  input.onProgress?.({ done: 0, total: tally.total });
  const run = input.thumbnails.startDraws("backfill");
  try {
    let after: string | null = null;
    while (shouldContinue(input)) {
      const candidates = await listBlobThumbnailCandidates(execSql, {
        after,
        limit: THUMBNAIL_BACKFILL_BATCH_SIZE,
      });
      await drawBatch(input, candidates, tally, run);
      const last = candidates.at(-1);
      if (!last || candidates.length < THUMBNAIL_BACKFILL_BATCH_SIZE) break;
      after = last.storageKey;
    }
  } finally {
    run.finish();
  }
  return { done: tally.done, total: tally.total };
}
