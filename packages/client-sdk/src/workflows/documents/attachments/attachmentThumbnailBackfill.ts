import type { BlobStore } from "../../../data/blobs/blobContracts";
import {
  type BlobThumbnailRuntime,
  isBlobThumbnailSourceType,
} from "../../../data/blobs/blobThumbnails";
import {
  type BlobThumbnailCandidate,
  countBlobThumbnailCandidates,
  ensureBlobThumbnailTables,
  listBlobThumbnailCandidates,
} from "../../../data/persistence/documents/attachmentThumbnailRows";
import { errorMessage } from "../../../data/shared/errorMessage";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  generateAttachmentThumbnails,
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
  readonly log: (message: string) => void;
  readonly onProgress?:
    | ((progress: AttachmentThumbnailBackfillProgress) => void)
    | undefined;
  readonly signal: AbortSignal;
  readonly thumbnails: BlobThumbnailRuntime;
}

interface BackfillTally {
  done: number;
  failed: number;
  readonly total: number;
}

/**
 * Draws one candidate if its bytes are held. A failure is counted, and only
 * the pass's first is logged.
 */
async function drawCandidate(
  input: BackfillInput,
  candidate: BlobThumbnailCandidate,
  tally: BackfillTally,
): Promise<void> {
  const { blobStore, execSql, thumbnails } = input;
  const { mimeType, storageKey } = candidate;
  try {
    if (!isBlobThumbnailSourceType(mimeType)) {
      await recordUndrawnAttachment({
        blobStore,
        execSql,
        storageKey,
        thumbnails,
      });
      return;
    }
    const source = await blobStore.openByteSource(storageKey);
    if (source)
      await generateAttachmentThumbnails({
        blobStore,
        execSql,
        source: { mimeType, source, storageKey },
        signal: input.signal,
        thumbnails,
      });
  } catch (error) {
    // A renderer that stopped because the pass was aborted did not fail.
    if (input.signal.aborted) return;
    tally.failed += 1;
    if (tally.failed === 1)
      input.log(
        `Thumbnails: could not draw ${storageKey}: ${errorMessage(error)}`,
      );
  }
}

function shouldContinue(input: BackfillInput): boolean {
  return !input.signal.aborted && input.thumbnails.isEnabled();
}

async function drawBatch(
  input: BackfillInput,
  candidates: ReadonlyArray<BlobThumbnailCandidate>,
  tally: BackfillTally,
): Promise<void> {
  for (const candidate of candidates) {
    if (!shouldContinue(input)) return;
    await drawCandidate(input, candidate, tally);
    tally.done += 1;
    input.onProgress?.({ done: tally.done, total: tally.total });
  }
}

/**
 * Draws thumbnails for every held attachment that has no thumbnail record:
 * ones that arrived while the setting was off, ones restored from a backup,
 * and ones whose drawing was interrupted. A source whose bytes are not held
 * yet is passed over; hydrating it draws its thumbnails. A renderer failure
 * is logged and passed over, so a later pass tries it again.
 */
export async function backfillAttachmentThumbnails(
  input: BackfillInput,
): Promise<AttachmentThumbnailBackfillProgress> {
  const { execSql } = input;
  await ensureBlobThumbnailTables(execSql);
  const tally: BackfillTally = {
    done: 0,
    failed: 0,
    total: await countBlobThumbnailCandidates(execSql),
  };
  input.onProgress?.({ done: 0, total: tally.total });
  let after: string | null = null;
  while (shouldContinue(input)) {
    const candidates = await listBlobThumbnailCandidates(execSql, {
      after,
      limit: THUMBNAIL_BACKFILL_BATCH_SIZE,
    });
    await drawBatch(input, candidates, tally);
    const last = candidates.at(-1);
    if (!last || candidates.length < THUMBNAIL_BACKFILL_BATCH_SIZE) break;
    after = last.storageKey;
  }
  if (tally.failed > 1)
    input.log(
      `Thumbnails: ${tally.failed} sources could not be drawn this pass.`,
    );
  return { done: tally.done, total: tally.total };
}
