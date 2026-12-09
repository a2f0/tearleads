import { base64ToBytes } from "@tearleads/encoding";
import {
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
} from "../../../workflows/container-contents/containerPersistence";
import { isRemoteBackedContainerState } from "../remoteEvents/remoteBackedContainerState";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import type {
  ContainerContentsStoreState,
  EnsureSystemContainerOptions,
} from "../types";

export function hasAdvancedManagedPrincipalReference(
  containerState: ContainerState,
): boolean {
  return (
    containerState.metadataReferencedPrincipals?.some(
      (principal) => principal.version > 1,
    ) ?? false
  );
}

// A deferred (`deferRemoteSync: true`) local system container re-homed onto
// a remote root has no create intent yet; if that root's child lane has not
// been listed yet, hold the new create intent until the listing can fold any
// existing remote twin on the same slot (#3290).
async function shouldAwaitRemoteRootParentListing(input: {
  containerState: ContainerState;
  execSql: ContainerContentsStoreState["runtime"]["infra"]["execSql"];
  parentContainerId: string;
  rootState: ContainerState | null;
}): Promise<boolean> {
  const { containerState, execSql, parentContainerId, rootState } = input;
  if (
    containerState.container.systemSlot == null ||
    rootState == null ||
    !isRemoteBackedContainerState(rootState) ||
    rootState.container.id !== parentContainerId
  ) {
    return false;
  }
  const [parentCheck] = await new ContainerSyncWatermarkRepository(
    execSql,
  ).loadCheckRecords([createContainerParentSyncLane(parentContainerId)]);
  return !parentCheck?.checkedAt;
}

export async function promoteExistingLocalSystemContainerSync(input: {
  containerState: ContainerState;
  logLabel: string;
  options: EnsureSystemContainerOptions;
  persistPromotion: (
    containerState: ContainerState,
    promotion: {
      awaitParentListing?: boolean | undefined;
      metadataUpdate?: Uint8Array | undefined;
      parentContainerId: string;
      queueCreateIntent: boolean;
    },
  ) => Promise<boolean>;
  rootState: ContainerState | null;
  state: ContainerContentsStoreState;
  syncAgent: ContainerContentsStoreSyncAgent;
  isCurrent?: ContainerWriteGuard | undefined;
}): Promise<boolean> {
  const { containerState, options, rootState, state, syncAgent } = input;
  const isCurrent = input.isCurrent ?? (() => true);
  const parentContainerId = containerState.container.parentId;
  if (
    options.deferRemoteSync ||
    !state.runtime.auth.isAuthenticated ||
    !parentContainerId ||
    containerState.record.documentId
  ) {
    return true;
  }

  if (
    options.skipAdvancedManagedRoot &&
    rootState &&
    hasAdvancedManagedPrincipalReference(rootState)
  ) {
    return true;
  }

  const execSql = state.runtime.infra.execSql;
  const [pendingCreateIntents, pendingUpdates] = await Promise.all([
    state.persistence.listPendingCreateIntents(execSql),
    state.persistence.listPendingUpdates(execSql, containerState.container.id),
  ]);
  if (!isCurrent()) return false;
  const hasPendingCreateIntent = pendingCreateIntents.some(
    (intent) => intent.containerId === containerState.container.id,
  );
  const shouldQueueCreateIntent = !hasPendingCreateIntent;
  const shouldQueueMetadataUpdate = pendingUpdates.length === 0;
  if (!shouldQueueCreateIntent && !shouldQueueMetadataUpdate) {
    return true;
  }

  const awaitParentListing = shouldQueueCreateIntent
    ? await shouldAwaitRemoteRootParentListing({
        containerState,
        execSql,
        parentContainerId,
        rootState,
      })
    : false;
  if (!isCurrent()) return false;

  const persisted = await input.persistPromotion(containerState, {
    ...(awaitParentListing ? { awaitParentListing: true } : {}),
    ...(shouldQueueMetadataUpdate
      ? {
          metadataUpdate: base64ToBytes(containerState.record.metadataUpdates),
        }
      : {}),
    parentContainerId,
    queueCreateIntent: shouldQueueCreateIntent,
  });
  if (!persisted || !isCurrent()) {
    return false;
  }

  syncAgent.scheduleSync();
  state.runtime.util.log(
    `${input.logLabel}: queued system container "${containerState.container.systemSlot ?? containerState.container.id}" for remote sync`,
  );
  return true;
}
