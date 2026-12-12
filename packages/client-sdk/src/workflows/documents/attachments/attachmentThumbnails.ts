import type {
  BlobByteSource,
  BlobBytes,
  BlobStore,
} from "../../../data/blobs/blobContracts";
import {
  BLOB_THUMBNAIL_EDGES,
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  BLOB_THUMBNAIL_SIZES,
  type BlobThumbnailRenderer,
  type BlobThumbnailRenderRequest,
  type BlobThumbnailRuntime,
  type BlobThumbnailSize,
  blobThumbnailSourceType,
  blobThumbnailStorageKey,
  type RenderedBlobThumbnails,
  reportedThumbnailRefusal,
  reportedThumbnailSourceType,
  type ThumbnailDrawFacts,
  type ThumbnailDrawMeasurement,
  type ThumbnailDrawStage,
  type ThumbnailNotDrawnReason,
} from "../../../data/blobs/blobThumbnails";
import {
  type BlobThumbnailStatus,
  deleteBlobThumbnailRow,
  ensureBlobThumbnailTables,
  readReadyBlobThumbnailMimeType,
  recordBlobThumbnail,
} from "../../../data/persistence/documents/attachmentThumbnailRows";
import { readUserTimingClock } from "../../../data/shared/userTiming";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import { runSerializedDocumentBlobMutation } from "./blobMutationLock";

/** `failed` leaves no record, so a later pass tries the source again. */
export type AttachmentThumbnailOutcome =
  | BlobThumbnailStatus
  | "failed"
  | "skipped";

export interface AttachmentThumbnailSource {
  readonly mimeType: string | null;
  readonly source: BlobByteSource;
  readonly storageKey: string;
}

const EDGES = BLOB_THUMBNAIL_SIZES.map((size) => BLOB_THUMBNAIL_EDGES[size]);

type Rendering =
  | { readonly status: "drawn"; readonly rendered: RenderedBlobThumbnails }
  | {
      readonly status: "refused";
      readonly reason: ThumbnailNotDrawnReason;
      readonly errorName: string | null;
    };

function refused(
  reason: ThumbnailNotDrawnReason,
  errorName: string | null = null,
): Rendering {
  return { errorName, reason, status: "refused" };
}

// Checked as it runs too: a host the compiler did not check may resolve any
// object, which is then unusable rather than a failure retried every pass.
function isUsable(rendered: RenderedBlobThumbnails): boolean {
  const { images, mimeType } = rendered;
  return (
    typeof mimeType === "string" &&
    Array.isArray(images) &&
    images.length === EDGES.length &&
    images.every((image) => ArrayBuffer.isView(image) && image.byteLength > 0)
  );
}

/** A read of the source that failed while the renderer was drawing it. */
class SourceReadError extends Error {
  constructor(readonly failure: unknown) {
    super("The thumbnail source could not be read.");
    this.name = "SourceReadError";
  }
}

// The source as the renderer reads it. A failed read is told apart from the
// renderer's own failures, so it reports the read stage, and the blob store's
// text is never logged as if a decoder had written it.
function trackedSource(source: BlobByteSource): BlobByteSource {
  return {
    byteLength: source.byteLength,
    read: async (offset, byteLength) => {
      try {
        return await source.read(offset, byteLength);
      } catch (error) {
        throw new SourceReadError(error);
      }
    },
  };
}

async function renderSource(
  renderer: BlobThumbnailRenderer,
  request: BlobThumbnailRenderRequest,
): Promise<Rendering> {
  if (request.source.byteLength > BLOB_THUMBNAIL_MAX_SOURCE_BYTES)
    return refused("too-large");
  const result = await renderer.render({
    ...request,
    source: trackedSource(request.source),
  });
  // A host the compiler did not check may resolve anything.
  if (result === null || typeof result !== "object")
    return refused("unspecified");
  if ("refused" in result) {
    const { errorName, reason } = reportedThumbnailRefusal(result);
    return refused(reason, errorName);
  }
  return isUsable(result)
    ? { rendered: result, status: "drawn" }
    : refused("unusable");
}

// The draw a stored rendering reports: its images, or why there were none.
function storedDraw(
  rendering: Rendering,
  facts: ThumbnailDrawFacts,
  {
    renderMs,
    storeMs,
  }: { readonly renderMs: number; readonly storeMs: number },
): ThumbnailDrawMeasurement {
  if (rendering.status === "refused")
    return {
      ...facts,
      errorName: rendering.errorName,
      outcome: "refused",
      reason: rendering.reason,
    };
  const { images, mimeType } = rendering.rendered;
  return {
    ...facts,
    outcome: "drawn",
    renderMs,
    storeMs,
    thumbnailBytes: images.reduce((sum, image) => sum + image.byteLength, 0),
    // The renderer chooses its encoding: only well-known types keep their name.
    thumbnailType: reportedThumbnailSourceType(mimeType),
  };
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

interface GenerateInput {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  /** Told each draw's outcome and timings; skipped work is not a draw. */
  readonly onDraw?: ((draw: ThumbnailDrawMeasurement) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly source: AttachmentThumbnailSource;
  /** When the draw began, if before this call (opening its source, say). */
  readonly startedAt?: number | undefined;
  readonly thumbnails: BlobThumbnailRuntime | undefined;
}

interface DrawProgress {
  /** Where the work is, so a failure reports where it stopped. */
  stage: ThumbnailDrawStage;
}

type DrawInput = GenerateInput & { readonly thumbnails: BlobThumbnailRuntime };

// Draws and stores one source. Null when the work stopped, or the source was
// reclaimed meanwhile: that was not a draw. Render time is the renderer's, and
// store time is writing the files and record, waiting for the source's lock
// included; the total also covers opening the source and creating the table.
async function renderAndStore(
  input: DrawInput,
  renderer: BlobThumbnailRenderer,
  mimeType: string,
  progress: DrawProgress,
  facts: () => ThumbnailDrawFacts,
): Promise<{
  readonly draw: ThumbnailDrawMeasurement;
  readonly outcome: AttachmentThumbnailOutcome;
} | null> {
  const { blobStore, execSql, signal, thumbnails } = input;
  const { source, storageKey } = input.source;
  await ensureBlobThumbnailTables(execSql);
  progress.stage = "render";
  const renderStartedAt = readUserTimingClock();
  const rendering = await renderSource(renderer, {
    edges: EDGES,
    mimeType,
    signal,
    source,
  });
  const renderMs = readUserTimingClock() - renderStartedAt;
  progress.stage = "store";
  const storeStartedAt = readUserTimingClock();
  const outcome = await storeThumbnails({
    blobStore,
    execSql,
    rendered: rendering.status === "drawn" ? rendering.rendered : null,
    signal,
    storageKey,
    thumbnails,
  });
  if (outcome === "skipped") return null;
  const storeMs = readUserTimingClock() - storeStartedAt;
  return {
    draw: storedDraw(rendering, facts(), { renderMs, storeMs }),
    outcome,
  };
}

// Draws, stores, and reports one source. Reporting happens outside the
// failure handling, so a stored draw is never also reported as failed.
async function drawAndStore(
  input: DrawInput,
  renderer: BlobThumbnailRenderer,
  mimeType: string,
): Promise<AttachmentThumbnailOutcome> {
  const { onDraw, signal, thumbnails } = input;
  const startedAt = input.startedAt ?? readUserTimingClock();
  const facts = (): ThumbnailDrawFacts => ({
    elapsedMs: readUserTimingClock() - startedAt,
    sourceBytes: input.source.source.byteLength,
    sourceType: reportedThumbnailSourceType(mimeType),
  });
  // The thumbnail table is part of the store, so a failure creating it is one.
  const progress: DrawProgress = { stage: "store" };
  let stored: Awaited<ReturnType<typeof renderAndStore>>;
  try {
    stored = await renderAndStore(input, renderer, mimeType, progress, facts);
  } catch (error) {
    // A draw stopped because its work was no longer wanted did not fail.
    if (signal?.aborted) return "skipped";
    const unreadable = error instanceof SourceReadError;
    onDraw?.({
      ...facts(),
      error: unreadable ? error.failure : error,
      outcome: "failed",
      stage: unreadable ? "read" : progress.stage,
    });
    return "failed";
  }
  if (!stored) return "skipped";
  onDraw?.(stored.draw);
  if (stored.outcome === "ready")
    thumbnails.notifyChanged(input.source.storageKey);
  return stored.outcome;
}

/**
 * Draws and stores a held attachment's thumbnails, unless the device setting
 * is off, the host draws none, or the type gets none. A source too large or
 * one the renderer cannot draw is recorded as unrenderable. A renderer or
 * store that throws leaves no record and resolves `failed`, so a later
 * backfill tries again.
 */
export async function generateAttachmentThumbnails(
  input: GenerateInput,
): Promise<AttachmentThumbnailOutcome> {
  const { signal, thumbnails } = input;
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
  return drawAndStore({ ...input, thumbnails }, renderer, mimeType);
}

/**
 * Opens a held source and draws its thumbnails, reporting a source that
 * could not be opened as a failure to read it. Never rejects.
 */
export async function drawHeldAttachmentThumbnails(
  input: Omit<GenerateInput, "source"> & {
    readonly mimeType: string | null;
    readonly storageKey: string;
  },
): Promise<AttachmentThumbnailOutcome> {
  const { blobStore, mimeType, signal, storageKey } = input;
  const startedAt = readUserTimingClock();
  let source: BlobByteSource | null;
  try {
    source = await blobStore.openByteSource(storageKey);
  } catch (error) {
    if (signal?.aborted) return "skipped";
    input.onDraw?.({
      elapsedMs: readUserTimingClock() - startedAt,
      error,
      outcome: "failed",
      sourceBytes: null,
      sourceType: reportedThumbnailSourceType(mimeType),
      stage: "read",
    });
    return "failed";
  }
  if (!source) return "skipped";
  // A drawn source's time includes opening it, as a failure to open does.
  return generateAttachmentThumbnails({
    ...input,
    source: { mimeType, source, storageKey },
    startedAt,
  });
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
