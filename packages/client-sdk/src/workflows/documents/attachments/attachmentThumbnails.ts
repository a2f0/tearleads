import type {
  BlobByteSource,
  BlobBytes,
  BlobStore,
} from "../../../data/blobs/blobContracts";
import {
  BLOB_THUMBNAIL_EDGES,
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  BLOB_THUMBNAIL_SIZES,
  type BlobThumbnailRuntime,
  type BlobThumbnailSize,
  blobThumbnailSourceType,
  blobThumbnailStorageKey,
  type RenderedBlobThumbnails,
} from "../../../data/blobs/blobThumbnails";
import {
  type BlobThumbnailStatus,
  deleteBlobThumbnailRow,
  ensureBlobThumbnailTables,
  readReadyBlobThumbnailMimeType,
  recordBlobThumbnail,
} from "../../../data/persistence/documents/attachmentThumbnailRows";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import { runSerializedDocumentBlobMutation } from "./blobMutationLock";

export type AttachmentThumbnailOutcome = BlobThumbnailStatus | "skipped";

export interface AttachmentThumbnailSource {
  readonly mimeType: string | null;
  readonly source: BlobByteSource;
  readonly storageKey: string;
}

const EDGES = BLOB_THUMBNAIL_SIZES.map((size) => BLOB_THUMBNAIL_EDGES[size]);

function usableRendering(
  rendered: RenderedBlobThumbnails | null,
): RenderedBlobThumbnails | null {
  return rendered?.images.length === EDGES.length &&
    rendered.images.every((image) => image.byteLength > 0)
    ? rendered
    : null;
}

async function storeThumbnails(input: {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly rendered: RenderedBlobThumbnails | null;
  readonly signal?: AbortSignal | undefined;
  readonly storageKey: string;
  readonly thumbnails: BlobThumbnailRuntime;
}): Promise<AttachmentThumbnailOutcome> {
  const { blobStore, execSql, rendered, signal, storageKey, thumbnails } =
    input;
  // Under the source's lock, as orphan reclaim deletes it: a source already
  // reclaimed gets no thumbnails, and one reclaimed later loses them with it.
  return runSerializedDocumentBlobMutation(execSql, storageKey, async () => {
    // Work stopped while it waited for the lock writes nothing.
    if (signal?.aborted) return "skipped";
    if (!(await blobStore.openByteSource(storageKey))) return "skipped";
    if (rendered) {
      for (const [index, size] of BLOB_THUMBNAIL_SIZES.entries()) {
        const image = rendered.images[index];
        if (image)
          await thumbnails.store.writeBytes(
            blobThumbnailStorageKey(storageKey, size),
            image,
          );
      }
    }
    // The row follows the files, so a crash between them leaves a source
    // without a row, which the backfill draws again.
    const status: BlobThumbnailStatus = rendered ? "ready" : "unrenderable";
    await runSerializedSqlMutation(execSql, (lockedExecSql) =>
      recordBlobThumbnail(lockedExecSql, {
        mimeType: rendered?.mimeType ?? null,
        status,
        storageKey,
      }),
    );
    return status;
  });
}

/**
 * Draws and stores a held attachment's thumbnails, unless the device setting
 * is off, the host draws none, or the type gets none. A source too large or
 * one the renderer cannot draw is recorded as unrenderable; a renderer that
 * throws leaves no record, so a later backfill tries again.
 */
export async function generateAttachmentThumbnails(input: {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly signal?: AbortSignal | undefined;
  readonly source: AttachmentThumbnailSource;
  readonly thumbnails: BlobThumbnailRuntime | undefined;
}): Promise<AttachmentThumbnailOutcome> {
  const { blobStore, execSql, signal, thumbnails } = input;
  const { source, storageKey } = input.source;
  const mimeType = blobThumbnailSourceType(input.source.mimeType);
  const renderer = thumbnails?.renderer;
  if (
    !thumbnails ||
    !renderer ||
    !thumbnails.isEnabled() ||
    mimeType === null ||
    signal?.aborted
  )
    return "skipped";
  await ensureBlobThumbnailTables(execSql);
  const rendered =
    source.byteLength > BLOB_THUMBNAIL_MAX_SOURCE_BYTES
      ? null
      : usableRendering(
          await renderer.render({ edges: EDGES, mimeType, signal, source }),
        );
  const outcome = await storeThumbnails({
    blobStore,
    execSql,
    rendered,
    signal,
    storageKey,
    thumbnails,
  });
  if (outcome === "ready") thumbnails.notifyChanged(storageKey);
  return outcome;
}

/**
 * Records a held source whose type gets no thumbnail as unrenderable, so the
 * backfill, which lists candidates by a looser type match, passes it over.
 */
export async function recordUndrawnAttachment(input: {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly storageKey: string;
  readonly thumbnails: BlobThumbnailRuntime;
}): Promise<void> {
  await ensureBlobThumbnailTables(input.execSql);
  await storeThumbnails({ ...input, rendered: null });
}

/**
 * Removes a source's thumbnails: the row first, so no reader is sent to a
 * file that is gone. Callers hold the source's blob lock.
 */
export async function deleteAttachmentThumbnails(input: {
  readonly execSql: ExecSql;
  readonly storageKey: string;
  readonly thumbnails: BlobThumbnailRuntime | undefined;
}): Promise<void> {
  const { execSql, storageKey, thumbnails } = input;
  if (!thumbnails) return;
  await ensureBlobThumbnailTables(execSql);
  const hadRow = await runSerializedSqlMutation(execSql, (lockedExecSql) =>
    deleteBlobThumbnailRow(lockedExecSql, storageKey),
  );
  // Files go even without a row: a crash can leave files whose row never landed.
  for (const size of BLOB_THUMBNAIL_SIZES)
    await thumbnails.store.deleteBytes(
      blobThumbnailStorageKey(storageKey, size),
    );
  if (hadRow) thumbnails.notifyChanged(storageKey);
}

export interface AttachmentThumbnail {
  readonly bytes: BlobBytes;
  readonly mimeType: string;
}

/**
 * A source's thumbnail at one size, or null when it has none. A row whose file
 * is gone (the namespace cleared or evicted without it) is dropped, so the
 * next backfill draws the source again.
 */
export async function readAttachmentThumbnail(input: {
  readonly execSql: ExecSql;
  readonly size: BlobThumbnailSize;
  readonly storageKey: string;
  readonly thumbnails: BlobThumbnailRuntime | undefined;
}): Promise<AttachmentThumbnail | null> {
  const { execSql, size, storageKey, thumbnails } = input;
  if (!thumbnails) return null;
  await ensureBlobThumbnailTables(execSql);
  const mimeType = await readReadyBlobThumbnailMimeType(execSql, storageKey);
  if (!mimeType) return null;
  const bytes = await thumbnails.store.readBytes(
    blobThumbnailStorageKey(storageKey, size),
  );
  if (bytes) return { bytes, mimeType };
  // Under the source's lock, so a redraw that lands meanwhile keeps its row.
  const dropped = await runSerializedDocumentBlobMutation(
    execSql,
    storageKey,
    async () => {
      if (
        await thumbnails.store.readBytes(
          blobThumbnailStorageKey(storageKey, size),
        )
      )
        return false;
      return runSerializedSqlMutation(execSql, (lockedExecSql) =>
        deleteBlobThumbnailRow(lockedExecSql, storageKey),
      );
    },
  );
  // Readers showing another size learn it went with the row.
  if (dropped) thumbnails.notifyChanged(storageKey);
  return null;
}
