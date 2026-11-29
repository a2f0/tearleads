import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  checkSessionSystemContainerVerification,
  hasRemoteContainerMetadataState,
  isVerifiedSessionRootContainer,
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

function matchesStructuralSystemContainerForRoot(input: {
  readonly containerState: ContainerState;
  readonly expectedRootId: string | null | undefined;
  readonly organizationId: string | null | undefined;
  readonly rootState: ContainerState | null;
  readonly systemSlot: ContainerSystemSlot;
}): boolean {
  const {
    containerState,
    expectedRootId,
    organizationId,
    rootState,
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
  return true;
}

function isSessionRootSystemScope(input: {
  readonly expectedRootId: string | null | undefined;
  readonly organizationId: string | null | undefined;
  readonly rootState: ContainerState | null;
  readonly state: ContainerContentsStoreState;
}): boolean {
  const { expectedRootId, organizationId, rootState, state } = input;
  return (
    !rootState ||
    (Boolean(state.runtime.auth.rootContainerId) &&
      expectedRootId === state.runtime.auth.rootContainerId) ||
    (!state.runtime.auth.rootContainerId &&
      Boolean(organizationId) &&
      organizationId === state.runtime.auth.defaultOrganizationId)
  );
}

/**
 * Ungated structural slot lookup for internal write-invalidation bookkeeping so
 * local edits under an uncached remote system child are still tracked.
 */
export function findStructuralSystemContainerStateForRoot(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  rootState: ContainerState | null,
): ContainerState | null {
  const organizationId =
    rootState?.container.organizationId || state.runtime.auth.organizationId;
  const expectedRootId =
    rootState?.container.id ?? state.runtime.auth.rootContainerId;
  for (const containerState of state.containersById.values()) {
    if (
      matchesStructuralSystemContainerForRoot({
        containerState,
        expectedRootId,
        organizationId,
        rootState,
        systemSlot,
      })
    ) {
      return containerState;
    }
  }
  return null;
}

export type SystemContainerLookupResult =
  | { readonly containerState: ContainerState; readonly status: "found" }
  | { readonly containerState: ContainerState; readonly status: "pending" }
  | { readonly status: "absent" };

function classifySystemContainerCandidate(input: {
  readonly containerState: ContainerState;
  readonly expectedRootId: string | null | undefined;
  readonly sessionScope: boolean;
  readonly state: ContainerContentsStoreState;
  readonly systemSlot: ContainerSystemSlot;
}): "found" | "pending" | "rejected" {
  if (
    !input.sessionScope ||
    !hasRemoteContainerMetadataState(input.containerState)
  ) {
    return "found";
  }
  const verdict = checkSessionSystemContainerVerification(
    input.state.runtime.infra.execSql,
    input.containerState.container,
    {
      expectedRootId: input.expectedRootId,
      expectedSlot: input.systemSlot,
      userId: input.state.runtime.auth.userId,
    },
  );
  if (verdict === "verified") return "found";
  return verdict === "uncached" ? "pending" : "rejected";
}

/**
 * Looks up a root's system slot while distinguishing a missing slot (`absent`)
 * from an already-hydrated remote child under the session root whose creator
 * role has not been verified yet (`pending`), so callers defer creation instead
 * of overwriting the remote row at the deterministic slot id.
 */
export function lookupSystemContainerStateForRoot(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  rootState: ContainerState | null,
): SystemContainerLookupResult {
  const { rootContainerId } = state.runtime.auth;
  // When findRootContainerState refused an acknowledged root already present in
  // the store (non-admin, uncached remote, or foreign-created), never bypass
  // that refusal by falling back to the unsigned auth.rootContainerId.
  if (
    !rootState &&
    rootContainerId &&
    state.containersById.has(rootContainerId)
  ) {
    return { status: "absent" };
  }
  const organizationId =
    rootState?.container.organizationId || state.runtime.auth.organizationId;
  const expectedRootId = rootState?.container.id ?? rootContainerId;
  const sessionScope = isSessionRootSystemScope({
    expectedRootId,
    organizationId,
    rootState,
    state,
  });
  let pendingCandidate: ContainerState | null = null;
  for (const containerState of state.containersById.values()) {
    if (
      !matchesStructuralSystemContainerForRoot({
        containerState,
        expectedRootId,
        organizationId,
        rootState,
        systemSlot,
      })
    ) {
      continue;
    }
    const classification = classifySystemContainerCandidate({
      containerState,
      expectedRootId,
      sessionScope,
      state,
      systemSlot,
    });
    if (classification === "found") {
      return { containerState, status: "found" };
    }
    if (classification === "pending" && pendingCandidate === null) {
      pendingCandidate = containerState;
    }
  }
  return pendingCandidate
    ? { containerState: pendingCandidate, status: "pending" }
    : { status: "absent" };
}

export function findSystemContainerStateForRoot(
  state: ContainerContentsStoreState,
  systemSlot: ContainerSystemSlot,
  rootState: ContainerState | null,
): ContainerState | null {
  const result = lookupSystemContainerStateForRoot(
    state,
    systemSlot,
    rootState,
  );
  return result.status === "found" ? result.containerState : null;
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
