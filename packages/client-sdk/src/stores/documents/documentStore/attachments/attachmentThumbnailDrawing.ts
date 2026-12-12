import {
  isBlobThumbnailSourceType,
  type ThumbnailDrawRun,
} from "../../../../workflows/blobs";
import { drawHeldAttachmentThumbnails } from "../../../../workflows/documents";
import type { DocumentStoreState } from "../state";

type BlobThumbnailRuntime = NonNullable<
  DocumentStoreState["runtime"]["infra"]["thumbnails"]
>;

/** An attachment copy this store just committed. */
export interface CommittedAttachmentSource {
  readonly mimeType: string | null;
  readonly storageKey: string;
}

/**
 * One thumbnail store's queue: draws run one at a time, so a burst of uploads
 * or a large sync queues its renders instead of running them all at once.
 * The draws from the queue's first until it empties are one run, which ends
 * with a summary.
 */
interface DrawQueue {
  tail: Promise<void>;
  pending: number;
  run: ThumbnailDrawRun | null;
}

const drawQueues = new WeakMap<BlobThumbnailRuntime, DrawQueue>();

function queueFor(thumbnails: BlobThumbnailRuntime): DrawQueue {
  let queue = drawQueues.get(thumbnails);
  if (!queue) {
    queue = { pending: 0, run: null, tail: Promise.resolve() };
    drawQueues.set(thumbnails, queue);
  }
  return queue;
}

async function drawSource(
  state: DocumentStoreState,
  thumbnails: BlobThumbnailRuntime,
  signal: AbortSignal,
  run: ThumbnailDrawRun,
  { mimeType, storageKey }: CommittedAttachmentSource,
): Promise<void> {
  if (signal.aborted) return;
  const { blobStore, execSql } = state.runtime.infra;
  await drawHeldAttachmentThumbnails({
    blobStore,
    execSql,
    mimeType,
    onDraw: run.record,
    signal,
    storageKey,
    thumbnails,
  });
}

/**
 * Queues thumbnails for attachments this store just committed. They are drawn
 * after the caller moves on, so a slow render never holds up a document write
 * or a sync pass. Each draw reads its source back from the blob store, so
 * queued work holds no attachment bytes. A failure only loses the thumbnail:
 * the attachment stays, and the next backfill draws it.
 */
export function queueCommittedAttachmentThumbnails(
  state: DocumentStoreState,
  sources: ReadonlyArray<CommittedAttachmentSource>,
): void {
  const { thumbnails } = state.runtime.infra;
  if (!thumbnails?.renderer || !thumbnails.isEnabled()) return;
  const drawable = sources.filter(
    ({ mimeType }) => mimeType !== null && isBlobThumbnailSourceType(mimeType),
  );
  if (drawable.length === 0) return;
  // Draws queued before the setting or the open database changes stop.
  const signal = thumbnails.scopeSignal();
  const queue = queueFor(thumbnails);
  queue.pending += drawable.length;
  queue.tail = queue.tail.then(async () => {
    for (const source of drawable) {
      const run = queue.run ?? thumbnails.startDraws("commit");
      queue.run = run;
      // Never rejects, so one source cannot stop the queue.
      await drawSource(state, thumbnails, signal, run, source);
      queue.pending -= 1;
      if (queue.pending === 0) {
        run.finish();
        queue.run = null;
      }
    }
  });
}

/** Resolves once every draw queued so far for this thumbnail store has run. */
export function settledAttachmentThumbnails(
  thumbnails: BlobThumbnailRuntime,
): Promise<void> {
  return drawQueues.get(thumbnails)?.tail ?? Promise.resolve();
}
