import {
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { ensureDocumentSearchSchema } from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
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
} from "./documentSearchBackfillWorker";

export type { DocumentSearchBackfillProgress };

export interface DocumentSearchBackfillOptions {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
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
}

interface ScopedSearchIndexer {
  activeRun: ActiveBackfillRun | null;
}

const searchIndexersByDatabase = new WeakMap<ExecSql, ScopedSearchIndexer>();

function getOrCreateDocumentSearchIndexer(
  execSql: ExecSql,
): ScopedSearchIndexer {
  const database = resolveCanonicalExecSql(execSql);
  let indexer = searchIndexersByDatabase.get(database);
  if (!indexer) {
    indexer = { activeRun: null };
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

async function indexBackfillBatch(input: {
  readonly candidates: ReadonlyArray<string>;
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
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

async function runBackfillLoop(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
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
  if (await pruneOrphanedSearchEntries(execSql, shouldAbort)) {
    return { aborted: true, indexedCount: 0, indexedThisRun: 0, totalCount: 0 };
  }

  const initialCounts = await readSearchIndexCounts(execSql);
  if (shouldAbort()) {
    return { ...initialCounts, aborted: true, indexedThisRun: 0 };
  }
  emitProgress(initialCounts);
  if (initialCounts.indexedCount >= initialCounts.totalCount) {
    return { ...initialCounts, aborted: false, indexedThisRun: 0 };
  }

  let afterLocalId: string | null = null;
  let indexedThisRun = 0;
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

  const finalCounts = await readSearchIndexCounts(execSql);
  emitProgress(finalCounts);
  return { ...finalCounts, aborted: false, indexedThisRun };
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
  };
  indexer.activeRun = createdHandle;
  return createdHandle;
}

/**
 * Lazily ensure and incrementally sync the encrypted local hybrid FTS5 search
 * index for hydrated documents that have not been indexed yet or whose
 * `snapshot_end_version` changed since their last indexing pass. Single-flights
 * per database so concurrent callers share one background pass.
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

  for (;;) {
    if (options.signal?.aborted) {
      return {
        aborted: true,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      };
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
