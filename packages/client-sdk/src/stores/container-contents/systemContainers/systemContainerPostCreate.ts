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
      ...(created.shouldRequestSync
        ? {
            createIntent: {
              ...(deferCreateIntent ? { awaitParentListing: true } : {}),
              parentContainerId: remoteRoot.container.id,
            },
          }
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

type PostRebaseAction =
  | {
      readonly kind: "adopt";
      readonly remoteTarget: ContainerState;
    }
  | { readonly kind: "defer" }
  | {
      readonly kind: "reject";
      readonly remoteTarget: ContainerState;
    }
  | { readonly kind: "insert" };

function resolvePostRebaseAction(input: {
  readonly created: ContainerState;
  readonly deferCreateIntent: boolean;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): PostRebaseAction {
  const remoteTarget = findSystemContainerCreatedAfterRemoteHydrationTarget(
    input.state,
    input.systemSlot,
    input.created,
  );
  if (!remoteTarget) {
    return input.deferCreateIntent ? { kind: "defer" } : { kind: "insert" };
  }
  const verdict = checkAdoptCreatedSystemContainerSync({
    created: input.created,
    remoteTarget,
    state: input.state,
  });
  if (verdict === "verified") {
    return { kind: "adopt", remoteTarget };
  }
  if (verdict === "rejected") {
    return { kind: "reject", remoteTarget };
  }
  return { kind: "defer" };
}

type RejectedReconciliationTarget =
  | { readonly kind: "root"; readonly containerState: ContainerState }
  | { readonly kind: "system"; readonly containerState: ContainerState };

async function reportRejectedSystemPostCreateTargets(
  state: ContainerContentsStoreState,
  targets: readonly RejectedReconciliationTarget[],
): Promise<void> {
  if (targets.length === 0) return;
  try {
    for (const target of targets) {
      if (target.kind === "system") {
        await isVerifiedLocalSystemReconciliationTarget({
          remoteSystemState: target.containerState,
          state,
        });
      } else {
        await isVerifiedLocalRootReconciliationTarget({
          remoteRootState: target.containerState,
          state,
        });
      }
    }
  } catch (error) {
    const message =
      "Container contents: failed to report rejected system-container reconciliation";
    if (state.runtime.util.logError) {
      state.runtime.util.logError(message, error);
    } else {
      state.runtime.util.log(message);
    }
  }
}

type PreRebaseAction =
  | { readonly kind: "adopt"; readonly remoteTarget: ContainerState }
  | {
      readonly deferCreateIntent: boolean;
      readonly kind: "rebase";
      readonly remoteRoot: ContainerState;
    }
  | {
      readonly kind: "insert";
      readonly rejectedTargets: readonly RejectedReconciliationTarget[];
    };

function resolvePreRebaseAction(input: {
  readonly created: CreatedChildContainerState;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): PreRebaseAction {
  const { created, state, systemSlot } = input;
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
    return { kind: "adopt", remoteTarget };
  }
  const remoteRoot = findCreatedSystemContainerRebaseRoot({ created, state });
  const rootVerdict = remoteRoot
    ? checkRebaseCreatedSystemContainerSync({
        created: created.containerState,
        remoteRoot,
        state,
      })
    : null;
  if (remoteRoot && rootVerdict === "verified") {
    return {
      deferCreateIntent: targetVerdict === "uncached",
      kind: "rebase",
      remoteRoot,
    };
  }
  const rejectedTargets: RejectedReconciliationTarget[] = [];
  if (remoteTarget && targetVerdict === "rejected") {
    rejectedTargets.push({ containerState: remoteTarget, kind: "system" });
  }
  if (remoteRoot && rootVerdict === "rejected") {
    rejectedTargets.push({ containerState: remoteRoot, kind: "root" });
  }
  return { kind: "insert", rejectedTargets };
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
  await rebaseCreatedSystemContainerOntoRemoteRoot({
    created,
    deferCreateIntent,
    isCurrent,
    remoteRoot,
    state,
  });
  if (!isCurrent()) return null;
  // Keep post-rebase lookup, verdict, and local insertion in one synchronous
  // turn so hydration cannot mutate or remove the rebased root in a microtask
  // gap between deciding not to adopt and inserting into `containersById`.
  const action = resolvePostRebaseAction({
    created: created.containerState,
    deferCreateIntent,
    state,
    systemSlot,
  });
  if (action.kind === "adopt") {
    await reconcileCreatedSystemContainerIntoTarget({
      created,
      isCurrent,
      remoteTarget: action.remoteTarget,
      state,
    });
    return isCurrent()
      ? { adopted: true, containerState: action.remoteTarget }
      : null;
  }
  const inserted = insertLocalCreatedSystemContainer({
    created,
    deferSync: action.kind === "defer",
    logLabel,
    state,
    syncAgent,
    systemSlot,
  });
  if (action.kind === "defer") {
    state.containerParentIdsNeedingHydration.add(remoteRoot.container.id);
    syncAgent.scheduleRemoteHydration?.();
  } else if (action.kind === "reject") {
    await reportRejectedSystemPostCreateTargets(state, [
      { containerState: action.remoteTarget, kind: "system" },
    ]);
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
  const action = resolvePreRebaseAction({ created, state, systemSlot });
  if (action.kind === "adopt") {
    await reconcileCreatedSystemContainerIntoTarget({
      created,
      isCurrent,
      remoteTarget: action.remoteTarget,
      state,
    });
    return isCurrent()
      ? { adopted: true, containerState: action.remoteTarget }
      : null;
  }
  if (action.kind === "rebase") {
    return finalizeRebasedSystemContainer({
      created,
      deferCreateIntent: action.deferCreateIntent,
      isCurrent,
      logLabel,
      remoteRoot: action.remoteRoot,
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
  await reportRejectedSystemPostCreateTargets(state, action.rejectedTargets);
  return inserted;
}
