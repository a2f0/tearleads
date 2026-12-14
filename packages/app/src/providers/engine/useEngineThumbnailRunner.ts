import {
  BLOB_THUMBNAIL_EDGES,
  type BlobThumbnailSize,
  type EngineClient,
  isBlobThumbnailSourceType,
} from "@tearleads/client-sdk";
import type { EngineBlobThumbnailCandidate } from "@tearleads/core/engine-wasm";
import { useEffect } from "react";
import { createAppThumbnailRenderer } from "../sdk/thumbnails/appThumbnailRenderer";
import {
  loadThumbnailsEnabled,
  subscribeThumbnailsEnabled,
  THUMBNAILS_STORAGE_KEY,
} from "../sdk/thumbnails/thumbnailPreference";
import {
  getOrCreateEngineBlobStore,
  getOrCreateEngineThumbnails,
} from "./engineThumbnails";

const CANDIDATE_BATCH_LIMIT = 24;
const DRAIN_DEBOUNCE_MS = 100;
const THUMBNAIL_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const THUMBNAIL_SIZES: ReadonlyArray<BlobThumbnailSize> = ["small", "large"];

function normalizeThumbnailMimeType(mimeType: string | null): string | null {
  const essence = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return isBlobThumbnailSourceType(essence) ? essence : null;
}

type AppThumbnailRenderer = NonNullable<
  ReturnType<typeof createAppThumbnailRenderer>
>;
type EngineBlobStore = ReturnType<typeof getOrCreateEngineBlobStore>;
type EngineThumbnails = ReturnType<typeof getOrCreateEngineThumbnails>;
type OpenedByteSource = NonNullable<
  Awaited<ReturnType<EngineBlobStore["openByteSource"]>>
>;

interface ThumbnailRunnerContext {
  readonly blobStore: EngineBlobStore;
  readonly edges: ReadonlyArray<number>;
  readonly isDisposed: () => boolean;
  readonly renderer: AppThumbnailRenderer;
  readonly thumbnails: EngineThumbnails;
}

function shouldContinueThumbnails(
  ctx: ThumbnailRunnerContext,
  signal: AbortSignal,
): boolean {
  return !ctx.isDisposed() && !signal.aborted && loadThumbnailsEnabled();
}

async function recordUnrenderableThumbnail(
  thumbnails: EngineThumbnails,
  storageKey: string,
): Promise<void> {
  await thumbnails.record({
    mimeType: null,
    status: "unrenderable",
    storageKey,
  });
}

async function renderAndRecordThumbnail(
  ctx: ThumbnailRunnerContext,
  storageKey: string,
  sourceType: string,
  source: OpenedByteSource,
  signal: AbortSignal,
): Promise<void> {
  try {
    const rendered = await ctx.renderer.render({
      edges: ctx.edges,
      mimeType: sourceType,
      signal,
      source,
    });
    if (!shouldContinueThumbnails(ctx, signal) || rendered === null) {
      return;
    }
    if ("refused" in rendered) {
      await recordUnrenderableThumbnail(ctx.thumbnails, storageKey);
      return;
    }
    const images = THUMBNAIL_SIZES.flatMap((size, index) => {
      const bytes = rendered.images[index];
      return bytes ? [{ bytes, size }] : [];
    });
    if (images.length !== THUMBNAIL_SIZES.length) {
      return;
    }
    await ctx.thumbnails.record({
      images,
      mimeType: rendered.mimeType,
      status: "ready",
      storageKey,
    });
  } catch {
    if (!signal.aborted && !ctx.isDisposed()) {
      await recordUnrenderableThumbnail(ctx.thumbnails, storageKey).catch(
        () => undefined,
      );
    }
  }
}

async function processThumbnailCandidate(
  ctx: ThumbnailRunnerContext,
  candidate: EngineBlobThumbnailCandidate,
  signal: AbortSignal,
): Promise<void> {
  const sourceType = normalizeThumbnailMimeType(candidate.mimeType);
  if (!sourceType) {
    await recordUnrenderableThumbnail(ctx.thumbnails, candidate.storageKey);
    return;
  }
  const source = await ctx.blobStore.openByteSource(candidate.storageKey);
  if (!shouldContinueThumbnails(ctx, signal)) {
    return;
  }
  if (!source || source.byteLength > THUMBNAIL_MAX_SOURCE_BYTES) {
    if (source) {
      await recordUnrenderableThumbnail(ctx.thumbnails, candidate.storageKey);
    }
    return;
  }
  await renderAndRecordThumbnail(
    ctx,
    candidate.storageKey,
    sourceType,
    source,
    signal,
  );
}

async function drainThumbnailCandidatePages(
  ctx: ThumbnailRunnerContext,
  signal: AbortSignal,
): Promise<void> {
  let after: string | null = null;
  while (shouldContinueThumbnails(ctx, signal)) {
    const page = await ctx.thumbnails.listCandidates({
      after,
      limit: CANDIDATE_BATCH_LIMIT,
    });
    if (ctx.isDisposed() || signal.aborted || page.candidates.length === 0) {
      break;
    }
    for (const candidate of page.candidates) {
      if (!shouldContinueThumbnails(ctx, signal)) {
        break;
      }
      await processThumbnailCandidate(ctx, candidate, signal);
      after = candidate.storageKey;
    }
    if (page.candidates.length < CANDIDATE_BATCH_LIMIT) {
      break;
    }
  }
}

function subscribeThumbnailTriggers(
  engineClient: EngineClient,
  scheduleDrain: () => void,
  handlePreferenceChange: (nextEnabled: boolean) => void,
): () => void {
  const unsubPref = subscribeThumbnailsEnabled(handlePreferenceChange);
  const unsubExplorer = engineClient.subscribe("explorer", scheduleDrain);
  const unsubSession = engineClient.subscribe(
    "document-session",
    scheduleDrain,
  );
  const unsubQueues = engineClient.subscribe("sync-queues", scheduleDrain);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THUMBNAILS_STORAGE_KEY) {
      handlePreferenceChange(loadThumbnailsEnabled());
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    unsubPref();
    unsubExplorer();
    unsubSession();
    unsubQueues();
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

function startEngineThumbnailRunner(
  engineClient: EngineClient,
  renderer: AppThumbnailRenderer,
): () => void {
  let disposed = false;
  let draining = false;
  let rerunRequested = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;

  const ctx: ThumbnailRunnerContext = {
    blobStore: getOrCreateEngineBlobStore(engineClient),
    edges: THUMBNAIL_SIZES.map((size) => BLOB_THUMBNAIL_EDGES[size]),
    isDisposed: () => disposed,
    renderer,
    thumbnails: getOrCreateEngineThumbnails(engineClient),
  };

  const clearScheduledDrain = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const runDrain = async () => {
    if (disposed || !loadThumbnailsEnabled()) {
      return;
    }
    if (draining) {
      rerunRequested = true;
      return;
    }
    draining = true;
    const controller = new AbortController();
    activeAbort = controller;
    try {
      await drainThumbnailCandidatePages(ctx, controller.signal);
    } catch {
      // Closed engine or transient query errors settle quietly until the next trigger.
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
      draining = false;
      const shouldRerun =
        rerunRequested && !disposed && loadThumbnailsEnabled();
      rerunRequested = false;
      if (shouldRerun) {
        scheduleDrain();
      }
    }
  };

  const scheduleDrain = () => {
    if (disposed || !loadThumbnailsEnabled()) {
      return;
    }
    clearScheduledDrain();
    timerId = setTimeout(() => {
      timerId = null;
      void runDrain();
    }, DRAIN_DEBOUNCE_MS);
  };

  const handlePreferenceChange = (nextEnabled: boolean) => {
    if (!nextEnabled) {
      activeAbort?.abort();
      clearScheduledDrain();
      return;
    }
    scheduleDrain();
  };

  const unsubscribeTriggers = subscribeThumbnailTriggers(
    engineClient,
    scheduleDrain,
    handlePreferenceChange,
  );
  scheduleDrain();

  return () => {
    disposed = true;
    activeAbort?.abort();
    clearScheduledDrain();
    unsubscribeTriggers();
  };
}

/**
 * Background thumbnail generator for `"rust-engine"` mode. Watches the
 * device-wide thumbnail preference (`loadThumbnailsEnabled`, Settings toggle,
 * and cross-tab `storage` events) plus Rust slice invalidations, drains
 * `listBlobsNeedingThumbnails`, renders small/large thumbnails from the engine
 * blob store via `createAppThumbnailRenderer`, and records results back through
 * `recordBlobThumbnail`.
 */
export function useEngineThumbnailRunner(input: {
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
}): void {
  const { enabled, engineClient } = input;

  useEffect(() => {
    if (!enabled || !engineClient) {
      return undefined;
    }
    const renderer = createAppThumbnailRenderer();
    if (!renderer) {
      return undefined;
    }
    return startEngineThumbnailRunner(engineClient, renderer);
  }, [enabled, engineClient]);
}
