import {
  type DocumentProjectorRegistry,
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { ensureDocumentCalendarSchema } from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import { waitForRead } from "../../../data/shared/waitForRead";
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
  readCalendarIndexPassState,
  resolveIndexableCalendarKinds,
} from "./documentCalendarBackfillWorker";

export type { DocumentCalendarBackfillProgress };

export interface DocumentCalendarBackfillOptions {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  /**
   * Do not join a run that began before this call: wait for it, then start or
   * join a later one, so the result covers every document saved before the
   * call. Without it, a caller joins whichever run is in progress.
   */
  readonly fresh?: boolean | undefined;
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
  /** This run's position among the database's runs, counted from 1. */
  readonly sequence: number;
}

interface ScopedCalendarIndexer {
  activeRun: ActiveCalendarBackfillRun | null;
  startedRuns: number;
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
    indexer = { activeRun: null, startedRuns: 0 };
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
  let listedCandidates = 0;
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
    listedCandidates += candidates.length;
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

  // Only a pass that listed no candidate ends on the counts it started
  // from. A candidate that was listed and not indexed was deleted, shelved,
  // or indexed by another writer meanwhile, and each of those moves a count.
  const finalCounts =
    listedCandidates === 0
      ? initialCounts
      : await readCalendarIndexCounts(execSql, indexableKinds);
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
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }

  // One scan gives the counts and says whether any entry needs pruning, so a
  // pass with nothing to do reads the index once.
  const { orphanCount, ...initialCounts } = await readCalendarIndexPassState(
    execSql,
    indexableKinds,
  );
  if (
    shouldAbort() ||
    (orphanCount > 0 &&
      (await pruneOrphanedCalendarEntries(
        execSql,
        indexableKinds,
        shouldAbort,
      )))
  ) {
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
  indexer.startedRuns += 1;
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
    sequence: indexer.startedRuns,
  };
  indexer.activeRun = createdHandle;
  return createdHandle;
}

/** A run another caller may share: same projectors, begun late enough. */
function canJoin(
  run: ActiveCalendarBackfillRun,
  documentProjectors: DocumentProjectorRegistry,
  firstJoinableRun: number,
): boolean {
  return (
    run.documentProjectors === documentProjectors &&
    run.sequence >= firstJoinableRun
  );
}

/**
 * Lazily ensure and incrementally sync the encrypted local calendar index for
 * hydrated documents whose document kind declares a calendar extractor and
 * whose `snapshot_end_version` changed since their last indexing pass.
 * Single-flights per database so concurrent callers share one background pass;
 * a `fresh` caller shares only a pass that began after its call.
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

  // Runs numbered below this began before the call, so a fresh caller skips them.
  const firstJoinableRun = options.fresh ? indexer.startedRuns + 1 : 0;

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
    if (existing && !canJoin(existing, resolvedProjectors, firstJoinableRun)) {
      // Waiting ends early on abort; the loop then returns aborted.
      await waitForRead(existing.promise, options.signal).catch(
        () => undefined,
      );
      continue;
    }
    const runHandle =
      existing ??
      startCalendarBackfillRun({
        caller,
        documentProjectors: resolvedProjectors,
        execSql,
        indexer,
      });
    runHandle.callers.add(caller);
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
