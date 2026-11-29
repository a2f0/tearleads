import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  hasRemoteContainerMetadataState,
  isVerifiedSessionRootContainer,
  isVerifiedSessionSystemContainer,
} from "../../../workflows/container-contents/remoteHydration";
import type { ContainerState } from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";

function isRootState(containerState: ContainerState): boolean {
  return (
    containerState.container.parentId === null &&
    !containerState.container.systemSlot
  );
}

function isPreAuthRootState(containerState: ContainerState): boolean {
  return (
    isRootState(containerState) &&
    !containerState.container.organizationId &&
    !containerState.container.metadataDocumentId
  );
}

function isEligibleAcknowledgedSessionRoot(
  state: ContainerContentsStoreState,
  candidate: ContainerState,
): boolean {
  if (candidate.container.effectiveAccessLevel !== "admin") {
    return false;
  }
  // A device-first local root has never been hydrated from the server, so it
  // cannot be a shared root created by another user.
  if (!hasRemoteContainerMetadataState(candidate)) {
    return true;
  }
  return isVerifiedSessionRootContainer(
    state.runtime.infra.execSql,
    candidate.container,
    state.runtime.auth.userId,
  );
}

function selectOrganizationRootState(
  state: ContainerContentsStoreState,
  rootStates: readonly ContainerState[],
  organizationId: string,
): ContainerState | null {
  const organizationRoots = rootStates.filter(
    (entry) => entry.container.organizationId === organizationId,
  );
  const acknowledgedRootId = state.runtime.auth.rootContainerId;
  if (acknowledgedRootId) {
    const candidate = organizationRoots.find(
      (entry) => entry.container.id === acknowledgedRootId,
    );
    return candidate && isEligibleAcknowledgedSessionRoot(state, candidate)
      ? candidate
      : null;
  }
  const singleRoot =
    organizationRoots.length === 1 ? organizationRoots[0] : undefined;
  if (!singleRoot) return null;
  if (organizationId === state.runtime.auth.defaultOrganizationId) {
    return isEligibleAcknowledgedSessionRoot(state, singleRoot)
      ? singleRoot
      : null;
  }
  return singleRoot;
}

export function findRootContainerState(
  state: ContainerContentsStoreState,
): ContainerState | null {
  const rootStates = Array.from(state.containersById.values()).filter(
    isRootState,
  );
  const defaultRootState =
    rootStates.find(
      (containerState) =>
        containerState.container.id === state.runtime.state.containerId,
    ) ?? null;
  const organizationId = state.runtime.auth.organizationId;
  if (!organizationId) {
    return defaultRootState ?? rootStates[0] ?? null;
  }

  // Remote root roles have been verified during hydration. An acknowledgement
  // selects the personal merge destination; other organizations may be first
  // encountered on this device after joining or creating them elsewhere.
  const organizationRootState = selectOrganizationRootState(
    state,
    rootStates,
    organizationId,
  );
  if (organizationRootState) {
    return organizationRootState;
  }

  if (defaultRootState && isPreAuthRootState(defaultRootState)) {
    return defaultRootState;
  }
  return rootStates.find(isPreAuthRootState) ?? null;
}

function matchesSystemContainerForRoot(input: {
  readonly containerState: ContainerState;
  readonly expectedRootId: string | null | undefined;
  readonly organizationId: string | null | undefined;
  readonly rootState: ContainerState | null;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): boolean {
  const {
    containerState,
    expectedRootId,
    organizationId,
    rootState,
    state,
    systemSlot,
  } = input;
  const container = containerState.container;
  if (container.systemSlot !== systemSlot) return false;
  if (expectedRootId && container.parentId !== expectedRootId) return false;
  // A device-first copy made before this root gained its organization keeps
  // no organization until its create intent settles. Its id derives from
  // this root and slot, so it is this slot's container: creating it again
  // would race its own pending create.
  const isLocalCandidate =
    rootState &&
    !container.organizationId &&
    (isPreAuthRootState(rootState) || !containerState.record.documentId);
  if (
    organizationId &&
    !isLocalCandidate &&
    container.organizationId !== organizationId
  ) {
    return false;
  }
  const isSessionRootScope =
    !rootState ||
    (Boolean(state.runtime.auth.rootContainerId) &&
      expectedRootId === state.runtime.auth.rootContainerId) ||
    (!state.runtime.auth.rootContainerId &&
      Boolean(organizationId) &&
      organizationId === state.runtime.auth.defaultOrganizationId);
  if (isSessionRootScope && hasRemoteContainerMetadataState(containerState)) {
    return isVerifiedSessionSystemContainer(
      state.runtime.infra.execSql,
      container,
      {
        expectedRootId,
        expectedSlot: systemSlot,
        userId: state.runtime.auth.userId,
      },
    );
  }
  return true;
}

export function findSystemContainerStateForRoot(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  rootState: ContainerState | null,
): ContainerState | null {
  const { rootContainerId } = state.runtime.auth;
  // When findRootContainerState refused an acknowledged root already present in
  // the store (non-admin, uncached remote, or foreign-created), never bypass
  // that refusal by falling back to the unsigned auth.rootContainerId.
  if (
    !rootState &&
    rootContainerId &&
    state.containersById.has(rootContainerId)
  ) {
    return null;
  }
  const organizationId =
    rootState?.container.organizationId || state.runtime.auth.organizationId;
  const expectedRootId = rootState?.container.id ?? rootContainerId;
  for (const containerState of state.containersById.values()) {
    if (
      matchesSystemContainerForRoot({
        containerState,
        expectedRootId,
        organizationId,
        rootState,
        state,
        systemSlot,
      })
    ) {
      return containerState;
    }
  }
  return null;
}

/** Callers must derive the metadata slot before using this as a destination. */
export function findOrganizationSystemRootState(
  state: ContainerContentsStoreState,
  organizationId: string,
  systemSlot: ContainerSystemSlot,
): ContainerState | null {
  for (const entry of state.containersById.values()) {
    const container = entry.container;
    if (
      container.parentId === null &&
      container.organizationId === organizationId &&
      container.systemSlot === systemSlot
    )
      return entry;
  }
  return null;
}
