/**
 * Durable reads owed to container metadata documents.
 *
 * A clean metadata document skips its read until a hint names it, and hints
 * are lost while this client is offline or not yet subscribed. Hydration owes a
 * read when a listing shows the container changed since this client recorded
 * it. Uncounted hints and startup restores bump the in-memory signal sequence;
 * counted listing debts queue the document and write `advertisedUpdateCount`
 * before hydration advances the timestamps and the lane watermark that
 * revealed it. A completed read re-reads the durable debt after saving its
 * cursor and settles only when no newer uncounted signal arrived and its
 * cursor covers `advertisedUpdateCount`.
 */

import type {
  ContainerMetadataRevalidation,
  ExecSql,
} from "../../../workflows/container-contents/containerPersistence";
import { coversMetadataUpdateCount } from "../../../workflows/container-contents/metadata/metadataSyncVerdicts";
import type { SyncedContainerMetadataState } from "../../../workflows/container-contents/metadata/metadataTypes";
import type { ContainerState } from "../../../workflows/container-contents/remoteHydration";
import {
  bumpMetadataSyncSeq,
  clearMetadataSyncQueueIfUnchanged,
  readMetadataSyncSeq,
} from "./metadataSyncSignal";
import type { ContainerContentsStoreSyncState } from "./syncAgentTypes";

type MetadataRevalidationState = Pick<
  ContainerContentsStoreSyncState,
  | "containersById"
  | "lifecycleGeneration"
  | "metadataDocumentIdsNeedingSync"
  | "metadataListingDebtSeqById"
  | "metadataSyncSignalSeqById"
  | "persistence"
  | "runtime"
  | "syncLane"
>;

function queueMetadataRead(
  state: MetadataRevalidationState,
  documentId: string,
): void {
  state.metadataDocumentIdsNeedingSync.add(documentId);
  bumpMetadataSyncSeq(state.metadataSyncSignalSeqById, documentId);
}

/** Owe a metadata document one read, in memory and then durably. */
export async function oweContainerMetadataRead(
  state: MetadataRevalidationState,
  request: {
    readonly advertisedUpdateCount: number;
    readonly documentId: string;
  },
): Promise<void> {
  const lifecycleGeneration = state.lifecycleGeneration;
  state.metadataDocumentIdsNeedingSync.add(request.documentId);
  bumpMetadataSyncSeq(state.metadataListingDebtSeqById, request.documentId);
  await state.persistence.requestContainerMetadataRevalidation(
    state.runtime.infra.execSql,
    request,
  );
  if (state.lifecycleGeneration !== lifecycleGeneration) return;
  const clearedWhilePersisting = !state.metadataDocumentIdsNeedingSync.has(
    request.documentId,
  );
  state.metadataDocumentIdsNeedingSync.add(request.documentId);
  bumpMetadataSyncSeq(state.metadataListingDebtSeqById, request.documentId);
  if (clearedWhilePersisting) {
    state.syncLane?.requestSync();
  }
}

/**
 * Whether a completed read, once saved, covers the update count a listing
 * advertised: this device's processed cursor counts at least as many. A read
 * served by a replica that lags the listing can succeed without the edit; its
 * debt then stays for a later pass.
 */
function coversAdvertisedMetadataUpdates(
  execSql: ExecSql,
  containerState: Pick<ContainerState, "container" | "doc">,
  owed: ContainerMetadataRevalidation,
): Promise<boolean> {
  return coversMetadataUpdateCount(execSql, {
    containerId: containerState.container.id,
    doc: containerState.doc,
    documentId: owed.documentId,
    updateCount: owed.advertisedUpdateCount,
  });
}

/**
 * Requeue reads a previous run still owed for the containers now held, and
 * return how many. A debt for a container this store does not hold is left
 * alone: another tab sharing the database may hold it. Work stops once
 * `isCurrent` reports a replaced store or database.
 */
export async function restoreOwedContainerMetadataReads(
  state: MetadataRevalidationState,
  isCurrent: () => boolean,
): Promise<number> {
  const { execSql } = state.runtime.infra;
  const heldDocumentIds = new Set(
    [...state.containersById.values()].map(({ record }) => record.documentId),
  );
  const owed =
    await state.persistence.listContainerMetadataRevalidations(execSql);
  if (!isCurrent()) return 0;
  let restored = 0;
  for (const { documentId } of owed) {
    if (heldDocumentIds.has(documentId)) {
      queueMetadataRead(state, documentId);
      restored += 1;
    }
  }
  return restored;
}

/** The durable debt for `documentId`, or `null` when none is owed. */
export async function findOwedContainerMetadataRead(
  state: MetadataRevalidationState,
  input: {
    readonly documentId: string | null | undefined;
    readonly execSql: ExecSql;
  },
): Promise<ContainerMetadataRevalidation | null> {
  if (typeof input.documentId !== "string") return null;
  return state.persistence.findContainerMetadataRevalidation(
    input.execSql,
    input.documentId,
  );
}

/**
 * Forget the request a completed read answered, once that read also cleared
 * the queued one. The read's own database is passed in, so a pass that
 * outlived a database swap never settles a debt the replacement owes.
 */
export async function settleOwedContainerMetadataRead(
  state: MetadataRevalidationState,
  input: {
    readonly execSql: ExecSql;
    readonly revalidation: ContainerMetadataRevalidation;
  },
): Promise<void> {
  if (state.metadataDocumentIdsNeedingSync.has(input.revalidation.documentId)) {
    return;
  }
  await state.persistence.settleContainerMetadataRevalidation(
    input.execSql,
    input.revalidation,
  );
}

/**
 * Whether a completed read keeps its signals for another read, and whether to
 * ask for that read now. A resumed pull reads only to its earlier bound, and a
 * superseded result discarded what it pulled: both hand the read to a fresh
 * pass. A replica lagging the listing can answer without the advertised edit;
 * that debt waits for a later pass rather than a follow-up loop.
 */
export async function keptContainerMetadataSignals(input: {
  containerState: ContainerState;
  execSql: ExecSql;
  owedRead: ContainerMetadataRevalidation | null;
  owedReadBefore?: ContainerMetadataRevalidation | null | undefined;
  synced: SyncedContainerMetadataState;
}): Promise<{ followUp: boolean; keep: boolean }> {
  const behindListing =
    input.owedRead !== null &&
    !(await coversAdvertisedMetadataUpdates(
      input.execSql,
      input.containerState,
      input.owedRead,
    ));
  const owedDuringRead =
    behindListing &&
    (input.owedReadBefore == null ||
      (input.owedRead !== null &&
        input.owedRead.advertisedUpdateCount >
          input.owedReadBefore.advertisedUpdateCount));
  const followUp =
    input.synced.resumedEarlierPull === true ||
    isSupersededMetadataSync(input.synced) ||
    owedDuringRead;
  return { followUp, keep: followUp || behindListing };
}

function isSupersededMetadataSync(
  synced: Pick<
    SyncedContainerMetadataState,
    | "mutationSuperseded"
    | "pullContinuationSuperseded"
    | "syncIdentitySuperseded"
  >,
): boolean {
  return (
    synced.mutationSuperseded === true ||
    synced.pullContinuationSuperseded === true ||
    synced.syncIdentitySuperseded === true
  );
}

export function isMetadataQueuedForRead(
  state: Pick<
    ContainerContentsStoreSyncState,
    "metadataDocumentIdsNeedingSync"
  >,
  documentId: string | null | undefined,
): boolean {
  return (
    typeof documentId === "string" &&
    state.metadataDocumentIdsNeedingSync.has(documentId)
  );
}

function snapshotConsumedMetadataDebtSeq(
  state: Pick<ContainerContentsStoreSyncState, "metadataListingDebtSeqById">,
  documentIds: ReadonlyArray<string | null | undefined>,
): Map<string, number> {
  const consumedDebtSeqById = new Map<string, number>();
  for (const id of new Set(documentIds)) {
    if (typeof id === "string") {
      consumedDebtSeqById.set(
        id,
        readMetadataSyncSeq(state.metadataListingDebtSeqById, id),
      );
    }
  }
  return consumedDebtSeqById;
}

function shouldScheduleMetadataFollowUp(input: {
  debtQueuedAfterCheck: boolean;
  documentId: string | null | undefined;
  followUp: boolean;
  shouldRequestFollowupSync: boolean | undefined;
  state: Pick<
    ContainerContentsStoreSyncState,
    "metadataDocumentIdsNeedingSync"
  >;
}): boolean {
  if (input.shouldRequestFollowupSync) return true;
  return (
    (input.followUp || input.debtQueuedAfterCheck) &&
    isMetadataQueuedForRead(input.state, input.documentId)
  );
}

/**
 * Clears the signals a completed metadata sync consumed and settles the read a
 * listing owed: the sync pulled every update this client lacked, unless a
 * newer signal queued the document again. A pass that keeps its signals
 * settles nothing. Returns `stillCurrent: false` once the pass is no longer
 * current, before touching a replacement store's queue.
 */
async function settleConsumedMetadataSignals(input: {
  consumedDebtSeqById: ReadonlyMap<string, number>;
  consumedSeqById: ReadonlyMap<string, number>;
  documentIds: ReadonlyArray<string | null | undefined>;
  isCurrent: () => boolean;
  keepsSignals: boolean;
  owedRead: ContainerMetadataRevalidation | null;
  readExecSql: ExecSql;
  state: MetadataRevalidationState;
}): Promise<{ debtQueuedAfterCheck: boolean; stillCurrent: boolean }> {
  if (input.keepsSignals) {
    return { debtQueuedAfterCheck: false, stillCurrent: true };
  }
  let debtQueuedAfterCheck = false;
  for (const id of new Set(input.documentIds)) {
    if (typeof id !== "string") continue;
    if (!input.isCurrent()) {
      return { debtQueuedAfterCheck, stillCurrent: false };
    }
    const debtUnchanged =
      readMetadataSyncSeq(input.state.metadataListingDebtSeqById, id) ===
      (input.consumedDebtSeqById.get(id) ?? 0);
    if (!debtUnchanged) {
      debtQueuedAfterCheck = true;
      continue;
    }
    clearMetadataSyncQueueIfUnchanged({
      consumedSeqById: input.consumedSeqById,
      id,
      needingSync: input.state.metadataDocumentIdsNeedingSync,
      seqById: input.state.metadataSyncSignalSeqById,
    });
  }
  if (input.owedRead && !debtQueuedAfterCheck) {
    await settleOwedContainerMetadataRead(input.state, {
      execSql: input.readExecSql,
      revalidation: input.owedRead,
    });
  }
  return { debtQueuedAfterCheck, stillCurrent: input.isCurrent() };
}

export async function settleSyncedContainerMetadataSignals(input: {
  consumedSeqById: Map<string, number>;
  containerState: ContainerState;
  isCurrent: () => boolean;
  metadataDocumentId: string | null;
  owedReadBefore: ContainerMetadataRevalidation | null;
  readExecSql: ExecSql;
  state: ContainerContentsStoreSyncState;
  synced: SyncedContainerMetadataState;
}): Promise<{ shouldRequestFollowupSync: boolean } | null> {
  const {
    consumedSeqById,
    containerState,
    isCurrent,
    metadataDocumentId,
    owedReadBefore,
    readExecSql,
    state,
    synced,
  } = input;
  const resolvedDocumentId = metadataDocumentId ?? synced.record.documentId;
  const documentIds = [metadataDocumentId, synced.record.documentId];
  const consumedDebtSeqById = snapshotConsumedMetadataDebtSeq(
    state,
    documentIds,
  );
  const owedRead = await findOwedContainerMetadataRead(state, {
    documentId: resolvedDocumentId,
    execSql: readExecSql,
  });
  if (!isCurrent()) return null;
  const kept = await keptContainerMetadataSignals({
    containerState,
    execSql: readExecSql,
    owedRead,
    owedReadBefore,
    synced,
  });
  if (!isCurrent()) return null;
  const settled = await settleConsumedMetadataSignals({
    consumedDebtSeqById,
    consumedSeqById,
    documentIds,
    isCurrent,
    keepsSignals: kept.keep,
    owedRead,
    readExecSql,
    state,
  });
  if (!settled.stillCurrent || !isCurrent()) return null;
  return {
    shouldRequestFollowupSync: shouldScheduleMetadataFollowUp({
      debtQueuedAfterCheck: settled.debtQueuedAfterCheck,
      documentId: resolvedDocumentId,
      followUp: kept.followUp,
      shouldRequestFollowupSync: synced.shouldRequestFollowupSync,
      state,
    }),
  };
}
