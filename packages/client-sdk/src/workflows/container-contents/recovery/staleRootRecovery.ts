import type { ContainerContentsPersistence } from "../containerPersistence";
import type { ContainerState } from "../remoteHydration";
import { hasRemoteContainerMetadataState } from "../remoteHydration/reconciliation";
import { verifyLocalRootReconciliationTarget } from "../remoteHydration/rootFold/reconciliationTargets";
import type {
  ContainerContentsRootAdopter,
  ContainerContentsWorkflowRuntime,
} from "../runtime";

export type StaleRootRecoveryStatus =
  | "already-adopted"
  | "ambiguous"
  | "context-changed"
  | "not-needed"
  | "reassigned"
  | "unsupported"
  | "unverified-target"
  | "verification-pending";

interface StaleRootRecoveryResult {
  readonly candidateCount: number;
  readonly reassigned: boolean;
  readonly status: StaleRootRecoveryStatus;
}

interface StaleRootRecoveryState {
  readonly containersById: ReadonlyMap<string, ContainerState>;
  readonly persistence: Pick<
    ContainerContentsPersistence,
    "containerExists" | "reassignContainerDocuments"
  >;
  readonly rootLaneHydrated: boolean;
  readonly runtime: {
    readonly adoptRootContainer?: ContainerContentsRootAdopter | undefined;
    readonly auth: Pick<
      ContainerContentsWorkflowRuntime["auth"],
      | "defaultOrganizationId"
      | "isAuthenticated"
      | "organizationId"
      | "userId"
      | "rootContainerId"
    >;
    readonly infra: Pick<ContainerContentsWorkflowRuntime["infra"], "execSql">;
    readonly state: Pick<
      ContainerContentsWorkflowRuntime["state"],
      "containerId" | "domainScope"
    >;
    readonly util: Pick<
      ContainerContentsWorkflowRuntime["util"],
      "reportSecurityIncident"
    >;
  };
}

interface StaleRootRecoveryContext {
  readonly domainScope: ContainerContentsWorkflowRuntime["state"]["domainScope"];
  readonly defaultOrganizationId: string;
  readonly organizationId: string;
  readonly staleContainerId: string;
  readonly rootContainerId: string | null | undefined;
  readonly userId: string;
}

function hasSameRecoveryContext(
  state: StaleRootRecoveryState,
  input: StaleRootRecoveryContext,
): boolean {
  return (
    state.runtime.auth.isAuthenticated &&
    state.runtime.auth.defaultOrganizationId === input.defaultOrganizationId &&
    state.runtime.auth.organizationId === input.organizationId &&
    state.runtime.auth.userId === input.userId &&
    state.runtime.auth.rootContainerId === input.rootContainerId &&
    state.runtime.state.containerId === input.staleContainerId &&
    state.runtime.state.domainScope === input.domainScope
  );
}

function listAuthoritativeRootCandidates(
  state: StaleRootRecoveryState,
  organizationId: string,
): ContainerState[] {
  return Array.from(state.containersById.values()).filter(
    (containerState) =>
      containerState.container.id === state.runtime.auth.rootContainerId &&
      containerState.container.parentId === null &&
      containerState.container.organizationId === organizationId &&
      (containerState.container.systemSlot ?? null) === null &&
      containerState.container.effectiveAccessLevel === "admin" &&
      hasRemoteContainerMetadataState(containerState),
  );
}

export function hasEligibleStaleRootRecoveryContext(
  state: Pick<StaleRootRecoveryState, "containersById" | "rootLaneHydrated"> & {
    readonly runtime: Pick<StaleRootRecoveryState["runtime"], "auth" | "state">;
  },
  isCurrent: () => boolean,
): boolean {
  const { auth, state: runtimeState } = state.runtime;
  const staleContainerId = runtimeState.containerId;
  const defaultOrganizationId = auth.defaultOrganizationId;
  const organizationId = auth.organizationId;
  const userId = auth.userId;
  return Boolean(
    isCurrent() &&
      auth.isAuthenticated &&
      staleContainerId &&
      defaultOrganizationId &&
      organizationId &&
      userId &&
      organizationId === defaultOrganizationId &&
      state.rootLaneHydrated &&
      !state.containersById.has(staleContainerId),
  );
}

function readEligibleRecoveryContext(
  state: StaleRootRecoveryState,
  isCurrent: () => boolean,
): StaleRootRecoveryContext | null {
  if (!hasEligibleStaleRootRecoveryContext(state, isCurrent)) {
    return null;
  }
  const { auth, state: runtimeState } = state.runtime;
  return {
    domainScope: runtimeState.domainScope,
    defaultOrganizationId: auth.defaultOrganizationId ?? "",
    organizationId: auth.organizationId ?? "",
    staleContainerId: runtimeState.containerId ?? "",
    userId: auth.userId ?? "",
    rootContainerId: auth.rootContainerId,
  };
}

function isRecoveryContextActive(
  state: StaleRootRecoveryState,
  isCurrent: () => boolean,
  input: StaleRootRecoveryContext,
): boolean {
  return isCurrent() && hasSameRecoveryContext(state, input);
}

function adoptionStatus(
  adoptionResult: ReturnType<ContainerContentsRootAdopter>,
): StaleRootRecoveryStatus {
  if (adoptionResult === "already-adopted") return "already-adopted";
  return adoptionResult ? "reassigned" : "context-changed";
}

/**
 * Repairs the root identity left by a cold-cache login.
 *
 * Root reconciliation can delete the device-first local root without updating
 * the session's default container. Documents created afterward are projected
 * beneath that deleted id, so startup priming detects their writes but cannot
 * route them. Recovery is intentionally narrow: the stale id must be absent
 * from both the loaded topology and durable storage, and the active
 * organization must contain the session-acknowledged root after the root lane
 * has hydrated and verified its signed destination role. This recovery path only repairs document
 * references; structural container descendants remain owned by normal root
 * reconciliation. Durable reassignment deliberately precedes live session
 * adoption so consumers never observe the new root before its documents move.
 * If the live-session guard rejects that adoption, the idempotent reassignment
 * remains applied and the sync lane is re-armed to retry under the next runtime
 * snapshot.
 */
export async function recoverStaleSessionRoot(
  state: StaleRootRecoveryState,
  isCurrent: () => boolean = () => true,
): Promise<StaleRootRecoveryResult> {
  const recoveryContext = readEligibleRecoveryContext(state, isCurrent);
  if (!recoveryContext) {
    return { candidateCount: 0, reassigned: false, status: "not-needed" };
  }
  const {
    domainScope,
    defaultOrganizationId,
    organizationId,
    staleContainerId,
    userId,
  } = recoveryContext;

  const storedContainerExists = await state.persistence.containerExists(
    state.runtime.infra.execSql,
    staleContainerId,
  );
  if (storedContainerExists) {
    return { candidateCount: 0, reassigned: false, status: "not-needed" };
  }
  if (!isRecoveryContextActive(state, isCurrent, recoveryContext)) {
    return { candidateCount: 0, reassigned: false, status: "context-changed" };
  }
  if (state.containersById.has(staleContainerId)) {
    return { candidateCount: 0, reassigned: false, status: "not-needed" };
  }

  const candidates = listAuthoritativeRootCandidates(
    state,
    defaultOrganizationId,
  );
  const [remoteRootState] = candidates;
  if (!remoteRootState || candidates.length > 1) {
    return {
      candidateCount: candidates.length,
      reassigned: false,
      status: "ambiguous",
    };
  }
  if (!state.runtime.adoptRootContainer) {
    return { candidateCount: 1, reassigned: false, status: "unsupported" };
  }
  if (!isRecoveryContextActive(state, isCurrent, recoveryContext)) {
    return { candidateCount: 0, reassigned: false, status: "context-changed" };
  }
  const verification = await verifyLocalRootReconciliationTarget({
    remoteRootState,
    state,
  });
  if (verification !== "verified") {
    return {
      candidateCount: 1,
      reassigned: false,
      status:
        verification === "rejected"
          ? "unverified-target"
          : "verification-pending",
    };
  }
  if (!isRecoveryContextActive(state, isCurrent, recoveryContext)) {
    return { candidateCount: 0, reassigned: false, status: "context-changed" };
  }

  await state.persistence.reassignContainerDocuments(
    state.runtime.infra.execSql,
    {
      fromContainerId: staleContainerId,
      stillCurrent: isCurrent,
      toContainerId: remoteRootState.container.id,
    },
  );
  if (!isRecoveryContextActive(state, isCurrent, recoveryContext)) {
    return { candidateCount: 1, reassigned: false, status: "context-changed" };
  }
  const adoptionResult = state.runtime.adoptRootContainer({
    domainScope,
    expectedContainerId: staleContainerId,
    nextContainerId: remoteRootState.container.id,
    organizationId,
    userId,
  });

  return {
    candidateCount: 1,
    reassigned: true,
    status: adoptionStatus(adoptionResult),
  };
}
