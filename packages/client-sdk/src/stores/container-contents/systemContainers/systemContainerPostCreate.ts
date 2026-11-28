import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { CreatedChildContainerState } from "../../../workflows/container-contents/container-state/types";
import {
  isVerifiedLocalRootReconciliationTarget,
  isVerifiedLocalSystemReconciliationTarget,
} from "../../../workflows/container-contents/remoteHydration";
import { isRemoteBackedContainerState } from "../remoteEvents/remoteBackedContainerState";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import { updateContainerContentsSnapshot } from "../state";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";
import {
  findRootContainerState,
  findSystemContainerStateForRoot,
} from "./systemContainerLookup";

function findSystemContainerCreatedAfterRemoteHydrationTarget(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  created: ContainerState,
): ContainerState | null {
  if (isRemoteBackedContainerState(created)) {
    return null;
  }

  const currentRoot = findRootContainerState(state);
  const remoteTarget = findSystemContainerStateForRoot(
    state,
    systemSlot,
    currentRoot,
  );
  if (
    !remoteTarget ||
    remoteTarget.container.id === created.container.id ||
    !isRemoteBackedContainerState(remoteTarget)
  ) {
    return null;
  }

  return remoteTarget;
}

function findCreatedSystemContainerRebaseRoot(input: {
  created: CreatedChildContainerState;
  state: ContainerContentsStoreState;
}): ContainerState | null {
  const { containerState } = input.created;
  const currentRoot = findRootContainerState(input.state);
  if (
    !currentRoot ||
    !isRemoteBackedContainerState(currentRoot) ||
    (containerState.container.parentId === currentRoot.container.id &&
      containerState.container.organizationId ===
        currentRoot.container.organizationId)
  ) {
    return null;
  }
  return currentRoot;
}

async function rebaseCreatedSystemContainerOntoRemoteRoot(input: {
  created: CreatedChildContainerState;
  isCurrent: ContainerWriteGuard;
  remoteRoot: ContainerState;
  state: ContainerContentsStoreState;
}): Promise<void> {
  const { created, remoteRoot, state } = input;
  const containerState = created.containerState;
  const rebasedContainer = {
    ...containerState.container,
    organizationId: remoteRoot.container.organizationId,
    parentId: remoteRoot.container.id,
  };
  const persistedContainer = await state.persistence.saveContainer(
    state.runtime.infra.execSql,
    rebasedContainer,
    containerState.record,
    {
      ...(created.shouldRequestSync
        ? { createIntent: { parentContainerId: remoteRoot.container.id } }
        : {}),
      stillCurrent: input.isCurrent,
    },
  );
  if (!input.isCurrent()) return;
  containerState.container = persistedContainer;
}

async function reconcileCreatedSystemContainerIntoTarget(input: {
  created: CreatedChildContainerState;
  isCurrent: ContainerWriteGuard;
  remoteTarget: ContainerState;
  state: ContainerContentsStoreState;
}): Promise<void> {
  if (!input.isCurrent()) return;
  await input.state.persistence.reconcileLocalSystemContainer(
    input.state.runtime.infra.execSql,
    {
      localContainerId: input.created.containerState.container.id,
      remoteContainerId: input.remoteTarget.container.id,
      remoteOrganizationId: input.remoteTarget.container.organizationId,
      stillCurrent: input.isCurrent,
    },
  );
}

/**
 * A peer's metadata hint can queue the container's read while its create was
 * in flight; a pass that ran before the install could not sync it.
 */
function createdSystemContainerNeedsSync(
  state: ContainerContentsStoreState,
  created: CreatedChildContainerState,
): boolean {
  const metadataDocumentId = created.containerState.record.documentId;
  return (
    created.shouldRequestSync ||
    (typeof metadataDocumentId === "string" &&
      state.metadataDocumentIdsNeedingSync.has(metadataDocumentId))
  );
}

async function canAdoptCreatedSystemContainerIntoTarget(input: {
  readonly created: ContainerState;
  readonly remoteTarget: ContainerState;
  readonly state: ContainerContentsStoreState;
}): Promise<boolean> {
  const { created, remoteTarget, state } = input;
  // Require a live verified creator role whenever folding into the
  // acknowledged session root's system slot or from a pre-login container.
  if (
    !created.container.organizationId ||
    remoteTarget.container.parentId === state.runtime.auth.rootContainerId
  ) {
    return isVerifiedLocalSystemReconciliationTarget({
      remoteSystemState: remoteTarget,
      state,
    });
  }
  return true;
}

async function canRebaseCreatedSystemContainerOntoRoot(input: {
  readonly created: ContainerState;
  readonly remoteRoot: ContainerState;
  readonly state: ContainerContentsStoreState;
}): Promise<boolean> {
  const { created, remoteRoot, state } = input;
  if (
    !created.container.organizationId ||
    remoteRoot.container.id === state.runtime.auth.rootContainerId
  ) {
    return isVerifiedLocalRootReconciliationTarget({
      remoteRootState: remoteRoot,
      state,
    });
  }
  return true;
}

async function adoptVerifiedSystemTarget(input: {
  readonly created: CreatedChildContainerState;
  readonly isCurrent: ContainerWriteGuard;
  readonly remoteTarget: ContainerState;
  readonly state: ContainerContentsStoreState;
}): Promise<boolean> {
  const { created, isCurrent, remoteTarget, state } = input;
  if (
    !(await canAdoptCreatedSystemContainerIntoTarget({
      created: created.containerState,
      remoteTarget,
      state,
    }))
  ) {
    return false;
  }
  if (!isCurrent()) return false;
  await reconcileCreatedSystemContainerIntoTarget({
    created,
    isCurrent,
    remoteTarget,
    state,
  });
  return true;
}

async function rebaseAndAdoptCreatedSystemContainer(input: {
  readonly created: CreatedChildContainerState;
  readonly isCurrent: ContainerWriteGuard;
  readonly remoteRoot: ContainerState;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): Promise<{ adopted: boolean; containerState: ContainerState } | null> {
  const { created, isCurrent, remoteRoot, state, systemSlot } = input;
  if (
    !(await canRebaseCreatedSystemContainerOntoRoot({
      created: created.containerState,
      remoteRoot,
      state,
    }))
  ) {
    return null;
  }
  if (!isCurrent()) return null;
  await rebaseCreatedSystemContainerOntoRemoteRoot({
    created,
    isCurrent,
    remoteRoot,
    state,
  });
  if (!isCurrent()) return null;
  const remoteTarget = findSystemContainerCreatedAfterRemoteHydrationTarget(
    state,
    systemSlot,
    created.containerState,
  );
  if (
    remoteTarget &&
    (await adoptVerifiedSystemTarget({
      created,
      isCurrent,
      remoteTarget,
      state,
    }))
  ) {
    return isCurrent() ? { adopted: true, containerState: remoteTarget } : null;
  }
  return null;
}

export async function finalizeCreatedSystemContainer(input: {
  created: CreatedChildContainerState;
  logLabel: string;
  state: ContainerContentsStoreState;
  syncAgent: ContainerContentsStoreSyncAgent;
  systemSlot: ContainerSystemSlot;
  isCurrent?: ContainerWriteGuard | undefined;
}): Promise<{ adopted: boolean; containerState: ContainerState } | null> {
  const { created, state, syncAgent, systemSlot } = input;
  const isCurrent = input.isCurrent ?? (() => true);
  // Keep the no-target check and local insertion in one synchronous turn. If
  // we yielded between them, remote root hydration could delete the captured
  // parent in that gap and this create would land as an orphan afterward.
  const remoteTarget = findSystemContainerCreatedAfterRemoteHydrationTarget(
    state,
    systemSlot,
    created.containerState,
  );
  if (
    remoteTarget &&
    (await adoptVerifiedSystemTarget({
      created,
      isCurrent,
      remoteTarget,
      state,
    }))
  ) {
    return isCurrent() ? { adopted: true, containerState: remoteTarget } : null;
  }

  // The remote root can arrive before its system child. Rebase the persisted
  // candidate now so that a later same-slot child matches normal reconciliation
  // instead of leaving the candidate under the deleted pre-auth root.
  const remoteRoot = findCreatedSystemContainerRebaseRoot({ created, state });
  if (remoteRoot) {
    const adoptedAfterRebase = await rebaseAndAdoptCreatedSystemContainer({
      created,
      isCurrent,
      remoteRoot,
      state,
      systemSlot,
    });
    if (adoptedAfterRebase) return adoptedAfterRebase;
  }

  if (!isCurrent()) return null;
  state.containersById.set(
    created.containerState.container.id,
    created.containerState,
  );
  updateContainerContentsSnapshot(state);
  if (createdSystemContainerNeedsSync(state, created)) {
    syncAgent.scheduleSync();
  }
  state.runtime.util.log(
    `${input.logLabel}: ensured system container "${systemSlot}"`,
  );
  return { adopted: false, containerState: created.containerState };
}
