import {
  isBareErrorName,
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
 * The run a queue's draws belong to: none while idle, or the run of the
 * scope (the open database and setting) whose draws it is drawing. A run ends
 * when the queue empties or a draw from another scope starts.
 */
type DrawQueueRun =
  | { readonly status: "idle" }
  | {
      readonly status: "drawing";
      readonly run: ThumbnailDrawRun;
      readonly signal: AbortSignal;
    };

/**
 * One thumbnail store's queue: draws run one at a time, so a burst of uploads
 * or a large sync queues its renders instead of running them all at once.
 */
interface DrawQueue {
  tail: Promise<void>;
  /**
   * Sources queued and not yet settled. Above zero while `idle` between a
   * queueing and its first draw, which starts the run.
   */
  pending: number;
  state: DrawQueueRun;
}

const drawQueues = new WeakMap<BlobThumbnailRuntime, DrawQueue>();

function queueFor(thumbnails: BlobThumbnailRuntime): DrawQueue {
  let queue = drawQueues.get(thumbnails);
  if (!queue) {
    queue = { pending: 0, state: { status: "idle" }, tail: Promise.resolve() };
    drawQueues.set(thumbnails, queue);
  }
  return queue;
}

// The run a draw in `signal`'s scope joins: the current one, or a new one,
// after the summary of a run from an earlier scope.
function runFor(
  queue: DrawQueue,
  thumbnails: BlobThumbnailRuntime,
  signal: AbortSignal,
): ThumbnailDrawRun {
  const { state } = queue;
  if (state.status === "drawing" && state.signal === signal) return state.run;
  if (state.status === "drawing") state.run.finish();
  const run = thumbnails.startDraws("commit");
  queue.state = { run, signal, status: "drawing" };
  return run;
}

// One source settled; the last ends the run with its summary.
function settleDraw(queue: DrawQueue): void {
  queue.pending -= 1;
  if (queue.pending > 0 || queue.state.status === "idle") return;
  queue.state.run.finish();
  queue.state = { status: "idle" };
}

async function drawSource(
  state: DocumentStoreState,
  thumbnails: BlobThumbnailRuntime,
  queue: DrawQueue,
  signal: AbortSignal,
  { mimeType, storageKey }: CommittedAttachmentSource,
): Promise<void> {
  // Draws queued before the setting or the open database changed stop.
  if (signal.aborted) return;
  const { blobStore, execSql } = state.runtime.infra;
  await drawHeldAttachmentThumbnails({
    blobStore,
    execSql,
    mimeType,
    onDraw: runFor(queue, thumbnails, signal).record,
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
  const signal = thumbnails.scopeSignal();
  const queue = queueFor(thumbnails);
  queue.pending += drawable.length;
  queue.tail = queue.tail.then(async () => {
    for (const source of drawable) {
      // Drawing resolves even when a draw fails. Should it reject, only that
      // source's thumbnail is lost: every source settles and the queue goes on.
      await drawSource(state, thumbnails, queue, signal, source).catch(
        (error: unknown) =>
          state.runtime.util.log(
            `Thumbnails: a queued draw stopped unexpectedly: ${
              error instanceof Error && isBareErrorName(error.name)
                ? error.name
                : "Error"
            }`,
          ),
      );
      settleDraw(queue);
    }
  });
}

/** Resolves once every draw queued so far for this thumbnail store has run. */
export function settledAttachmentThumbnails(
  thumbnails: BlobThumbnailRuntime,
): Promise<void> {
  return drawQueues.get(thumbnails)?.tail ?? Promise.resolve();
}
