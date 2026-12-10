import {
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { ensureDocumentSearchSchema } from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { waitForRead } from "../../../data/shared/waitForRead";
import {
  type ExecSql,
  resolveCanonicalExecSql,
} from "../../../data/sqlite/sqlSchema";
import {
  BACKFILL_BATCH_SIZE,
  type DocumentSearchBackfillProgress,
  indexOnePersistedDocument,
  listUnindexedCandidateIds,
  pruneOrphanedSearchEntries,
  readSearchIndexCounts,
  readSearchIndexPassState,
} from "./documentSearchBackfillWorker";

export type { DocumentSearchBackfillProgress };

export interface DocumentSearchBackfillOptions {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  /**
   * Do not join a run that began before this call: wait for it, then start or
   * join a later one, so the result covers every document saved before the
   * call. Without it, a caller joins whichever run is in progress.
   */
  readonly fresh?: boolean | undefined;
  readonly onProgress?:
    | ((progress: DocumentSearchBackfillProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DocumentSearchBackfillStatus
  extends DocumentSearchBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

interface BackfillCallerEntry {
  readonly onProgress?:
    | ((progress: DocumentSearchBackfillProgress) => void)
    | undefined;
  readonly signal: AbortSignal | null;
}

interface ActiveBackfillRun {
  readonly callers: Set<BackfillCallerEntry>;
  readonly promise: Promise<DocumentSearchBackfillStatus>;
  /** This run's position among the database's runs, counted from 1. */
  readonly sequence: number;
}

interface ScopedSearchIndexer {
  activeRun: ActiveBackfillRun | null;
  startedRuns: number;
}

const searchIndexersByDatabase = new WeakMap<ExecSql, ScopedSearchIndexer>();

function getOrCreateDocumentSearchIndexer(
  execSql: ExecSql,
): ScopedSearchIndexer {
  const database = resolveCanonicalExecSql(execSql);
  let indexer = searchIndexersByDatabase.get(database);
  if (!indexer) {
    indexer = { activeRun: null, startedRuns: 0 };
    searchIndexersByDatabase.set(database, indexer);
  }
  return indexer;
}

function areAllCallersAborted(
  callers: ReadonlySet<BackfillCallerEntry>,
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

type ResolvedDocumentProjectors = ReturnType<
  typeof resolveDocumentProjectorRegistry
>;

async function indexBackfillBatch(input: {
  readonly candidates: ReadonlyArray<string>;
  readonly documentProjectors: ResolvedDocumentProjectors;
  readonly execSql: ExecSql;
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
    const indexed = await indexOnePersistedDocument({
      documentProjectors: input.documentProjectors,
      execSql: input.execSql,
      localId,
      shouldAbort: input.shouldAbort,
    });
    if (indexed) {
      indexedInBatch += 1;
    }
  }
  return { aborted: false, indexedInBatch, lastLocalId };
}

/** Indexes every listed candidate, batch by batch, from `initialCounts`. */
async function processBackfillBatches(input: {
  readonly documentProjectors: ResolvedDocumentProjectors;
  readonly emitProgress: (progress: DocumentSearchBackfillProgress) => void;
  readonly execSql: ExecSql;
  readonly initialCounts: DocumentSearchBackfillProgress;
  readonly shouldAbort: () => boolean;
}): Promise<DocumentSearchBackfillStatus> {
  const {
    documentProjectors,
    emitProgress,
    execSql,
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
    const candidates = await listUnindexedCandidateIds(execSql, afterLocalId);
    if (candidates.length === 0) {
      break;
    }
    listedCandidates += candidates.length;
    const batchResult = await indexBackfillBatch({
      candidates,
      documentProjectors,
      execSql,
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
    if (candidates.length < BACKFILL_BATCH_SIZE) {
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
      : await readSearchIndexCounts(execSql);
  emitProgress(finalCounts);
  return { ...finalCounts, aborted: false, indexedThisRun };
}

async function runBackfillLoop(input: {
  readonly documentProjectors: ResolvedDocumentProjectors;
  readonly emitProgress: (progress: DocumentSearchBackfillProgress) => void;
  readonly execSql: ExecSql;
  readonly shouldAbort: () => boolean;
}): Promise<DocumentSearchBackfillStatus> {
  const { documentProjectors, emitProgress, execSql, shouldAbort } = input;
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureDocumentSearchSchema(execSql);
  if (shouldAbort()) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }

  // One scan gives the counts and says whether any entry needs pruning, so a
  // pass with nothing to do reads the index once.
  const { orphanCount, ...initialCounts } =
    await readSearchIndexPassState(execSql);
  if (
    shouldAbort() ||
    (orphanCount > 0 &&
      (await pruneOrphanedSearchEntries(execSql, shouldAbort)))
  ) {
    return { ...initialCounts, aborted: true, indexedThisRun: 0 };
  }
  emitProgress(initialCounts);
  if (initialCounts.indexedCount >= initialCounts.totalCount) {
    return { ...initialCounts, aborted: false, indexedThisRun: 0 };
  }

  return processBackfillBatches({
    documentProjectors,
    emitProgress,
    execSql,
    initialCounts,
    shouldAbort,
  });
}

function joinOrStartBackfillRun(params: {
  readonly caller: BackfillCallerEntry;
  readonly documentProjectors:
    | DocumentSearchBackfillOptions["documentProjectors"]
    | undefined;
  readonly execSql: ExecSql;
  readonly indexer: ScopedSearchIndexer;
}): ActiveBackfillRun {
  const { caller, execSql, indexer } = params;
  if (indexer.activeRun) {
    indexer.activeRun.callers.add(caller);
    return indexer.activeRun;
  }

  const callers = new Set<BackfillCallerEntry>([caller]);
  const emitProgress = (progress: DocumentSearchBackfillProgress) => {
    for (const entry of callers) {
      if (!entry.signal?.aborted) {
        entry.onProgress?.(progress);
      }
    }
  };
  const documentProjectors = resolveDocumentProjectorRegistry(
    params.documentProjectors ?? defaultDocumentProjectorRegistry,
  );
  indexer.startedRuns += 1;
  const createdHandle: ActiveBackfillRun = {
    callers,
    promise: Promise.resolve().then(async () => {
      try {
        return await runBackfillLoop({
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

/**
 * Lazily ensure and incrementally sync the encrypted local hybrid FTS5 search
 * index for hydrated documents that have not been indexed yet or whose
 * `snapshot_end_version` changed since their last indexing pass. Single-flights
 * per database so concurrent callers share one background pass; a `fresh`
 * caller shares only a pass that began after its call.
 */
export async function backfillDocumentSearchIndex(
  execSql: ExecSql,
  options: DocumentSearchBackfillOptions = {},
): Promise<DocumentSearchBackfillStatus> {
  const indexer = getOrCreateDocumentSearchIndexer(execSql);
  const caller: BackfillCallerEntry = {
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
    if (existing && existing.sequence < firstJoinableRun) {
      // Waiting ends early on abort; the loop then returns aborted.
      await waitForRead(existing.promise, options.signal).catch(
        () => undefined,
      );
      continue;
    }
    const runHandle = joinOrStartBackfillRun({
      caller,
      documentProjectors: options.documentProjectors,
      execSql,
      indexer,
    });
    let result: DocumentSearchBackfillStatus;
    try {
      result = await runHandle.promise;
    } finally {
      runHandle.callers.delete(caller);
    }
    // If we joined an already-aborting run while this caller stayed active,
    // start a fresh pass instead of returning aborted to a non-aborted caller.
    if (!result.aborted || options.signal?.aborted) {
      return result;
    }
  }
}

export { ensureDocumentSearchSchema };
