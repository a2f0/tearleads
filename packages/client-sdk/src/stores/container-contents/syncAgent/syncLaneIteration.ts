import { syncPendingContainerCreateIntents } from "../../../workflows/container-contents/container-state/create/createIntentSync";
import { syncPendingContainerMoveIntents } from "../../../workflows/container-contents/container-state/move/moveIntentSync";
import type { ContainerMetadataRevalidation } from "../../../workflows/container-contents/containerPersistence";
import {
  type DocumentMoveIntentSyncHost,
  syncPendingDocumentMoveIntents,
} from "../../../workflows/container-contents/documentMove/documentMoveIntentSync";
import { syncContainerMetadataState } from "../../../workflows/container-contents/metadata";
import type {
  ContainerState,
  RemoteContainerHydrationHost,
} from "../../../workflows/container-contents/remoteHydration";
import { createContainerContentsDocumentsRuntime } from "../../../workflows/container-contents/runtime";
import type { PrincipalPolicyOperation } from "../../../workflows/principals/principalPolicyService";
import { openDocumentStore, requestDomainDocumentSync } from "../../documents";
import { relinkDocumentStoreWithCommitSideEffect } from "../../documents/documentStore/internalRelink";
import { DocumentRemoteWorkBusyError } from "../../documents/documentStore/sync/remoteWork";
import { removeMissingSyncedContainerState } from "../containerState/missingSyncedContainerState";
import { ownsContainerStore } from "../containerState/storeScope";
import { runContainerDocumentWork } from "../documentWork";
import {
  primeStoreDocuments,
  recoverStoreStaleRoot,
} from "../documentWork/documentRecovery";
import { createAcceptedMoveRetry } from "./acceptedMoveRetry";
import {
  findOwedContainerMetadataRead,
  isMetadataQueuedForRead,
  keptContainerMetadataSignals,
  restoreOwedContainerMetadataReads,
  settleConsumedMetadataSignals,
  shouldScheduleMetadataFollowUp,
  snapshotConsumedMetadataDebtSeq,
} from "./metadataRevalidation";
import { selectFoldersForMetadataSync } from "./metadataSyncFolderSelection";
import { syncFoldersTogether } from "./metadataSyncPool";
import { bumpMetadataSyncSeq, readMetadataSyncSeq } from "./metadataSyncSignal";
import type {
  ContainerContentsStoreRuntime,
  ContainerContentsStoreSyncState,
} from "./syncAgentTypes";

type ContainerContentsStorePrimeDocumentRuntime = ReturnType<
  typeof createContainerContentsDocumentsRuntime
>;
type SyncContainerMetadata = typeof syncContainerMetadataState;

function requestContainerContentsStoreSync(
  state: ContainerContentsStoreSyncState,
) {
  state.syncLane?.requestSync();
}

function createRemoteSyncBlocker(runtime: ContainerContentsStoreRuntime) {
  return (organizationId: string) =>
    runtime.util.isRemoteSyncBlocked?.(organizationId) ?? false;
}

function captureStructuralSyncGeneration(
  state: ContainerContentsStoreSyncState,
  runtime: ContainerContentsStoreRuntime,
) {
  const activeContainerId = runtime.state.containerId;
  const activeOrganizationId = runtime.auth.organizationId;
  const lifecycleGeneration = state.lifecycleGeneration;
  const structuralGeneration = state.structuralGeneration;
  const domainScope = runtime.state.domainScope;
  const execSql = runtime.infra.execSql;
  const resolveProjectionUserKey = state.resolveProjectionUserKey;
  const syncLane = state.syncLane;
  return () =>
    ownsContainerStore(state) &&
    state.lifecycleGeneration === lifecycleGeneration &&
    state.structuralGeneration === structuralGeneration &&
    state.runtime.auth.organizationId === activeOrganizationId &&
    state.runtime.state.containerId === activeContainerId &&
    state.runtime.state.domainScope === domainScope &&
    state.runtime.infra.execSql === execSql &&
    state.resolveProjectionUserKey === resolveProjectionUserKey &&
    state.syncLane === syncLane;
}

function createContainerContentsStoreDocumentMoveHost(
  state: ContainerContentsStoreSyncState,
  isCurrent: () => boolean,
): DocumentMoveIntentSyncHost<ContainerContentsStorePrimeDocumentRuntime> {
  const runtime = state.runtime;
  const domainScope = runtime.state.domainScope;
  return {
    documentWorkflowRuntime: (containerId) =>
      createContainerContentsDocumentsRuntime(runtime, containerId),
    openDocumentStore: ({ containerId, documentId, localId }) => {
      const store = openDocumentStore(
        domainScope,
        localId,
        createContainerContentsDocumentsRuntime(runtime, containerId),
        documentId,
      );
      return {
        assertCanRotateContentKey: (proof) =>
          store.assertCanRotateContentKey(proof).catch((error: unknown) => {
            if (error instanceof DocumentRemoteWorkBusyError) {
              void error.whenIdle.then(() => {
                if (isCurrent()) requestContainerContentsStoreSync(state);
              });
            }
            throw error;
          }),
        ensureInitialized: () => store.ensureInitialized(),
        relink: ({ commitSideEffect, ...input }) =>
          commitSideEffect
            ? relinkDocumentStoreWithCommitSideEffect(
                store,
                input,
                commitSideEffect,
              )
            : store.relink(input),
        requestSync: () => store.requestSync(),
        updateRuntime: (nextRuntime) => store.updateRuntime(nextRuntime),
      };
    },
  };
}

function syncPendingStoreDocumentMoves(input: {
  isCreatePending: (containerId: string) => boolean;
  isCurrent: () => boolean;
  isRemoteSyncBlocked: (organizationId: string) => boolean;
  state: ContainerContentsStoreSyncState;
}) {
  return syncPendingDocumentMoveIntents({
    host: createContainerContentsStoreDocumentMoveHost(
      input.state,
      input.isCurrent,
    ),
    isCreatePending: input.isCreatePending,
    isCurrent: input.isCurrent,
    isRemoteSyncBlocked: input.isRemoteSyncBlocked,
    state: input.state,
  });
}

function syncPendingStoreContainerMoves(
  input: Omit<
    Parameters<typeof syncPendingContainerMoveIntents>[0],
    "acceptedMoveRetry" | "state"
  > & { state: ContainerContentsStoreSyncState },
) {
  return syncPendingContainerMoveIntents({
    ...input,
    acceptedMoveRetry: createAcceptedMoveRetry(input.state),
  });
}

function rearmDurableContainerMetadataReload(
  state: ContainerContentsStoreSyncState,
  containerId: string,
): void {
  const currentDocumentId =
    state.containersById.get(containerId)?.record.documentId;
  if (typeof currentDocumentId === "string") {
    state.metadataDocumentIdsNeedingSync.add(currentDocumentId);
    bumpMetadataSyncSeq(state.metadataSyncSignalSeqById, currentDocumentId);
  }
  requestContainerContentsStoreSync(state);
}

function resolveInitialOwedMetadataRead(
  state: ContainerContentsStoreSyncState,
  metadataDocumentId: string | null | undefined,
  owedReadBefore: ContainerMetadataRevalidation | null | undefined,
):
  | Promise<ContainerMetadataRevalidation | null>
  | ContainerMetadataRevalidation
  | null {
  return owedReadBefore !== undefined
    ? owedReadBefore
    : findOwedContainerMetadataRead(state, {
        documentId: metadataDocumentId,
        execSql: state.runtime.infra.execSql,
      });
}

const rearmedHydrations = new WeakSet<Promise<void>>();

function recoverStoreStaleRootAfterHydration(
  state: ContainerContentsStoreSyncState,
  isCurrent: () => boolean,
) {
  const activeHydration = state.remoteHydrationPromise;
  if (activeHydration) {
    if (!rearmedHydrations.has(activeHydration)) {
      rearmedHydrations.add(activeHydration);
      const rearm = () => {
        if (isCurrent()) requestContainerContentsStoreSync(state);
      };
      void activeHydration.then(rearm, rearm);
    }
    return Promise.resolve("deferred" as const);
  }
  return recoverStoreStaleRoot(state, isCurrent);
}

async function syncSingleContainerMetadata(input: {
  host: RemoteContainerHydrationHost;
  isCurrent: () => boolean;
  owedReadBefore?: ContainerMetadataRevalidation | null | undefined;
  state: ContainerContentsStoreSyncState;
  containerState: ContainerState;
  encapsulationKeyPair: NonNullable<
    ContainerContentsStoreRuntime["crypto"]["encapsulationKeyPair"]
  >;
  policyOperation: PrincipalPolicyOperation;
  syncContainerMetadata?: SyncContainerMetadata | undefined;
}) {
  const { containerState, encapsulationKeyPair, host, isCurrent, state } =
    input;
  const metadataDocumentId = containerState.record.documentId;
  const readExecSql = state.runtime.infra.execSql;
  const owedReadBefore = await resolveInitialOwedMetadataRead(
    state,
    metadataDocumentId,
    input.owedReadBefore,
  );
  if (!isCurrent()) return;
  const consumedSeqById = new Map<string, number>();
  if (typeof metadataDocumentId === "string") {
    consumedSeqById.set(
      metadataDocumentId,
      readMetadataSyncSeq(state.metadataSyncSignalSeqById, metadataDocumentId),
    );
  }
  const synced = await (
    input.syncContainerMetadata ?? syncContainerMetadataState
  )({
    forceReadSync: isMetadataQueuedForRead(state, metadataDocumentId),
    locallyAcceptedUpdateIds: state.locallyAcceptedMetadataUpdateIds,
    isCurrent,
    metadataState: containerState,
    onDurableStateNeedsReload: () =>
      rearmDurableContainerMetadataReload(state, containerState.container.id),
    persistence: state.persistence,
    policyOperation: input.policyOperation,
    resolveProjectionUserKey: state.resolveProjectionUserKey,
    runtime: state.runtime,
    targetSecretKey: encapsulationKeyPair.secretKey,
  });
  if (!isCurrent() || !synced) return;
  if ("missing" in synced) {
    removeMissingSyncedContainerState(
      state,
      containerState,
      host.updateSnapshot,
    );
    return;
  }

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
  if (!isCurrent()) return;
  const kept = await keptContainerMetadataSignals({
    containerState,
    execSql: readExecSql,
    owedRead,
    owedReadBefore,
    synced,
  });
  if (!isCurrent()) return;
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
  if (!settled.stillCurrent || !isCurrent()) return;
  // Detached candidates settle into containerState while preserving concurrent edits.
  host.updateSnapshot();
  if (
    shouldScheduleMetadataFollowUp({
      debtQueuedAfterCheck: settled.debtQueuedAfterCheck,
      documentId: resolvedDocumentId,
      followUp: kept.followUp,
      shouldRequestFollowupSync: synced.shouldRequestFollowupSync,
      state,
    })
  ) {
    requestContainerContentsStoreSync(state);
  }
}

/**
 * Syncs each held container's metadata, after requeueing reads a previous run
 * still owed. Returns false once the pass is no longer current.
 */
async function syncEveryContainerMetadata(
  input: Omit<
    Parameters<typeof syncSingleContainerMetadata>[0],
    "containerState" | "owedReadBefore"
  > & {
    isCreatePending: (containerId: string) => boolean;
  },
): Promise<boolean> {
  const { isCurrent, state } = input;
  if (!state.owedMetadataReadsRestored) {
    await restoreOwedContainerMetadataReads(state, isCurrent);
    if (!isCurrent()) return false;
    state.owedMetadataReadsRestored = true;
  }
  const candidates = Array.from(state.containersById.values()).filter(
    (containerState) => !input.isCreatePending(containerState.container.id),
  );
  const selected = await selectFoldersForMetadataSync({
    candidates,
    isCurrent,
    state,
    syncContainerMetadata: input.syncContainerMetadata,
  });
  if (!selected) return false;
  await syncFoldersTogether({
    folders: selected.folders,
    holdBatchSlot: state.runtime.apiClient.holdDocumentPullBatchSlot,
    isCurrent,
    onLaterFailure: (error) => {
      const { log, logError } = state.runtime.util;
      const message = "Container contents: another metadata sync failed";
      if (logError) logError(message, error);
      else log(message);
    },
    sync: (containerState) => {
      const docId = containerState.record.documentId;
      return syncSingleContainerMetadata({
        ...input,
        containerState,
        ...(selected.owedByDocumentId
          ? {
              owedReadBefore:
                typeof docId === "string"
                  ? (selected.owedByDocumentId.get(docId) ?? null)
                  : null,
            }
          : {}),
      });
    },
  });
  return isCurrent();
}

/**
 * A folder whose create has not settled can carry a listed identity that
 * adoption has not verified, or has refused. Folder moves, document moves and
 * metadata edits wait for it; child and document creates wait in their own
 * create paths.
 */
async function loadPendingCreatePredicate(
  state: ContainerContentsStoreSyncState,
): Promise<(containerId: string) => boolean> {
  const pending = await state.persistence.listPendingCreateIntents(
    state.runtime.infra.execSql,
  );
  const pendingIds = new Set(pending.map((intent) => intent.containerId));
  return (containerId) => pendingIds.has(containerId);
}

interface ContainerContentsStoreSyncIterationInput {
  host: RemoteContainerHydrationHost;
  /** The drain's operation: every metadata sync of this pass shares it. */
  policyOperation: PrincipalPolicyOperation;
  reconcileRestoredAccess: (isCurrent: () => boolean) => Promise<void>;
  requestRemoteReconciliation: (parentContainerId: string | null) => void;
  state: ContainerContentsStoreSyncState;
  syncContainerMetadata?: SyncContainerMetadata | undefined;
}

export async function runContainerContentsStoreSyncIteration(
  input: ContainerContentsStoreSyncIterationInput,
) {
  const { host, reconcileRestoredAccess, requestRemoteReconciliation, state } =
    input;
  const runtime = state.runtime;
  const encapsulationKeyPair = runtime.crypto.encapsulationKeyPair;
  if (
    runtime.infra.dbStatus !== "ready" ||
    !state.snapshot.ready ||
    !runtime.state.online ||
    !runtime.auth.isAuthenticated ||
    !encapsulationKeyPair
  ) {
    return;
  }
  const domainScope = runtime.state.domainScope;
  const isCurrent = captureStructuralSyncGeneration(state, runtime);

  if (!isCurrent()) return;
  await reconcileRestoredAccess(isCurrent);
  if (!isCurrent()) {
    return;
  }
  const isOrganizationBlocked = createRemoteSyncBlocker(runtime);

  const createdContainerCount = await syncPendingContainerCreateIntents({
    host,
    isCurrent,
    isRemoteSyncBlocked: isOrganizationBlocked,
    policyOperation: input.policyOperation,
    requestRemoteReconciliation,
    requestSyncAfter: (delayMs) => state.syncLane?.requestSyncAfter(delayMs),
    state,
  });
  if (!isCurrent()) {
    return;
  }
  if (createdContainerCount > 0) {
    state.documentStoresNeedPriming = true;
    host.updateSnapshot();
  }
  const isCreatePending = await loadPendingCreatePredicate(state);
  if (!isCurrent()) {
    return;
  }

  const movedContainerCount = await syncPendingStoreContainerMoves({
    host,
    isCreatePending,
    isCurrent,
    isRemoteSyncBlocked: isOrganizationBlocked,
    requestRemoteReconciliation,
    state,
  });
  if (!isCurrent()) {
    return;
  }
  if (movedContainerCount > 0) {
    state.documentStoresNeedPriming = true;
    host.updateSnapshot();
    requestDomainDocumentSync(domainScope);
    requestContainerContentsStoreSync(state);
  }

  const metadataSynced = await syncEveryContainerMetadata({
    ...input,
    encapsulationKeyPair,
    isCreatePending,
    isCurrent,
  });
  if (!metadataSynced) {
    return;
  }

  // Root adoption notifies session consumers synchronously. Let container
  // metadata converge first so a recovered system container is never exposed
  // under its placeholder name when the active root changes.
  await runContainerDocumentWork({
    isCurrent,
    onContextChanged: () => {
      if (isCurrent()) {
        requestContainerContentsStoreSync(state);
      }
    },
    onDocumentsMoved: () => {
      if (isCurrent()) {
        requestDomainDocumentSync(domainScope);
        requestContainerContentsStoreSync(state);
      }
    },
    primeDocuments: () => primeStoreDocuments(state, isCurrent),
    recoverStaleRoot: () =>
      recoverStoreStaleRootAfterHydration(state, isCurrent),
    shouldPrimeDocuments: () => state.documentStoresNeedPriming,
    // Document move intents live in the structural phase because they may
    // target containers created locally in the same session, such as Trash.
    // Root recovery rewrites stale endpoints and returns their intents to
    // pending, so replay follows recovery in this same pass.
    syncPendingDocumentMoves: () =>
      syncPendingStoreDocumentMoves({
        isCreatePending,
        isCurrent,
        isRemoteSyncBlocked: isOrganizationBlocked,
        state,
      }),
  });
}
