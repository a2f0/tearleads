import { errorMessage } from "../../../../data/shared/errorMessage";
import { isBlobThumbnailSourceType } from "../../../../workflows/blobs";
import { generateAttachmentThumbnails } from "../../../../workflows/documents";
import type { DocumentStoreState } from "../state";

type BlobThumbnailRuntime = NonNullable<
  DocumentStoreState["runtime"]["infra"]["thumbnails"]
>;

/** An attachment copy this store just committed. */
export interface CommittedAttachmentSource {
  readonly mimeType: string | null;
  readonly storageKey: string;
}

// One draw at a time per thumbnail store, so a burst of uploads or a large
// sync queues its renders instead of running them all at once.
const drawQueues = new WeakMap<BlobThumbnailRuntime, Promise<void>>();

async function drawSource(
  state: DocumentStoreState,
  thumbnails: BlobThumbnailRuntime,
  signal: AbortSignal,
  { mimeType, storageKey }: CommittedAttachmentSource,
): Promise<void> {
  const { blobStore, execSql } = state.runtime.infra;
  try {
    if (signal.aborted) return;
    const source = await blobStore.openByteSource(storageKey);
    if (!source) return;
    await generateAttachmentThumbnails({
      blobStore,
      execSql,
      signal,
      source: { mimeType, source, storageKey },
      thumbnails,
    });
  } catch (error) {
    state.runtime.util.log(
      `Thumbnails: could not draw ${storageKey}: ${errorMessage(error)}`,
    );
  }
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
  const previous = drawQueues.get(thumbnails) ?? Promise.resolve();
  drawQueues.set(
    thumbnails,
    previous.then(async () => {
      for (const source of drawable)
        await drawSource(state, thumbnails, signal, source);
    }),
  );
}

/** Resolves once every draw queued so far for this thumbnail store has run. */
export function settledAttachmentThumbnails(
  thumbnails: BlobThumbnailRuntime,
): Promise<void> {
  return drawQueues.get(thumbnails) ?? Promise.resolve();
}
