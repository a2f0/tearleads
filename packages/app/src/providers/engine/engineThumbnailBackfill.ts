import type {
  BlobStore,
  EngineClient,
  ThumbnailBackend,
  ThumbnailBackfillRunContext,
  Thumbnails,
} from "@tearleads/client-sdk";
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
  readonly now?: (() => number) | undefined;
  readonly rendererVersion?: number | undefined;
  readonly thumbnailsFacade: Pick<
    Thumbnails,
    "bindBackend" | "requestBackfill"
  >;
}

interface BackfillTimers {
  readonly clearAll: () => void;
  readonly scheduleDrain: () => void;
  readonly scheduleRetryWakeup: (targetMs: number) => void;
}

function createBackfillTimers(input: {
  readonly debounceMs: number;
  readonly isDisposed: () => boolean;
  readonly now: () => number;
  readonly requestBackfill: () => void;
}): BackfillTimers {
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledRetryAtMs: number | null = null;

  const clearDrain = () => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };
  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    scheduledRetryAtMs = null;
  };

  return {
    clearAll: () => {
      clearDrain();
      clearRetry();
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
    scheduleRetryWakeup: (targetMs) => {
      if (input.isDisposed()) return;
      if (scheduledRetryAtMs !== null && scheduledRetryAtMs <= targetMs) return;
      clearRetry();
      scheduledRetryAtMs = targetMs;
      const delayMs = Math.max(
        MIN_RETRY_WAKEUP_DELAY_MS,
        targetMs - input.now(),
      );
      retryTimer = setTimeout(() => {
        retryTimer = null;
        scheduledRetryAtMs = null;
        if (!input.isDisposed()) {
          input.requestBackfill();
        }
      }, delayMs);
    },
  };
}

interface PassProgress {
  done: number;
  earliestRetryAtMs: number | null;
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
      input.progress.done += 1;
      input.onProgress(input.progress.done, input.progress.total);
    }
  }
  return lastKey;
}

async function drainThumbnailBackfillPass(input: {
  readonly blobStore: BlobStore;
  readonly isDisposed: () => boolean;
  readonly pass: ThumbnailBackfillRunContext;
  readonly rendererVersion: number;
  readonly runOwnMutation: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly scheduleRetryWakeup: (targetMs: number) => void;
  readonly thumbnails: EngineThumbnailService;
  readonly unheldKeys: Set<string>;
}): Promise<void> {
  const isStopped = () => input.isDisposed() || input.pass.signal.aborted;
  const draws = input.pass.startDraws("backfill");
  const progress: PassProgress = { done: 0, earliestRetryAtMs: null, total: 0 };
  const ctx: CandidateRunnerContext = {
    blobStore: input.blobStore,
    draws,
    recordRetryTime: (nextRetryAtMs) => {
      if (typeof nextRetryAtMs !== "number") return;
      if (
        progress.earliestRetryAtMs === null ||
        nextRetryAtMs < progress.earliestRetryAtMs
      ) {
        progress.earliestRetryAtMs = nextRetryAtMs;
      }
    },
    renderer: input.pass.renderer,
    rendererVersion: input.rendererVersion,
    runOwnMutation: input.runOwnMutation,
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
        input.pass.onProgress(0, progress.total);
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
  }

  if (!isStopped() && progress.earliestRetryAtMs !== null) {
    input.scheduleRetryWakeup(progress.earliestRetryAtMs);
  }
}

/**
 * Binds an open Rust `EngineClient` to `tearleads.thumbnails` so display reads,
 * Settings backfill progress, Clear Cache, draw logging, failure diagnostics,
 * retry cooldown wake-ups, and slice-triggered rescans all share one lifecycle.
 */
export function bindEngineThumbnails(
  options: BindEngineThumbnailsOptions,
): () => void {
  const {
    databaseKey = "engine",
    debounceMs = DRAIN_DEBOUNCE_MS,
    engineClient,
    now = () => Date.now(),
    rendererVersion = APP_THUMBNAIL_RENDERER_VERSION,
    thumbnailsFacade,
  } = options;
  const blobStore = getOrCreateEngineBlobStore(engineClient);
  const thumbnails = getOrCreateEngineThumbnails(engineClient);
  const unheldKeys = new Set<string>();
  let disposed = false;
  let ownMutationDepth = 0;

  const timers = createBackfillTimers({
    debounceMs,
    isDisposed: () => disposed,
    now,
    requestBackfill: () => thumbnailsFacade.requestBackfill(),
  });
  const runOwnMutation = async <T>(operation: () => Promise<T>): Promise<T> => {
    ownMutationDepth += 1;
    try {
      return await operation();
    } finally {
      ownMutationDepth -= 1;
    }
  };

  const backend: ThumbnailBackend = {
    clear: async () => {
      timers.clearAll();
      unheldKeys.clear();
      return runOwnMutation(() => thumbnails.clear());
    },
    read: (storageKey, size) => thumbnails.read(storageKey, size),
    runBackfillPass: (pass) =>
      drainThumbnailBackfillPass({
        blobStore,
        isDisposed: () => disposed,
        pass,
        rendererVersion,
        runOwnMutation,
        scheduleRetryWakeup: timers.scheduleRetryWakeup,
        thumbnails,
        unheldKeys,
      }),
    subscribeChanges: (listener) => thumbnails.subscribeChanges(listener),
  };

  const onExternalSlice = () => {
    unheldKeys.clear();
    timers.scheduleDrain();
  };
  const onDocumentSlice = () => {
    if (ownMutationDepth > 0) return;
    onExternalSlice();
  };

  const unsubExplorer = engineClient.subscribe("explorer", onDocumentSlice);
  const unsubSession = engineClient.subscribe(
    "document-session",
    onDocumentSlice,
  );
  const unsubQueues = engineClient.subscribe("sync-queues", onExternalSlice);
  const unbindBackend = thumbnailsFacade.bindBackend(databaseKey, backend);

  return () => {
    disposed = true;
    timers.clearAll();
    unsubExplorer();
    unsubSession();
    unsubQueues();
    unbindBackend();
  };
}
