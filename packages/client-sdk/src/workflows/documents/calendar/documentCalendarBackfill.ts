import {
  type DocumentProjectorRegistry,
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { ensureDocumentCalendarSchema } from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import {
  type ExecSql,
  resolveCanonicalExecSql,
} from "../../../data/sqlite/sqlSchema";
import {
  CALENDAR_BACKFILL_BATCH_SIZE,
  type DocumentCalendarBackfillProgress,
  indexOnePersistedCalendarDocument,
  listUnindexedCalendarCandidateIds,
  pruneOrphanedCalendarEntries,
  readCalendarIndexCounts,
  resolveIndexableCalendarKinds,
} from "./documentCalendarBackfillWorker";

export type { DocumentCalendarBackfillProgress };

export interface DocumentCalendarBackfillOptions {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  readonly onProgress?:
    | ((progress: DocumentCalendarBackfillProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DocumentCalendarBackfillStatus
  extends DocumentCalendarBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

interface CalendarBackfillCallerEntry {
  readonly onProgress?:
    | ((progress: DocumentCalendarBackfillProgress) => void)
    | undefined;
  readonly signal: AbortSignal | null;
}

interface ActiveCalendarBackfillRun {
  readonly callers: Set<CalendarBackfillCallerEntry>;
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly promise: Promise<DocumentCalendarBackfillStatus>;
}

interface ScopedCalendarIndexer {
  activeRun: ActiveCalendarBackfillRun | null;
}

const calendarIndexersByDatabase = new WeakMap<
  ExecSql,
  ScopedCalendarIndexer
>();

function getOrCreateDocumentCalendarIndexer(
  execSql: ExecSql,
): ScopedCalendarIndexer {
  const database = resolveCanonicalExecSql(execSql);
  let indexer = calendarIndexersByDatabase.get(database);
  if (!indexer) {
    indexer = { activeRun: null };
    calendarIndexersByDatabase.set(database, indexer);
  }
  return indexer;
}

function areAllCallersAborted(
  callers: ReadonlySet<CalendarBackfillCallerEntry>,
): boolean {
  if (callers.size === 0) {
    return false;
  }
  for (const caller of callers) {
    if (!caller.signal?.aborted) {
      return false;
    }
  }
  return true;
}

async function indexCalendarBackfillBatch(input: {
  readonly candidates: ReadonlyArray<string>;
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<string>;
  readonly shouldAbort: () => boolean;
}): Promise<{
  readonly aborted: boolean;
  readonly indexedInBatch: number;
  readonly lastLocalId: string | null;
}> {
  let indexedInBatch = 0;
  let lastLocalId: string | null = null;
  for (const localId of input.candidates) {
    if (input.shouldAbort()) {
      return { aborted: true, indexedInBatch, lastLocalId };
    }
    lastLocalId = localId;
    const indexed = await indexOnePersistedCalendarDocument({
      documentProjectors: input.documentProjectors,
      execSql: input.execSql,
      indexableKinds: input.indexableKinds,
      localId,
      shouldAbort: input.shouldAbort,
    });
    if (indexed) {
      indexedInBatch += 1;
    }
  }
  return { aborted: false, indexedInBatch, lastLocalId };
}

async function processCalendarBackfillBatches(input: {
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly emitProgress: (progress: DocumentCalendarBackfillProgress) => void;
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<string>;
  readonly initialCounts: DocumentCalendarBackfillProgress;
  readonly shouldAbort: () => boolean;
}): Promise<DocumentCalendarBackfillStatus> {
  const {
    documentProjectors,
    emitProgress,
    execSql,
    indexableKinds,
    initialCounts,
    shouldAbort,
  } = input;
  let afterLocalId: string | null = null;
  let indexedThisRun = 0;
  let indexedCount = initialCounts.indexedCount;
  const totalCount = initialCounts.totalCount;

  for (;;) {
    if (shouldAbort()) {
      return { aborted: true, indexedCount, indexedThisRun, totalCount };
    }
    const candidates = await listUnindexedCalendarCandidateIds(
      execSql,
      indexableKinds,
      afterLocalId,
    );
    if (candidates.length === 0) {
      break;
    }
    const batchResult = await indexCalendarBackfillBatch({
      candidates,
      documentProjectors,
      execSql,
      indexableKinds,
      shouldAbort,
    });
    afterLocalId = batchResult.lastLocalId ?? afterLocalId;
    indexedThisRun += batchResult.indexedInBatch;
    indexedCount = Math.min(
      totalCount,
      indexedCount + batchResult.indexedInBatch,
    );
    if (batchResult.aborted) {
      return { aborted: true, indexedCount, indexedThisRun, totalCount };
    }
    emitProgress({ indexedCount, totalCount });
    if (candidates.length < CALENDAR_BACKFILL_BATCH_SIZE) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  const finalCounts = await readCalendarIndexCounts(execSql, indexableKinds);
  emitProgress(finalCounts);
  return { ...finalCounts, aborted: false, indexedThisRun };
}

async function runCalendarBackfillLoop(input: {
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly emitProgress: (progress: DocumentCalendarBackfillProgress) => void;
  readonly execSql: ExecSql;
  readonly shouldAbort: () => boolean;
}): Promise<DocumentCalendarBackfillStatus> {
  const { documentProjectors, emitProgress, execSql, shouldAbort } = input;
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureDocumentCalendarSchema(execSql);

  const indexableKinds = resolveIndexableCalendarKinds(documentProjectors);
  if (indexableKinds.length === 0) {
    const empty = { indexedCount: 0, totalCount: 0 };
    emitProgress(empty);
    return { ...empty, aborted: false, indexedThisRun: 0 };
  }
  if (
    await pruneOrphanedCalendarEntries(execSql, indexableKinds, shouldAbort)
  ) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }

  const initialCounts = await readCalendarIndexCounts(execSql, indexableKinds);
  if (shouldAbort()) {
    return { ...initialCounts, aborted: true, indexedThisRun: 0 };
  }
  emitProgress(initialCounts);
  if (initialCounts.indexedCount >= initialCounts.totalCount) {
    return { ...initialCounts, aborted: false, indexedThisRun: 0 };
  }

  return processCalendarBackfillBatches({
    documentProjectors,
    emitProgress,
    execSql,
    indexableKinds,
    initialCounts,
    shouldAbort,
  });
}

function startCalendarBackfillRun(params: {
  readonly caller: CalendarBackfillCallerEntry;
  readonly documentProjectors: DocumentProjectorRegistry;
  readonly execSql: ExecSql;
  readonly indexer: ScopedCalendarIndexer;
}): ActiveCalendarBackfillRun {
  const { caller, documentProjectors, execSql, indexer } = params;
  const callers = new Set<CalendarBackfillCallerEntry>([caller]);
  const emitProgress = (progress: DocumentCalendarBackfillProgress) => {
    for (const entry of callers) {
      if (!entry.signal?.aborted) {
        entry.onProgress?.(progress);
      }
    }
  };
  const createdHandle: ActiveCalendarBackfillRun = {
    callers,
    documentProjectors,
    promise: Promise.resolve().then(async () => {
      try {
        return await runCalendarBackfillLoop({
          documentProjectors,
          emitProgress,
          execSql,
          shouldAbort: () => areAllCallersAborted(callers),
        });
      } finally {
        if (indexer.activeRun === createdHandle) {
          indexer.activeRun = null;
        }
      }
    }),
  };
  indexer.activeRun = createdHandle;
  return createdHandle;
}

function waitForPromiseOrAbort(
  promise: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  if (!signal) {
    return settled;
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void settled.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * Lazily ensure and incrementally sync the encrypted local calendar index for
 * hydrated documents whose document kind declares a calendar extractor and
 * whose `snapshot_end_version` changed since their last indexing pass.
 * Single-flights per database so concurrent callers share one background pass.
 */
export async function backfillDocumentCalendarIndex(
  execSql: ExecSql,
  options: DocumentCalendarBackfillOptions = {},
): Promise<DocumentCalendarBackfillStatus> {
  const indexer = getOrCreateDocumentCalendarIndexer(execSql);
  const resolvedProjectors = resolveDocumentProjectorRegistry(
    options.documentProjectors ?? defaultDocumentProjectorRegistry,
  );
  const caller: CalendarBackfillCallerEntry = {
    onProgress: options.onProgress,
    signal: options.signal ?? null,
  };

  for (;;) {
    if (options.signal?.aborted) {
      return {
        aborted: true,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      };
    }
    const existing = indexer.activeRun;
    if (existing && existing.documentProjectors !== resolvedProjectors) {
      await waitForPromiseOrAbort(existing.promise, options.signal);
      continue;
    }
    let runHandle: ActiveCalendarBackfillRun;
    if (existing) {
      existing.callers.add(caller);
      runHandle = existing;
    } else {
      runHandle = startCalendarBackfillRun({
        caller,
        documentProjectors: resolvedProjectors,
        execSql,
        indexer,
      });
    }
    let result: DocumentCalendarBackfillStatus;
    try {
      result = await runHandle.promise;
    } finally {
      runHandle.callers.delete(caller);
    }
    if (!result.aborted || options.signal?.aborted) {
      return result;
    }
  }
}

export { ensureDocumentCalendarSchema };
