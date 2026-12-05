import { ContainerPathTooDeepError } from "../../../../data/containers/shared/containerPathLimits";
import { ContainerCreateIntentSupersededError } from "../../../../data/persistence/container-contents/containerIntentPersistence";
import type { SyncFailureClassificationInput } from "../../../../data/sync/syncAttention";
import {
  createDetachedContainerMetadataState,
  installDetachedContainerMetadataState,
} from "../../metadata/metadataStateIsolation";
import type { ContainerState } from "../../remoteHydration";
import { hasRemoteContainerMetadataState } from "../../remoteHydration/reconciliation";
import {
  createRemoteContainer,
  discardOrphanedRemoteContainer,
} from "../remote";
import type {
  ContainerCreateIntentSyncHost,
  ContainerCreateIntentSyncInput,
  ContainerCreateIntentSyncState,
  CreatedRemoteContainerState,
} from "../types";
import { syncListedContainerCreate } from "./createAdoption";
import {
  deferTooDeepCreate,
  recordRefusedTooDeepCreate,
} from "./createIntentDepth";
import {
  IncompleteContainerCreateSettlementError,
  recordContainerCreateFailure,
} from "./createIntentFailure";
import { settleRefusedContainerCreate } from "./createIntentRefusal";
import {
  loadMetadataSeedUpdate,
  withPlannedMetadataDocumentId,
  withRegisteredMetadataSeed,
} from "./createIntentSeed";
import {
  deferSystemSlotCreate,
  recordTakenSystemSlotCreate,
} from "./createIntentSlotHold";
import {
  CONTAINER_ALREADY_COMMITTED,
  CONTAINER_SYSTEM_SLOT_TAKEN,
} from "./createWithMetadata";

/**
 * `blocked` waits and is retried in a later round of the pass; `parked` was
 * refused for good, so the pass leaves it, like `failed`, until a listing or
 * local move re-arms it.
 */
type CreateIntentSyncResult =
  | "abandoned"
  | "blocked"
  | "created"
  | "failed"
  | "parked";

function currentCreateResult<
  Result extends Exclude<CreateIntentSyncResult, "abandoned">,
>(isCurrent: () => boolean, result: Result): "abandoned" | Result {
  return isCurrent() ? result : "abandoned";
}

/** How a create's container saves: at the server's times, with its seed. */
function createdContainerSaveOptions(created: CreatedRemoteContainerState) {
  return {
    committedSeedUpdateId: created.metadataSeed?.updateId,
    serverTimestamps: {
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    },
  };
}

async function persistCreatedRemoteContainerStateFromIntent(input: {
  containerState: ContainerState;
  created: CreatedRemoteContainerState;
  host: ContainerCreateIntentSyncHost;
  isCurrent: () => boolean;
  intent: ContainerCreateIntentSyncInput["intent"];
  state: ContainerCreateIntentSyncState;
}): Promise<
  | "abandoned"
  | "identity-superseded"
  | "intent-superseded"
  | "missing"
  | "persisted"
> {
  const { containerState, created, host, intent, state } = input;
  if (!input.isCurrent()) return "abandoned";
  const persistenceCandidate =
    await createDetachedContainerMetadataState(containerState);
  if (!input.isCurrent()) return "abandoned";
  persistenceCandidate.container = {
    ...persistenceCandidate.container,
    createdAt: created.createdAt,
    serverCreatedAt: created.createdAt,
    serverUpdatedAt: created.updatedAt,
    updatedAt: created.updatedAt,
  };

  let persistenceResult: Awaited<
    ReturnType<ContainerCreateIntentSyncHost["persistContainerState"]>
  >;
  try {
    persistenceResult = await host.persistContainerState(
      persistenceCandidate,
      {
        accessEpoch: 1,
        accessStateHash: created.accessManifestHash,
        // A committed seed stands in for the first metadata sync.
        lastCommitLsn: created.metadataSeed?.commitLsn ?? null,
        metadataDocumentId: created.metadataDocumentId,
        systemSlot: created.systemSlot,
        organizationId: created.organizationId,
        parentId: created.parentId,
        ...created.persistedMetadataState,
      },
      false,
      createdContainerSaveOptions(created),
      {
        ...(created.metadataSeed
          ? {
              acceptedPendingUpdateIds: [created.metadataSeed.updateId],
              clearSyncFailure: true,
            }
          : {}),
        createIntentSettlement: {
          containerId: intent.containerId,
          expectedIntentId: intent.id,
          expectedUpdatedAt: intent.updatedAt,
          remoteContainerId: created.containerId,
          remoteMetadataAccessStateHash: created.accessManifestHash,
          remoteMetadataDocumentId: created.metadataDocumentId,
          supersededMovePreviousParentId: created.parentId,
        },
        expectedStateWhenMissing: containerState,
        isCurrent: input.isCurrent,
        preserveDurableStructureWhenPending: true,
      },
    );
  } catch (error) {
    if (error instanceof ContainerCreateIntentSupersededError) {
      return "intent-superseded";
    }
    throw error;
  }
  if (!input.isCurrent() || persistenceResult.status === "stale-generation") {
    return "abandoned";
  }
  if (persistenceResult.status !== "persisted") return persistenceResult.status;
  if (persistenceResult.createIntentSettled !== true) {
    throw new IncompleteContainerCreateSettlementError(
      "Container create persistence must settle the intent atomically",
    );
  }
  const { record: nextRecord } = persistenceResult;
  if (!input.isCurrent()) return "abandoned";
  const currentContainerState = state.containersById.get(intent.containerId);
  if (!currentContainerState) return "missing";
  if (currentContainerState !== containerState) return "identity-superseded";

  installDetachedContainerMetadataState(containerState, persistenceCandidate, {
    candidateRecord: nextRecord,
    preserveConcurrentMetadataEdit: true,
  });
  containerState.container = {
    ...containerState.container,
    metadataDocumentId: created.metadataDocumentId,
    systemSlot: created.systemSlot,
    organizationId: created.organizationId,
    parentId: persistenceCandidate.container.parentId,
    serverCreatedAt: created.createdAt,
    serverUpdatedAt: created.updatedAt,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  };
  return "persisted";
}

async function settleRemoteContainerCreate(input: {
  containerState: ContainerState;
  created: Awaited<ReturnType<typeof createRemoteContainer>>;
  failure?: SyncFailureClassificationInput | null | undefined;
  organizationId: string;
  syncInput: ContainerCreateIntentSyncInput;
}): Promise<CreateIntentSyncResult> {
  const { containerState, created, syncInput } = input;
  const { host, intent, state } = syncInput;
  if (created === CONTAINER_ALREADY_COMMITTED) {
    // A lost create response leaves the intent pending until hydration installs
    // the committed remote metadata state.
    state.runtime.util.log(
      `Container contents: deferred create intent for ${intent.containerId}; container already committed remotely, awaiting hydration.`,
    );
    syncInput.requestRemoteReconciliation(intent.parentContainerId);
    return "blocked";
  }
  if (created === CONTAINER_SYSTEM_SLOT_TAKEN) {
    return recordTakenSystemSlotCreate(syncInput);
  }
  if (!created) {
    return currentCreateResult(
      syncInput.isCurrent,
      await settleRefusedContainerCreate(
        syncInput,
        input.organizationId,
        input.failure,
      ),
    );
  }
  if (!state.containersById.has(intent.containerId)) {
    // A same-generation local delete wins; discard the remote orphan instead
    // of resurrecting the deleted local container.
    await discardOrphanedRemoteContainer({
      created,
      isCurrent: syncInput.isCurrent,
      state,
    });
    return currentCreateResult(syncInput.isCurrent, "failed");
  }

  const persistenceStatus = await persistCreatedRemoteContainerStateFromIntent({
    containerState,
    created,
    host,
    isCurrent: syncInput.isCurrent,
    intent,
    state,
  });
  if (persistenceStatus === "abandoned") {
    syncInput.requestRemoteReconciliation(intent.parentContainerId);
    return "abandoned";
  }
  if (persistenceStatus === "missing") {
    await discardOrphanedRemoteContainer({
      created,
      isCurrent: syncInput.isCurrent,
      state,
    });
    return currentCreateResult(syncInput.isCurrent, "failed");
  }
  if (persistenceStatus === "identity-superseded") {
    state.runtime.util.log(
      `Container contents: deferred create intent for ${intent.containerId}; another writer persisted its remote identity.`,
    );
    syncInput.requestRemoteReconciliation(intent.parentContainerId);
    return "blocked";
  }
  if (persistenceStatus === "intent-superseded") {
    state.runtime.util.log(
      `Container contents: deferred create intent for ${intent.containerId}; a newer local intent superseded this pass.`,
    );
    return "blocked";
  }
  state.runtime.util.log(
    `Container contents: synced local container create ${containerState.container.id}`,
  );
  return "created";
}

async function createPendingRemoteContainer(input: {
  containerState: ContainerState;
  parentState: ContainerState;
  syncInput: ContainerCreateIntentSyncInput;
}): Promise<CreateIntentSyncResult> {
  const { containerState, parentState, syncInput } = input;
  const { intent, state } = syncInput;
  const metadataSeedUpdate = await loadMetadataSeedUpdate(
    syncInput.state,
    containerState,
  );
  if (!syncInput.isCurrent()) return "abandoned";
  let created: Awaited<ReturnType<typeof createRemoteContainer>>;
  let lastFailure: SyncFailureClassificationInput | null = null;
  try {
    created = await withRegisteredMetadataSeed(
      state.locallyAcceptedMetadataUpdateIds,
      metadataSeedUpdate,
      () =>
        createRemoteContainer({
          systemSlot: containerState.container.systemSlot,
          containerId: containerState.container.id,
          ...(metadataSeedUpdate ? { metadataSeedUpdate } : {}),
          onFailure: (failure) => {
            lastFailure = failure;
          },
          parentContainerId: parentState.container.id,
          policyOperation: syncInput.policyOperation,
          resolveProjectionUserKey: state.resolveProjectionUserKey,
          runtime: state.runtime,
          stillCurrent: syncInput.isCurrent,
        }),
    );
  } catch (error) {
    if (error instanceof ContainerPathTooDeepError)
      return recordRefusedTooDeepCreate(syncInput);
    return recordContainerCreateFailure({
      error,
      isCurrent: syncInput.isCurrent,
      intent,
      organizationId: parentState.container.organizationId,
      state,
    });
  }
  if (!syncInput.isCurrent()) {
    syncInput.requestRemoteReconciliation(intent.parentContainerId);
    return "abandoned";
  }
  try {
    return await settleRemoteContainerCreate({
      containerState,
      created,
      failure: lastFailure,
      organizationId: parentState.container.organizationId,
      syncInput,
    });
  } catch (error) {
    if (!(error instanceof IncompleteContainerCreateSettlementError))
      throw error;
    return recordContainerCreateFailure({
      error,
      isCurrent: syncInput.isCurrent,
      intent,
      organizationId: parentState.container.organizationId,
      state,
    });
  }
}

async function trySyncPendingContainerContentsContainerCreateIntent(
  input: ContainerCreateIntentSyncInput,
): Promise<CreateIntentSyncResult> {
  const { intent, state } = input;
  if (!input.isCurrent()) {
    return "abandoned";
  }
  const containerState = state.containersById.get(intent.containerId);
  const parentState = state.containersById.get(intent.parentContainerId);

  if (!containerState || !parentState) {
    const execSql = state.runtime.infra.execSql;
    await state.persistence.recordCreateIntentRevisionError(execSql, {
      code: "missing_local_container",
      containerId: intent.containerId,
      expectedIntentId: intent.id,
      expectedUpdatedAt: intent.updatedAt,
      message: "Container create intent references a missing local container",
      stillCurrent: input.isCurrent,
    });
    return currentCreateResult(input.isCurrent, "failed");
  }

  if (typeof state.persistence.markCreateIntentRevisionSynced !== "function") {
    await state.persistence.recordCreateIntentRevisionError(
      state.runtime.infra.execSql,
      {
        code: "server_rejected",
        containerId: intent.containerId,
        expectedIntentId: intent.id,
        expectedUpdatedAt: intent.updatedAt,
        message: "Container create replay requires revision-CAS persistence",
        stillCurrent: input.isCurrent,
      },
    );
    return currentCreateResult(input.isCurrent, "failed");
  }

  if (input.isRemoteSyncBlocked(parentState.container.organizationId)) {
    return "blocked";
  }

  if (hasRemoteContainerMetadataState(containerState)) {
    return syncListedContainerCreate({
      containerState,
      parentState,
      syncInput: input,
    });
  }

  // A parent whose own create has not settled may carry a listed identity
  // adoption has not verified, or has refused; nothing is created under it.
  if (
    !hasRemoteContainerMetadataState(parentState) ||
    input.isCreatePending(parentState.container.id)
  ) {
    return "blocked";
  }

  if (
    (await deferSystemSlotCreate(input)) ||
    (await deferTooDeepCreate(input))
  ) {
    return currentCreateResult(input.isCurrent, "blocked");
  }

  return withPlannedMetadataDocumentId(
    state.plannedMetadataDocumentIds,
    containerState.container.id,
    () =>
      createPendingRemoteContainer({
        containerState,
        parentState,
        syncInput: input,
      }),
  );
}

/**
 * A blocked create stays for a later round. Any other result leaves the
 * round, since the pass reruns the intent as it listed it; only a created one
 * settles.
 */
function settleCreateIntentResult(
  result: CreateIntentSyncResult,
  containerId: string,
  remaining: Set<string>,
  unsettled: Set<string>,
): boolean {
  if (result === "blocked") return false;
  remaining.delete(containerId);
  if (result !== "created") return false;
  unsettled.delete(containerId);
  return true;
}

export async function syncPendingContainerCreateIntents(input: {
  host: ContainerCreateIntentSyncHost;
  isCurrent: () => boolean;
  isRemoteSyncBlocked: (organizationId: string) => boolean;
  policyOperation?: ContainerCreateIntentSyncInput["policyOperation"];
  requestRemoteReconciliation: (parentContainerId: string | null) => void;
  requestSyncAfter?: ((delayMs: number) => void) | undefined;
  state: ContainerCreateIntentSyncState;
}): Promise<number> {
  if (!input.isCurrent()) {
    return 0;
  }
  const { host } = input;
  const state = { ...input.state };
  const execSql = state.runtime.infra.execSql;
  const pendingIntents =
    await state.persistence.listPendingCreateIntents(execSql);
  if (!input.isCurrent()) {
    return 0;
  }
  const remainingContainerIds = new Set(
    pendingIntents.map((intent) => intent.containerId),
  );
  // Only a create that settles in this pass leaves the pending set; a failed
  // or parked one stays pending even though this pass stops retrying it.
  const unsettledContainerIds = new Set(remainingContainerIds);
  let createdCount = 0;
  let progressed = true;

  while (progressed && input.isCurrent()) {
    progressed = false;

    for (const intent of pendingIntents) {
      if (!remainingContainerIds.has(intent.containerId)) {
        continue;
      }

      const result = await trySyncPendingContainerContentsContainerCreateIntent(
        {
          host,
          isCreatePending: (containerId) =>
            unsettledContainerIds.has(containerId),
          isCurrent: input.isCurrent,
          isRemoteSyncBlocked: input.isRemoteSyncBlocked,
          intent,
          policyOperation: input.policyOperation,
          requestRemoteReconciliation: input.requestRemoteReconciliation,
          requestSyncAfter: input.requestSyncAfter,
          state,
        },
      );
      if (result === "abandoned") {
        return createdCount;
      }

      if (
        settleCreateIntentResult(
          result,
          intent.containerId,
          remainingContainerIds,
          unsettledContainerIds,
        )
      ) {
        progressed = true;
        createdCount += 1;
      }
    }
  }

  return createdCount;
}
