import type { LocalRootDescendantReparentInput } from "../containerPersistence";
import {
  moveIndexedContainerChild,
  removeIndexedContainerChild,
} from "./lanes/childIndex";
import { buildLocalRootDescendantReparents } from "./rootFold/descendantReparents";
import {
  isSessionRootState,
  isVerifiedLocalRootReconciliationTarget,
  isVerifiedLocalSystemReconciliationTarget,
} from "./rootFold/reconciliationTargets";
import type {
  ContainerChildIndex,
  ContainerState,
  RemoteContainerHydrationState,
} from "./types";

export function hasRemoteContainerMetadataState(
  containerState: ContainerState,
): boolean {
  return (
    typeof containerState.record.documentId === "string" &&
    containerState.record.documentId.length > 0 &&
    typeof containerState.record.accessStateHash === "string" &&
    containerState.record.accessStateHash.length > 0 &&
    typeof containerState.container.metadataDocumentId === "string" &&
    containerState.container.metadataDocumentId.length > 0
  );
}

function isLocalOnlyRootContainerState(
  containerState: ContainerState,
): boolean {
  return (
    containerState.container.parentId === null &&
    !containerState.container.systemSlot &&
    !hasRemoteContainerMetadataState(containerState)
  );
}

function applyLocalRootDescendantReparents(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  descendantReparents: ReadonlyArray<LocalRootDescendantReparentInput>;
  descendants: ReadonlyArray<ContainerState>;
  remoteRootState: ContainerState;
  updatedAt: string;
}): void {
  const {
    childIdsByParentId,
    descendantReparents,
    descendants,
    remoteRootState,
    updatedAt,
  } = input;
  const reparentByContainerId = new Map(
    descendantReparents.map((reparent) => [reparent.containerId, reparent]),
  );

  for (const descendant of descendants) {
    const previousParentId = descendant.container.parentId;
    const reparent = reparentByContainerId.get(descendant.container.id);
    if (!reparent) {
      continue;
    }

    descendant.container = {
      ...descendant.container,
      organizationId: remoteRootState.container.organizationId,
      parentId: reparent.parentContainerId,
      localUpdatedAt: updatedAt,
      updatedAt: descendant.container.serverUpdatedAt ?? updatedAt,
    };
    moveIndexedContainerChild(
      childIdsByParentId,
      descendant.container.id,
      previousParentId,
      reparent.parentContainerId,
    );
  }
}

function adoptReconciledSessionRoot(input: {
  localRootState: ContainerState;
  remoteRootState: ContainerState;
  state: RemoteContainerHydrationState;
}): void {
  const { localRootState, remoteRootState, state } = input;
  const adopter = state.runtime.adoptRootContainer;
  const defaultOrganizationId = state.runtime.auth.defaultOrganizationId;
  const userId = state.runtime.auth.userId;
  if (
    !adopter ||
    !defaultOrganizationId ||
    defaultOrganizationId === remoteRootState.container.organizationId ||
    !userId
  ) {
    return;
  }

  // Personal-org adoption waits for the complete root lane so hydration cannot
  // re-enter the store before its child lanes are applied. The heuristic is
  // intentionally personal-only, so use this exact durable identity pair to
  // close the corresponding recovery gap for an active secondary organization.
  adopter({
    domainScope: state.runtime.state.domainScope,
    expectedContainerId: localRootState.container.id,
    nextContainerId: remoteRootState.container.id,
    organizationId: remoteRootState.container.organizationId,
    userId,
  });
}

async function reconcileLocalOnlyRootContainer(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  isCurrent?: (() => boolean) | undefined;
  localRootState: ContainerState;
  remoteRootState: ContainerState;
  state: RemoteContainerHydrationState;
}): Promise<void> {
  const { childIdsByParentId, localRootState, remoteRootState, state } = input;
  const execSql = state.runtime.infra.execSql;
  const updatedAt = new Date().toISOString();
  const { descendantReparents, descendants } =
    buildLocalRootDescendantReparents({
      localRootState,
      remoteRootState,
      state,
    });

  await state.persistence.reconcileLocalRootContainer(execSql, {
    descendantReparents,
    localRootContainerId: localRootState.container.id,
    remoteOrganizationId: remoteRootState.container.organizationId,
    remoteRootContainerId: remoteRootState.container.id,
    stillCurrent: input.isCurrent,
    updatedAt,
  });
  if (input.isCurrent?.() === false) {
    return;
  }
  applyLocalRootDescendantReparents({
    childIdsByParentId,
    descendantReparents,
    descendants,
    remoteRootState,
    updatedAt,
  });

  if (childIdsByParentId) {
    removeIndexedContainerChild(
      childIdsByParentId,
      localRootState.container.id,
      localRootState.container.parentId,
    );
    childIdsByParentId.delete(localRootState.container.id);
  }
  state.containersById.delete(localRootState.container.id);
  adoptReconciledSessionRoot({ localRootState, remoteRootState, state });
  state.runtime.util.log(
    `Container contents: reconciled local root ${localRootState.container.id} into remote root ${remoteRootState.container.id}`,
  );
}

export async function reconcileLocalOnlyRootContainers(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  isCurrent?: (() => boolean) | undefined;
  requestDocumentPriming?: (() => void) | undefined;
  remoteRootState: ContainerState;
  state: RemoteContainerHydrationState;
}): Promise<number> {
  const { childIdsByParentId, remoteRootState, state } = input;
  if (
    input.isCurrent?.() === false ||
    !isSessionRootState(remoteRootState, state)
  ) {
    return 0;
  }

  const localRootStates = Array.from(state.containersById.values()).filter(
    (containerState) =>
      containerState.container.id !== remoteRootState.container.id &&
      isLocalOnlyRootContainerState(containerState),
  );
  // The unsigned login answer names the root; only the verified root created
  // by the session user may absorb local content (see rootFold/reconciliationTargets).
  // Checked only when there is local root content to merge, from the cached
  // role alone, so a local refresh never waits on the network.
  if (
    localRootStates.length > 0 &&
    !(await isVerifiedLocalRootReconciliationTarget({ remoteRootState, state }))
  ) {
    return 0;
  }

  let reconciledRootContainerCount = 0;
  for (const localRootState of localRootStates) {
    if (input.isCurrent?.() === false) {
      return reconciledRootContainerCount;
    }
    await reconcileLocalOnlyRootContainer({
      childIdsByParentId,
      isCurrent: input.isCurrent,
      localRootState,
      remoteRootState,
      state,
    });
    if (input.isCurrent?.() === false) {
      return reconciledRootContainerCount;
    }
    reconciledRootContainerCount += 1;
  }
  // A remote system child can be applied before its remote root (for example,
  // from an earlier page/pass). Its local twin does not match while it is still
  // parented to the pre-auth root. Root reconciliation fixes the parent and
  // organization, so retry every already-known remote system sibling now. The
  // normal root-first ordering still reconciles when the remote system arrives.
  let reconciledSystemContainerCount = 0;
  for (const knownRemoteSystemState of Array.from(
    state.containersById.values(),
  )) {
    if (
      (knownRemoteSystemState.container.systemSlot ?? null) !== null &&
      hasRemoteContainerMetadataState(knownRemoteSystemState)
    ) {
      reconciledSystemContainerCount +=
        await reconcileLocalOnlySystemContainers({
          childIdsByParentId,
          isCurrent: input.isCurrent,
          remoteSystemState: knownRemoteSystemState,
          state,
        });
    }
  }
  if (reconciledRootContainerCount + reconciledSystemContainerCount > 0) {
    input.requestDocumentPriming?.();
  }

  return reconciledRootContainerCount;
}

function isLocalOnlySystemContainerState(input: {
  containerState: ContainerState;
  movingOntoSlot?: ContainerState | undefined;
  remoteSystemState: ContainerState;
  state: RemoteContainerHydrationState;
}): boolean {
  const { containerState, remoteSystemState, state } = input;
  const localSystemSlot = containerState.container.systemSlot ?? null;
  const remoteSystemSlot = remoteSystemState.container.systemSlot ?? null;

  if (
    remoteSystemSlot === null ||
    localSystemSlot === null ||
    (localSystemSlot !== remoteSystemSlot &&
      containerState !== input.movingOntoSlot) ||
    containerState.container.id === remoteSystemState.container.id ||
    hasRemoteContainerMetadataState(containerState)
  ) {
    return false;
  }

  const sharesRemoteParent =
    containerState.container.parentId === remoteSystemState.container.parentId;
  if (
    sharesRemoteParent &&
    containerState.container.organizationId ===
      remoteSystemState.container.organizationId
  ) {
    return true;
  }

  const homeOrganizationId = state.runtime.auth.organizationId;
  if (
    !homeOrganizationId ||
    remoteSystemState.container.organizationId !== homeOrganizationId ||
    containerState.container.organizationId !== ""
  ) {
    return false;
  }

  // A first launch that registers keeps its root: the root becomes the
  // account's in place, and a copy made under it before sign-in still has no
  // organization although it already sits beside the account's container.
  if (sharesRemoteParent) {
    return true;
  }

  const localParentId = containerState.container.parentId;
  const localParentState = localParentId
    ? state.containersById.get(localParentId)
    : null;

  return !localParentState || isLocalOnlyRootContainerState(localParentState);
}

function findLocalOnlySystemContainerStates(input: {
  movingOntoSlot?: ContainerState | undefined;
  remoteSystemState: ContainerState;
  state: RemoteContainerHydrationState;
}): ContainerState[] {
  const { remoteSystemState, state } = input;
  if ((remoteSystemState.container.systemSlot ?? null) === null) {
    return [];
  }

  return Array.from(state.containersById.values()).filter((containerState) =>
    isLocalOnlySystemContainerState({
      containerState,
      movingOntoSlot: input.movingOntoSlot,
      remoteSystemState,
      state,
    }),
  );
}

function applyLocalSystemContainerChildReparents(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  localSystemState: ContainerState;
  remoteSystemState: ContainerState;
  state: RemoteContainerHydrationState;
  updatedAt: string;
}): void {
  const { childIdsByParentId, localSystemState, remoteSystemState, state } =
    input;
  const localContainerId = localSystemState.container.id;
  // Read from the map, not the pass's child index, which misses a child
  // created while the pass runs.
  const childContainerIds = Array.from(state.containersById.values()).flatMap(
    (containerState) =>
      containerState.container.parentId === localContainerId
        ? [containerState.container.id]
        : [],
  );

  for (const childContainerId of childContainerIds) {
    const childState = state.containersById.get(childContainerId);
    if (!childState) {
      continue;
    }

    const previousParentId = childState.container.parentId;
    childState.container = {
      ...childState.container,
      organizationId: remoteSystemState.container.organizationId,
      parentId: remoteSystemState.container.id,
      localUpdatedAt: input.updatedAt,
      updatedAt: childState.container.serverUpdatedAt ?? input.updatedAt,
    };
    moveIndexedContainerChild(
      childIdsByParentId,
      childState.container.id,
      previousParentId,
      remoteSystemState.container.id,
    );
  }
}

async function reconcileLocalOnlySystemContainer(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  isCurrent?: (() => boolean) | undefined;
  localSystemState: ContainerState;
  remoteSystemState: ContainerState;
  state: RemoteContainerHydrationState;
}): Promise<void> {
  const { childIdsByParentId, localSystemState, remoteSystemState, state } =
    input;
  const updatedAt = new Date().toISOString();
  const execSql = state.runtime.infra.execSql;

  await state.persistence.reconcileLocalSystemContainer(execSql, {
    localContainerId: localSystemState.container.id,
    remoteContainerId: remoteSystemState.container.id,
    remoteOrganizationId: remoteSystemState.container.organizationId,
    stillCurrent: input.isCurrent,
    updatedAt,
  });
  if (input.isCurrent?.() === false) {
    return;
  }
  applyLocalSystemContainerChildReparents({
    childIdsByParentId,
    localSystemState,
    remoteSystemState,
    state,
    updatedAt,
  });

  if (childIdsByParentId) {
    removeIndexedContainerChild(
      childIdsByParentId,
      localSystemState.container.id,
      localSystemState.container.parentId,
    );
    childIdsByParentId.delete(localSystemState.container.id);
  }
  state.containersById.delete(localSystemState.container.id);
  state.runtime.util.log(
    `Container contents: reconciled local system container ${localSystemState.container.id} into remote system container ${remoteSystemState.container.id}`,
  );
}

export async function reconcileLocalOnlySystemContainers(input: {
  childIdsByParentId?: ContainerChildIndex | undefined;
  isCurrent?: (() => boolean) | undefined;
  /**
   * A local system container on another slot that its owner is moving onto
   * the remote container's slot: it folds as a copy already on that slot
   * does, under the same location and creator checks.
   */
  movingOntoSlot?: ContainerState | undefined;
  requestDocumentPriming?: (() => void) | undefined;
  remoteSystemState: ContainerState;
  state: RemoteContainerHydrationState;
}): Promise<number> {
  const { childIdsByParentId, remoteSystemState, state } = input;
  if (input.isCurrent?.() === false) {
    return 0;
  }
  const candidates = findLocalOnlySystemContainerStates({
    movingOntoSlot: input.movingOntoSlot,
    remoteSystemState,
    state,
  });
  // Pre-auth candidates (`organizationId === ""`) always require a live
  // in-memory verified creator role. Same-org local twins already living under
  // the verified session root also accept a durable `verified_session_roots`
  // role on cold start so post-merge folds complete without re-listing children.
  const isUnderSessionRoot =
    Boolean(state.runtime.auth.rootContainerId) &&
    remoteSystemState.container.parentId === state.runtime.auth.rootContainerId;
  const hasPreAuth = candidates.some(
    (candidate) => candidate.container.organizationId === "",
  );
  const hasSameOrgUnderSessionRoot =
    isUnderSessionRoot &&
    candidates.some((candidate) => candidate.container.organizationId !== "");
  const canFoldPreAuth =
    hasPreAuth &&
    (await isVerifiedLocalSystemReconciliationTarget({
      remoteSystemState,
      state,
    }));
  const canFoldSameOrgUnderSessionRoot =
    hasSameOrgUnderSessionRoot &&
    (canFoldPreAuth ||
      (await isVerifiedLocalSystemReconciliationTarget({
        allowDurableSessionRole: true,
        remoteSystemState,
        state,
      })));
  const localSystemStates = candidates.filter((candidate) =>
    candidate.container.organizationId === ""
      ? canFoldPreAuth
      : !isUnderSessionRoot || canFoldSameOrgUnderSessionRoot,
  );

  let reconciledSystemContainerCount = 0;
  for (const localSystemState of localSystemStates) {
    if (input.isCurrent?.() === false) {
      return reconciledSystemContainerCount;
    }
    await reconcileLocalOnlySystemContainer({
      childIdsByParentId,
      isCurrent: input.isCurrent,
      localSystemState,
      remoteSystemState,
      state,
    });
    if (input.isCurrent?.() === false) {
      return reconciledSystemContainerCount;
    }
    reconciledSystemContainerCount += 1;
  }
  if (reconciledSystemContainerCount > 0) {
    input.requestDocumentPriming?.();
  }

  return reconciledSystemContainerCount;
}
