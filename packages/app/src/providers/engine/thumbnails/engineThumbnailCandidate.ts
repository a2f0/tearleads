import {
  BLOB_THUMBNAIL_EDGES,
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  type BlobByteSource,
  type BlobStore,
  type BlobThumbnailRenderer,
  type BlobThumbnailSize,
  blobThumbnailSourceType,
  reportedThumbnailRefusal,
  reportedThumbnailSourceType,
  type ThumbnailDrawRun,
  type ThumbnailDrawStage,
  type ThumbnailNotDrawnReason,
} from "@tearleads/client-sdk";
import type { EngineBlobThumbnailCandidate } from "@tearleads/core/engine-wasm";
import type { EngineThumbnailService } from "./engineThumbnails";

const THUMBNAIL_SIZES: ReadonlyArray<BlobThumbnailSize> = ["small", "large"];
const THUMBNAIL_EDGES: ReadonlyArray<number> = THUMBNAIL_SIZES.map(
  (size) => BLOB_THUMBNAIL_EDGES[size],
);

function readClock(): number {
  return typeof performance === "object" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export interface CandidateRunnerContext {
  readonly blobStore: BlobStore;
  readonly draws: ThumbnailDrawRun;
  readonly onWorkStarted?: (() => void) | undefined;
  readonly recordRetryTime: (
    storageKey: string,
    nextRetryAtMs: number | null | undefined,
  ) => void;
  readonly renderer: BlobThumbnailRenderer;
  readonly rendererVersion: number;
  readonly signal: AbortSignal;
  readonly thumbnails: EngineThumbnailService;
  readonly unheldKeys: Set<string>;
}

async function recordUnrenderable(
  ctx: CandidateRunnerContext,
  storageKey: string,
): Promise<void> {
  await ctx.thumbnails
    .record({
      mimeType: null,
      rendererVersion: ctx.rendererVersion,
      status: "unrenderable",
      storageKey,
    })
    .catch(() => null);
  ctx.recordRetryTime(storageKey, null);
}

async function recordRetryableFailure(
  ctx: CandidateRunnerContext,
  input: {
    readonly elapsedMs: number;
    readonly error: unknown;
    readonly sourceBytes: number | null;
    readonly sourceType: string;
    readonly stage: ThumbnailDrawStage;
    readonly storageKey: string;
  },
): Promise<void> {
  const outcome = await ctx.thumbnails
    .record({
      mimeType: null,
      rendererVersion: ctx.rendererVersion,
      status: "retryable",
      storageKey: input.storageKey,
    })
    .catch(() => null);
  ctx.recordRetryTime(input.storageKey, outcome?.nextRetryAtMs);
  ctx.draws.record({
    elapsedMs: input.elapsedMs,
    error: input.error,
    outcome: "failed",
    sourceBytes: input.sourceBytes,
    sourceType: input.sourceType,
    stage: input.stage,
  });
}

async function recordRefusal(
  ctx: CandidateRunnerContext,
  input: {
    readonly elapsedMs: number;
    readonly errorName: string | null;
    readonly reason: ThumbnailNotDrawnReason;
    readonly sourceBytes: number | null;
    readonly sourceType: string;
    readonly storageKey: string;
  },
): Promise<void> {
  await recordUnrenderable(ctx, input.storageKey);
  ctx.draws.record({
    elapsedMs: input.elapsedMs,
    errorName: input.errorName,
    outcome: "refused",
    reason: input.reason,
    sourceBytes: input.sourceBytes,
    sourceType: input.sourceType,
  });
}

async function storeRenderedImages(
  ctx: CandidateRunnerContext,
  input: {
    readonly encodedType: string;
    readonly images: ReadonlyArray<{
      readonly bytes: Uint8Array;
      readonly size: BlobThumbnailSize;
    }>;
    readonly renderMs: number;
    readonly reportedType: string;
    readonly sourceBytes: number;
    readonly startedAt: number;
    readonly storageKey: string;
  },
): Promise<void> {
  const storeStarted = readClock();
  try {
    await ctx.thumbnails.record({
      images: input.images,
      mimeType: input.encodedType,
      rendererVersion: ctx.rendererVersion,
      status: "ready",
      storageKey: input.storageKey,
    });
    ctx.recordRetryTime(input.storageKey, null);
  } catch (error) {
    if (ctx.signal.aborted) return;
    await recordRetryableFailure(ctx, {
      elapsedMs: readClock() - input.startedAt,
      error,
      sourceBytes: input.sourceBytes,
      sourceType: input.reportedType,
      stage: "store",
      storageKey: input.storageKey,
    });
    return;
  }
  if (ctx.signal.aborted) return;
  const thumbnailBytes = input.images.reduce(
    (sum, img) => sum + img.bytes.byteLength,
    0,
  );
  ctx.draws.record({
    elapsedMs: readClock() - input.startedAt,
    outcome: "drawn",
    renderMs: input.renderMs,
    sourceBytes: input.sourceBytes,
    sourceType: input.reportedType,
    storeMs: readClock() - storeStarted,
    thumbnailBytes,
    thumbnailType: reportedThumbnailSourceType(input.encodedType),
  });
}

async function renderAndStoreThumbnail(
  ctx: CandidateRunnerContext,
  input: {
    readonly reportedType: string;
    readonly source: BlobByteSource;
    readonly sourceType: string;
    readonly startedAt: number;
    readonly storageKey: string;
  },
): Promise<void> {
  const renderStarted = readClock();
  let rendered: Awaited<ReturnType<BlobThumbnailRenderer["render"]>>;
  try {
    rendered = await ctx.renderer.render({
      edges: THUMBNAIL_EDGES,
      mimeType: input.sourceType,
      signal: ctx.signal,
      source: input.source,
    });
  } catch (error) {
    if (ctx.signal.aborted) return;
    await recordRetryableFailure(ctx, {
      elapsedMs: readClock() - input.startedAt,
      error,
      sourceBytes: input.source.byteLength,
      sourceType: input.reportedType,
      stage: "render",
      storageKey: input.storageKey,
    });
    return;
  }
  if (ctx.signal.aborted) return;
  const renderMs = readClock() - renderStarted;

  if (rendered === null || "refused" in rendered) {
    const refusal = rendered
      ? reportedThumbnailRefusal(rendered)
      : { errorName: null, reason: "unspecified" as const };
    await recordRefusal(ctx, {
      elapsedMs: readClock() - input.startedAt,
      errorName: refusal.errorName,
      reason: refusal.reason,
      sourceBytes: input.source.byteLength,
      sourceType: input.reportedType,
      storageKey: input.storageKey,
    });
    return;
  }

  const images = THUMBNAIL_SIZES.flatMap((size, index) => {
    const bytes = rendered.images[index];
    return bytes && bytes.byteLength > 0 ? [{ bytes, size }] : [];
  });
  const encodedType = rendered.mimeType.trim();
  if (images.length !== THUMBNAIL_SIZES.length || encodedType.length === 0) {
    await recordRefusal(ctx, {
      elapsedMs: readClock() - input.startedAt,
      errorName: null,
      reason: "unusable",
      sourceBytes: input.source.byteLength,
      sourceType: input.reportedType,
      storageKey: input.storageKey,
    });
    return;
  }

  await storeRenderedImages(ctx, {
    encodedType,
    images,
    renderMs,
    reportedType: input.reportedType,
    sourceBytes: input.source.byteLength,
    startedAt: input.startedAt,
    storageKey: input.storageKey,
  });
}

export async function processThumbnailCandidate(
  ctx: CandidateRunnerContext,
  candidate: EngineBlobThumbnailCandidate,
): Promise<"processed" | "unheld"> {
  const startedAt = readClock();
  const sourceType = blobThumbnailSourceType(candidate.mimeType);
  const reportedType = reportedThumbnailSourceType(candidate.mimeType);
  if (!sourceType) {
    await recordUnrenderable(ctx, candidate.storageKey);
    return "processed";
  }
  if (candidate.byteLength > BLOB_THUMBNAIL_MAX_SOURCE_BYTES) {
    await recordRefusal(ctx, {
      elapsedMs: readClock() - startedAt,
      errorName: null,
      reason: "too-large",
      sourceBytes: candidate.byteLength,
      sourceType: reportedType,
      storageKey: candidate.storageKey,
    });
    return "processed";
  }

  let source: BlobByteSource | null;
  try {
    source = await ctx.blobStore.openByteSource(candidate.storageKey);
  } catch (error) {
    if (ctx.signal.aborted) return "processed";
    await recordRetryableFailure(ctx, {
      elapsedMs: readClock() - startedAt,
      error,
      sourceBytes: candidate.byteLength,
      sourceType: reportedType,
      stage: "read",
      storageKey: candidate.storageKey,
    });
    return "processed";
  }
  if (ctx.signal.aborted) return "processed";
  if (!source) {
    ctx.unheldKeys.add(candidate.storageKey);
    return "unheld";
  }
  if (source.byteLength > BLOB_THUMBNAIL_MAX_SOURCE_BYTES) {
    await recordRefusal(ctx, {
      elapsedMs: readClock() - startedAt,
      errorName: null,
      reason: "too-large",
      sourceBytes: source.byteLength,
      sourceType: reportedType,
      storageKey: candidate.storageKey,
    });
    return "processed";
  }

  ctx.onWorkStarted?.();
  await renderAndStoreThumbnail(ctx, {
    reportedType,
    source,
    sourceType,
    startedAt,
    storageKey: candidate.storageKey,
  });
  return "processed";
}
