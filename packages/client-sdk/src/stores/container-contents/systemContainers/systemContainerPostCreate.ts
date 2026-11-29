import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { CreatedChildContainerState } from "../../../workflows/container-contents/container-state/types";
import {
  checkLocalRootReconciliationTargetSync,
  checkLocalSystemReconciliationTargetSync,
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
import { findRootContainerState } from "./systemContainerLookup";

function findSystemContainerCreatedAfterRemoteHydrationTarget(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  created: ContainerState,
): ContainerState | null {
  if (isRemoteBackedContainerState(created)) {
    return null;
  }

  const currentRoot = findRootContainerState(state);
  const organizationId =
    currentRoot?.container.organizationId || state.runtime.auth.organizationId;
  const expectedRootId =
    currentRoot?.container.id ?? state.runtime.auth.rootContainerId;
  for (const candidate of state.containersById.values()) {
    const container = candidate.container;
    if (
      container.systemSlot !== systemSlot ||
      container.id === created.container.id ||
      !isRemoteBackedContainerState(candidate)
    ) {
      continue;
    }
    if (expectedRootId && container.parentId !== expectedRootId) continue;
    if (organizationId && container.organizationId !== organizationId) continue;
    return candidate;
  }
  return null;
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
  deferCreateIntent?: boolean | undefined;
  isCurrent: ContainerWriteGuard;
  remoteRoot: ContainerState;
  state: ContainerContentsStoreState;
}): Promise<void> {
  const { created, deferCreateIntent, remoteRoot, state } = input;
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
      ...(created.shouldRequestSync && !deferCreateIntent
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

function checkAdoptCreatedSystemContainerSync(input: {
  readonly created: ContainerState;
  readonly remoteTarget: ContainerState;
  readonly state: ContainerContentsStoreState;
}): "verified" | "uncached" | "rejected" {
  const { created, remoteTarget, state } = input;
  const isPreAuth = !created.container.organizationId;
  if (
    isPreAuth ||
    remoteTarget.container.parentId === state.runtime.auth.rootContainerId
  ) {
    return checkLocalSystemReconciliationTargetSync({
      allowDurableSessionRole: !isPreAuth,
      remoteSystemState: remoteTarget,
      state,
    });
  }
  return "verified";
}

function checkRebaseCreatedSystemContainerSync(input: {
  readonly created: ContainerState;
  readonly remoteRoot: ContainerState;
  readonly state: ContainerContentsStoreState;
}): "verified" | "uncached" | "rejected" {
  const { created, remoteRoot, state } = input;
  if (
    !created.container.organizationId ||
    remoteRoot.container.id === state.runtime.auth.rootContainerId
  ) {
    return checkLocalRootReconciliationTargetSync({
      remoteRootState: remoteRoot,
      state,
    });
  }
  return "verified";
}

function insertLocalCreatedSystemContainer(input: {
  readonly created: CreatedChildContainerState;
  readonly deferSync?: boolean | undefined;
  readonly logLabel: string;
  readonly state: ContainerContentsStoreState;
  readonly syncAgent: ContainerContentsStoreSyncAgent;
  readonly systemSlot: ContainerSystemSlot;
}): { adopted: boolean; containerState: ContainerState } {
  const { created, deferSync, state, syncAgent, systemSlot } = input;
  state.containersById.set(
    created.containerState.container.id,
    created.containerState,
  );
  updateContainerContentsSnapshot(state);
  if (!deferSync && createdSystemContainerNeedsSync(state, created)) {
    syncAgent.scheduleSync();
  }
  state.runtime.util.log(
    `${input.logLabel}: ensured system container "${systemSlot}"`,
  );
  return { adopted: false, containerState: created.containerState };
}

type RebasePostCreateResult =
  | {
      readonly adopted: true;
      readonly containerState: ContainerState;
    }
  | {
      readonly adopted: false;
      readonly deferredForUncachedTarget?: boolean | undefined;
      readonly rejectedTarget?: ContainerState | undefined;
    };

async function rebaseAndAdoptCreatedSystemContainer(input: {
  readonly created: CreatedChildContainerState;
  readonly deferCreateIntent: boolean;
  readonly isCurrent: ContainerWriteGuard;
  readonly remoteRoot: ContainerState;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): Promise<RebasePostCreateResult | null> {
  const {
    created,
    deferCreateIntent,
    isCurrent,
    remoteRoot,
    state,
    systemSlot,
  } = input;
  await rebaseCreatedSystemContainerOntoRemoteRoot({
    created,
    deferCreateIntent,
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
  if (!remoteTarget) {
    return { adopted: false, deferredForUncachedTarget: deferCreateIntent };
  }
  const verdict = checkAdoptCreatedSystemContainerSync({
    created: created.containerState,
    remoteTarget,
    state,
  });
  if (verdict !== "verified") {
    return verdict === "rejected"
      ? { adopted: false, rejectedTarget: remoteTarget }
      : { adopted: false, deferredForUncachedTarget: true };
  }
  await reconcileCreatedSystemContainerIntoTarget({
    created,
    isCurrent,
    remoteTarget,
    state,
  });
  return isCurrent() ? { adopted: true, containerState: remoteTarget } : null;
}

async function reportRejectedSystemPostCreateMatches(input: {
  readonly remoteRoot: ContainerState | null;
  readonly remoteTarget: ContainerState | null;
  readonly rootVerdict: "verified" | "uncached" | "rejected" | null;
  readonly state: ContainerContentsStoreState;
  readonly targetVerdict: "verified" | "uncached" | "rejected" | null;
}): Promise<void> {
  try {
    if (input.remoteTarget && input.targetVerdict === "rejected") {
      await isVerifiedLocalSystemReconciliationTarget({
        remoteSystemState: input.remoteTarget,
        state: input.state,
      });
    }
    if (input.remoteRoot && input.rootVerdict === "rejected") {
      await isVerifiedLocalRootReconciliationTarget({
        remoteRootState: input.remoteRoot,
        state: input.state,
      });
    }
  } catch (error) {
    const message =
      "Container contents: failed to report rejected system-container reconciliation";
    if (input.state.runtime.util.logError) {
      input.state.runtime.util.logError(message, error);
    } else {
      input.state.runtime.util.log(message);
    }
  }
}

async function finalizeRebasedSystemContainer(input: {
  readonly created: CreatedChildContainerState;
  readonly deferCreateIntent: boolean;
  readonly isCurrent: ContainerWriteGuard;
  readonly logLabel: string;
  readonly remoteRoot: ContainerState;
  readonly state: ContainerContentsStoreState;
  readonly syncAgent: ContainerContentsStoreSyncAgent;
  readonly systemSlot: ContainerSystemSlot;
}): Promise<{ adopted: boolean; containerState: ContainerState } | null> {
  const {
    created,
    deferCreateIntent,
    isCurrent,
    logLabel,
    remoteRoot,
    state,
    syncAgent,
    systemSlot,
  } = input;
  const rebaseResult = await rebaseAndAdoptCreatedSystemContainer({
    created,
    deferCreateIntent,
    isCurrent,
    remoteRoot,
    state,
    systemSlot,
  });
  if (!rebaseResult) return null;
  if (rebaseResult.adopted) return rebaseResult;
  if (!isCurrent()) return null;
  const inserted = insertLocalCreatedSystemContainer({
    created,
    deferSync: Boolean(rebaseResult.deferredForUncachedTarget),
    logLabel,
    state,
    syncAgent,
    systemSlot,
  });
  if (rebaseResult.deferredForUncachedTarget) {
    state.containerParentIdsNeedingHydration.add(remoteRoot.container.id);
    syncAgent.scheduleRemoteHydration?.();
  }
  if (rebaseResult.rejectedTarget) {
    await reportRejectedSystemPostCreateMatches({
      remoteRoot: null,
      remoteTarget: rebaseResult.rejectedTarget,
      rootVerdict: null,
      state,
      targetVerdict: "rejected",
    });
  }
  return inserted;
}

export async function finalizeCreatedSystemContainer(input: {
  created: CreatedChildContainerState;
  logLabel: string;
  state: ContainerContentsStoreState;
  syncAgent: ContainerContentsStoreSyncAgent;
  systemSlot: ContainerSystemSlot;
  isCurrent?: ContainerWriteGuard | undefined;
}): Promise<{ adopted: boolean; containerState: ContainerState } | null> {
  const { created, logLabel, state, syncAgent, systemSlot } = input;
  const isCurrent = input.isCurrent ?? (() => true);
  // Keep every no-target / uncached / rejected decision and local insertion in
  // one synchronous turn so remote root hydration cannot delete the captured
  // parent in a microtask gap and leave the inserted candidate orphaned.
  const remoteTarget = findSystemContainerCreatedAfterRemoteHydrationTarget(
    state,
    systemSlot,
    created.containerState,
  );
  const targetVerdict = remoteTarget
    ? checkAdoptCreatedSystemContainerSync({
        created: created.containerState,
        remoteTarget,
        state,
      })
    : null;
  if (remoteTarget && targetVerdict === "verified") {
    await reconcileCreatedSystemContainerIntoTarget({
      created,
      isCurrent,
      remoteTarget,
      state,
    });
    return isCurrent() ? { adopted: true, containerState: remoteTarget } : null;
  }

  // The remote root can arrive before its system child. Rebase the persisted
  // candidate now so that a later same-slot child matches normal reconciliation
  // instead of leaving the candidate under the deleted pre-auth root.
  const remoteRoot = findCreatedSystemContainerRebaseRoot({ created, state });
  const rootVerdict = remoteRoot
    ? checkRebaseCreatedSystemContainerSync({
        created: created.containerState,
        remoteRoot,
        state,
      })
    : null;
  if (remoteRoot && rootVerdict === "verified") {
    return finalizeRebasedSystemContainer({
      created,
      deferCreateIntent: targetVerdict === "uncached",
      isCurrent,
      logLabel,
      remoteRoot,
      state,
      syncAgent,
      systemSlot,
    });
  }

  if (!isCurrent()) return null;
  const inserted = insertLocalCreatedSystemContainer({
    created,
    logLabel,
    state,
    syncAgent,
    systemSlot,
  });
  await reportRejectedSystemPostCreateMatches({
    remoteRoot,
    remoteTarget,
    rootVerdict,
    state,
    targetVerdict,
  });
  return inserted;
}
