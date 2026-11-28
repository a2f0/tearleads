import { KeyingVerificationError } from "@tearleads/crypto";
import { reportKeyingVerificationErrorInCauseChain } from "../../../../data/shared/securityIncidents";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  assertVerifiedSessionRootRole,
  cachedDestinationRole,
  captureSessionRoleResetEpoch,
  clearReportedReconcileIncident,
  hasReportedReconcileIncident,
  isVerifiedSessionRootContainer,
  recordReportedReconcileIncident,
} from "../destination/destinationRoleCache";
import type { ContainerState, RemoteContainerHydrationState } from "../types";

async function reportReconcileMismatch(input: {
  readonly container: ContainerState["container"];
  readonly error: unknown;
  readonly operation: "container.root.reconcile" | "container.system.reconcile";
  readonly runtime: LocalReconciliationState["runtime"];
}): Promise<void> {
  const { container, error, operation, runtime } = input;
  const resetEpoch = captureSessionRoleResetEpoch(
    runtime.infra.execSql,
    container.organizationId,
  );
  const dedupeKey =
    error instanceof KeyingVerificationError
      ? `${operation}:${resetEpoch}:${container.organizationId}:${container.id}:${runtime.auth.userId ?? ""}:${error.code}`
      : null;
  if (
    dedupeKey !== null &&
    hasReportedReconcileIncident(runtime.infra.execSql, dedupeKey)
  ) {
    return;
  }
  // Claim before awaiting so concurrent passes do not report the same mismatch twice;
  // roll back the claim if reporting throws or declines to handle the error.
  if (dedupeKey !== null) {
    recordReportedReconcileIncident(runtime.infra.execSql, dedupeKey);
  }
  let reported = false;
  try {
    reported = await reportKeyingVerificationErrorInCauseChain(
      error,
      runtime.util.reportSecurityIncident,
      {
        objectId: container.id,
        objectKind: "container",
        operation,
        organizationId: container.organizationId,
      },
    );
  } catch (reportError) {
    if (dedupeKey !== null) {
      clearReportedReconcileIncident(runtime.infra.execSql, dedupeKey);
    }
    throw reportError;
  }
  if (!reported) {
    if (dedupeKey !== null) {
      clearReportedReconcileIncident(runtime.infra.execSql, dedupeKey);
    }
    throw error;
  }
}

export type LocalRootReconciliationVerification =
  | "verified"
  | "uncached"
  | "rejected";

interface LocalReconciliationState {
  readonly runtime: {
    readonly auth: Pick<
      RemoteContainerHydrationState["runtime"]["auth"],
      "organizationId" | "rootContainerId" | "userId"
    >;
    readonly infra: Pick<
      RemoteContainerHydrationState["runtime"]["infra"],
      "execSql"
    >;
    readonly util: Pick<
      RemoteContainerHydrationState["runtime"]["util"],
      "reportSecurityIncident"
    >;
  };
}

/** The root the unsigned login answer named, in the expected organization. */
export function isSessionRootState(
  remoteRootState: ContainerState,
  state: {
    readonly runtime: Pick<LocalReconciliationState["runtime"], "auth">;
  },
): boolean {
  const { container } = remoteRootState;
  const { auth } = state.runtime;
  return (
    container.parentId === null &&
    !container.systemSlot &&
    container.id === auth.rootContainerId &&
    container.organizationId === auth.organizationId
  );
}

/** Synchronous live-role check for local root reconciliation (no incident I/O). */
export function checkLocalRootReconciliationTargetSync(input: {
  remoteRootState: ContainerState;
  state: LocalReconciliationState;
}): LocalRootReconciliationVerification {
  const { remoteRootState, state } = input;
  const { container } = remoteRootState;
  const runtime = state.runtime;
  if (!isSessionRootState(remoteRootState, state)) return "rejected";
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (!role) return "uncached";
  try {
    assertVerifiedSessionRootRole(role, runtime.auth.userId);
    return "verified";
  } catch {
    return "rejected";
  }
}

/**
 * Whether the session root may absorb pre-login local roots or stale session
 * documents. The unsigned login answer only names the root; the target must
 * also be the verified root whose epoch-1 `container.create` the session user
 * signed.
 */
export async function verifyLocalRootReconciliationTarget(input: {
  remoteRootState: ContainerState;
  state: LocalReconciliationState;
}): Promise<LocalRootReconciliationVerification> {
  const { remoteRootState, state } = input;
  const { container } = remoteRootState;
  const runtime = state.runtime;
  if (!isSessionRootState(remoteRootState, state)) return "rejected";
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (!role) return "uncached";
  try {
    assertVerifiedSessionRootRole(role, runtime.auth.userId);
    return "verified";
  } catch (error) {
    await reportReconcileMismatch({
      container,
      error,
      operation: "container.root.reconcile",
      runtime,
    });
    return "rejected";
  }
}

export async function isVerifiedLocalRootReconciliationTarget(input: {
  remoteRootState: ContainerState;
  state: LocalReconciliationState;
}): Promise<boolean> {
  return (await verifyLocalRootReconciliationTarget(input)) === "verified";
}

function assertSystemReconciliationRole(input: {
  readonly expectedSlot: string;
  readonly role: NonNullable<ReturnType<typeof cachedDestinationRole>>;
  readonly userId: string | null | undefined;
}): void {
  const { expectedSlot, role, userId } = input;
  if (role.systemSlot !== expectedSlot) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "system container reconciliation target has a mismatched system slot",
    );
  }
  if (
    !userId ||
    role.createSignerUserId !== userId ||
    role.rootCreateSignerUserId !== userId
  ) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "system container reconciliation target was not created by the session user",
    );
  }
}

/** Synchronous live-role check for pre-login system container reconciliation. */
export function checkLocalSystemReconciliationTargetSync(input: {
  remoteSystemState: ContainerState;
  state: LocalReconciliationState;
}): LocalRootReconciliationVerification {
  const { remoteSystemState, state } = input;
  const { container } = remoteSystemState;
  const runtime = state.runtime;
  const expectedSlot = container.systemSlot ?? null;
  if (
    expectedSlot === null ||
    !runtime.auth.organizationId ||
    !runtime.auth.rootContainerId ||
    container.organizationId !== runtime.auth.organizationId
  ) {
    return "rejected";
  }
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (!role) return "uncached";
  if (
    role.rootContainerId !== runtime.auth.rootContainerId ||
    role.parentId !== role.rootContainerId
  ) {
    return "rejected";
  }
  try {
    assertSystemReconciliationRole({
      expectedSlot,
      role,
      userId: runtime.auth.userId,
    });
    return "verified";
  } catch {
    return "rejected";
  }
}

/**
 * Whether a remote system container may absorb pre-login (`organizationId=""`)
 * local system containers. The unsigned login response names the home
 * organization and root, so both the system container and its ancestor root
 * must have been created by the session user under the acknowledged root.
 */
export async function isVerifiedLocalSystemReconciliationTarget(input: {
  remoteSystemState: ContainerState;
  state: LocalReconciliationState;
}): Promise<boolean> {
  const { remoteSystemState, state } = input;
  const { container } = remoteSystemState;
  const runtime = state.runtime;
  const expectedSlot = container.systemSlot ?? null;
  if (
    expectedSlot === null ||
    !runtime.auth.organizationId ||
    !runtime.auth.rootContainerId ||
    container.organizationId !== runtime.auth.organizationId
  ) {
    return false;
  }
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (
    !role ||
    role.rootContainerId !== runtime.auth.rootContainerId ||
    role.parentId !== role.rootContainerId
  ) {
    return false;
  }
  try {
    assertSystemReconciliationRole({
      expectedSlot,
      role,
      userId: runtime.auth.userId,
    });
    return true;
  } catch (error) {
    await reportReconcileMismatch({
      container,
      error,
      operation: "container.system.reconcile",
      runtime,
    });
    return false;
  }
}

interface VerificationCheckEntry {
  readonly container: {
    readonly metadataDocumentId?: string | null | undefined;
    readonly organizationId?: string | null | undefined;
    readonly parentId: string | null;
    readonly systemSlot?: string | null | undefined;
  };
}

interface VerificationCheckState {
  readonly containersById: ReadonlyMap<string, VerificationCheckEntry>;
  readonly runtime: {
    readonly auth: {
      readonly defaultOrganizationId?: string | null | undefined;
      readonly organizationId?: string | null | undefined;
      readonly rootContainerId?: string | null | undefined;
      readonly userId?: string | null | undefined;
    };
    readonly infra: { readonly execSql: ExecSql };
    readonly state: { readonly containerId: string | null };
  };
}

function isRemoteNonSystemRoot(
  entry: VerificationCheckEntry | undefined,
  organizationId: string,
): boolean {
  return (
    entry !== undefined &&
    entry.container.parentId === null &&
    !entry.container.systemSlot &&
    Boolean(entry.container.metadataDocumentId) &&
    entry.container.organizationId === organizationId
  );
}

function findVerificationTargetRootId(
  state: VerificationCheckState,
  organizationId: string,
): string | null {
  const { defaultOrganizationId, rootContainerId } = state.runtime.auth;
  if (rootContainerId) {
    return isRemoteNonSystemRoot(
      state.containersById.get(rootContainerId),
      organizationId,
    )
      ? rootContainerId
      : null;
  }
  if (organizationId !== defaultOrganizationId) return null;
  let singleRootId: string | null = null;
  for (const [id, entry] of state.containersById) {
    if (!isRemoteNonSystemRoot(entry, organizationId)) continue;
    if (singleRootId !== null) return null;
    singleRootId = id;
  }
  return singleRootId;
}

/**
 * Whether an online startup or root-lane hydration must run an unwatermarked
 * full root listing so the acknowledged (or single default-org) remote root is
 * verified: true only when no live role has been verified yet AND either
 * `verified_session_roots` has no verified role or pending stale-root recovery
 * / pre-login folding requires a live in-memory verified role.
 */
export function acknowledgedRootNeedsVerification(
  state: VerificationCheckState,
): boolean {
  const { organizationId, userId } = state.runtime.auth;
  if (!organizationId || !userId) return false;
  const targetRootId = findVerificationTargetRootId(state, organizationId);
  if (!targetRootId) return false;
  const identity = { id: targetRootId, organizationId };
  // Once live verification already ran in this session (accepted or foreign),
  // never loop on unwatermarked re-listings or repeat signer_mismatch reports.
  if (cachedDestinationRole(state.runtime.infra.execSql, identity)) {
    return false;
  }
  if (
    !isVerifiedSessionRootContainer(
      state.runtime.infra.execSql,
      identity,
      userId,
    )
  ) {
    return true;
  }
  const activeContainerId = state.runtime.state.containerId;
  if (
    activeContainerId !== null &&
    !state.containersById.has(activeContainerId)
  ) {
    return true;
  }
  for (const entry of state.containersById.values()) {
    if (
      !entry.container.organizationId &&
      !entry.container.metadataDocumentId
    ) {
      return true;
    }
  }
  return false;
}
