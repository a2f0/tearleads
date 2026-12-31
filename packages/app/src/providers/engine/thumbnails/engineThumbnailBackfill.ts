import type {
  BlobStore,
  EngineClient,
  ThumbnailBackend,
  ThumbnailBackfillRunContext,
  Thumbnails,
} from "@tearleads/client-sdk";
import { subscribeEngineDocumentListChanges } from "../useEngineSlice";
import {
  type CandidateRunnerContext,
  processThumbnailCandidate,
} from "./engineThumbnailCandidate";
import {
  type EngineThumbnailService,
  getOrCreateEngineBlobStore,
  getOrCreateEngineThumbnails,
} from "./engineThumbnails";

/**
 * Bumped whenever the app's thumbnail renderer gains support for a format or
 * fixes a bug that previously marked attachments `unrenderable`.
 */
export const APP_THUMBNAIL_RENDERER_VERSION = 1;

const CANDIDATE_BATCH_LIMIT = 24;
const DRAIN_DEBOUNCE_MS = 100;
const MIN_RETRY_WAKEUP_DELAY_MS = 1_000;

export interface BindEngineThumbnailsOptions {
  readonly databaseKey?: string | undefined;
  readonly debounceMs?: number | undefined;
  readonly engineClient: EngineClient;
  readonly minRetryDelayMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly rendererVersion?: number | undefined;
  readonly thumbnailsFacade: Pick<
    Thumbnails,
    "backfill" | "bindBackend" | "requestBackfill"
  >;
}

interface BackfillScheduler {
  readonly armRetryTimer: () => void;
  readonly clearAll: () => void;
  readonly scheduleDrain: () => void;
  readonly updateRetryTime: (
    storageKey: string,
    nextRetryAtMs: number | null | undefined,
  ) => void;
}

function earliestPendingRetryAt(
  pendingRetries: ReadonlyMap<string, number>,
): number | null {
  let earliest: number | null = null;
  for (const targetMs of pendingRetries.values()) {
    if (earliest === null || targetMs < earliest) {
      earliest = targetMs;
    }
  }
  return earliest;
}

function createBackfillScheduler(input: {
  readonly debounceMs: number;
  readonly isDisposed: () => boolean;
  readonly minRetryDelayMs: number;
  readonly now: () => number;
  readonly requestBackfill: () => void;
}): BackfillScheduler {
  const pendingRetries = new Map<string, number>();
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledRetryAtMs: number | null = null;

  const clearDrain = () => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };
  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    scheduledRetryAtMs = null;
  };
  const armRetryTimer = () => {
    if (input.isDisposed()) return;
    const earliest = earliestPendingRetryAt(pendingRetries);
    if (earliest === null) {
      clearRetryTimer();
      return;
    }
    if (scheduledRetryAtMs === earliest && retryTimer !== null) return;
    clearRetryTimer();
    scheduledRetryAtMs = earliest;
    const delayMs = Math.max(input.minRetryDelayMs, earliest - input.now());
    retryTimer = setTimeout(() => {
      retryTimer = null;
      scheduledRetryAtMs = null;
      if (input.isDisposed()) return;
      const cutoff = Math.max(input.now(), earliest);
      for (const [key, dueAt] of Array.from(pendingRetries.entries())) {
        if (dueAt <= cutoff) {
          pendingRetries.delete(key);
        }
      }
      armRetryTimer();
      input.requestBackfill();
    }, delayMs);
  };

  return {
    armRetryTimer,
    clearAll: () => {
      clearDrain();
      clearRetryTimer();
      pendingRetries.clear();
    },
    scheduleDrain: () => {
      if (input.isDisposed()) return;
      clearDrain();
      drainTimer = setTimeout(() => {
        drainTimer = null;
        if (!input.isDisposed()) {
          input.requestBackfill();
        }
      }, input.debounceMs);
    },
    updateRetryTime: (storageKey, nextRetryAtMs) => {
      if (typeof nextRetryAtMs === "number") {
        pendingRetries.set(storageKey, nextRetryAtMs);
      } else {
        pendingRetries.delete(storageKey);
      }
    },
  };
}

interface PassProgress {
  done: number;
  reported: boolean;
  total: number;
}

async function processCandidatePage(input: {
  readonly candidates: ReadonlyArray<
    Awaited<
      ReturnType<EngineThumbnailService["listCandidates"]>
    >["candidates"][number]
  >;
  readonly ctx: CandidateRunnerContext;
  readonly isStopped: () => boolean;
  readonly onProgress: (done: number, total: number) => void;
  readonly progress: PassProgress;
}): Promise<string | null> {
  let lastKey: string | null = null;
  for (const candidate of input.candidates) {
    if (input.isStopped()) break;
    lastKey = candidate.storageKey;
    if (input.ctx.unheldKeys.has(candidate.storageKey)) {
      input.progress.total = Math.max(
        input.progress.done,
        input.progress.total - 1,
      );
      continue;
    }
    const outcome = await processThumbnailCandidate(input.ctx, candidate);
    if (input.isStopped()) break;
    if (outcome === "unheld") {
      input.progress.total = Math.max(
        input.progress.done,
        input.progress.total - 1,
      );
    } else {
      input.progress.reported = true;
      input.progress.done += 1;
      input.onProgress(input.progress.done, input.progress.total);
    }
  }
  return lastKey;
}

async function drainThumbnailBackfillPass(input: {
  readonly armRetryTimer: () => void;
  readonly blobStore: BlobStore;
  readonly isDisposed: () => boolean;
  readonly pass: ThumbnailBackfillRunContext;
  readonly rendererVersion: number;
  readonly thumbnails: EngineThumbnailService;
  readonly unheldKeys: Set<string>;
  readonly updateRetryTime: (
    storageKey: string,
    nextRetryAtMs: number | null | undefined,
  ) => void;
}): Promise<void> {
  const isStopped = () => input.isDisposed() || input.pass.signal.aborted;
  const draws = input.pass.startDraws("backfill");
  const progress: PassProgress = { done: 0, reported: false, total: 0 };
  const ctx: CandidateRunnerContext = {
    blobStore: input.blobStore,
    draws,
    onWorkStarted: () => {
      if (!progress.reported) {
        progress.reported = true;
        input.pass.onProgress(progress.done, progress.total);
      }
    },
    recordRetryTime: input.updateRetryTime,
    renderer: input.pass.renderer,
    rendererVersion: input.rendererVersion,
    signal: input.pass.signal,
    thumbnails: input.thumbnails,
    unheldKeys: input.unheldKeys,
  };

  let initializedTotal = false;
  let after: string | null = null;
  try {
    while (!isStopped()) {
      const page = await input.thumbnails.listCandidates({
        after,
        limit: CANDIDATE_BATCH_LIMIT,
        rendererVersion: input.rendererVersion,
      });
      if (isStopped() || page.candidates.length === 0) break;
      if (!initializedTotal) {
        initializedTotal = true;
        progress.total = page.totalCount;
      }
      after = await processCandidatePage({
        candidates: page.candidates,
        ctx,
        isStopped,
        onProgress: input.pass.onProgress,
        progress,
      });
      if (page.candidates.length < CANDIDATE_BATCH_LIMIT) break;
    }
  } finally {
    draws.finish();
    if (!input.isDisposed()) {
      input.armRetryTimer();
    }
  }
}

/**
 * Binds an open Rust `EngineClient` to `tearleads.thumbnails` so display reads,
 * Settings backfill progress, Clear Cache, draw logging, failure diagnostics,
 * retry cooldown wake-ups, and attachment-driven rescans share one lifecycle.
 */
export function bindEngineThumbnails(
  options: BindEngineThumbnailsOptions,
): () => void {
  const {
    databaseKey = "engine",
    debounceMs = DRAIN_DEBOUNCE_MS,
    engineClient,
    minRetryDelayMs = MIN_RETRY_WAKEUP_DELAY_MS,
    now = () => Date.now(),
    rendererVersion = APP_THUMBNAIL_RENDERER_VERSION,
    thumbnailsFacade,
  } = options;
  const blobStore = getOrCreateEngineBlobStore(engineClient);
  const thumbnails = getOrCreateEngineThumbnails(engineClient);
  const unheldKeys = new Set<string>();
  let disposed = false;

  const scheduler = createBackfillScheduler({
    debounceMs,
    isDisposed: () => disposed,
    minRetryDelayMs,
    now,
    requestBackfill: () => thumbnailsFacade.requestBackfill(),
  });

  const backend: ThumbnailBackend = {
    clear: async () => {
      scheduler.clearAll();
      unheldKeys.clear();
      return thumbnails.clear();
    },
    read: (storageKey, size) => thumbnails.read(storageKey, size),
    runBackfillPass: (pass) =>
      drainThumbnailBackfillPass({
        armRetryTimer: scheduler.armRetryTimer,
        blobStore,
        isDisposed: () => disposed,
        pass,
        rendererVersion,
        thumbnails,
        unheldKeys,
        updateRetryTime: scheduler.updateRetryTime,
      }),
    subscribeChanges: (listener) => thumbnails.subscribeChanges(listener),
  };

  // Every attachment write, download hydration, recovery, backup restore, and
  // seed invalidates both `explorer` and `sync-queues`, whereas thumbnail-only
  // writes bump `explorer` + `document-session` without `sync-queues` and empty
  // sync status ticks bump `runtime` + `sync-queues` + `system-monitor` without
  // `explorer`. Observing only paired invalidations avoids self-triggered scans,
  // sync-tick churn, and unnecessary `getSliceSnapshot` reads.
  const unsubChanges = subscribeEngineDocumentListChanges(engineClient, () => {
    unheldKeys.clear();
    scheduler.scheduleDrain();
  });
  const unsubStaleEvictions = thumbnails.subscribeStaleEvictions(
    (storageKey) => {
      unheldKeys.delete(storageKey);
      scheduler.scheduleDrain();
    },
    {
      canRedraw: () => !disposed && thumbnailsFacade.backfill.status !== "off",
    },
  );
  const unbindBackend = thumbnailsFacade.bindBackend(databaseKey, backend);

  return () => {
    disposed = true;
    scheduler.clearAll();
    unsubChanges();
    unsubStaleEvictions();
    unbindBackend();
  };
}
