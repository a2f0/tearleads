import { KeyingVerificationError } from "@tearleads/crypto";
import { reportKeyingVerificationErrorInCauseChain } from "../../../../data/shared/securityIncidents";
import { cachedDestinationRole } from "../destination/destinationRoleCache";
import type { ContainerState, RemoteContainerHydrationState } from "../types";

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

/**
 * Whether the session root may absorb pre-login local roots or stale session
 * documents. The unsigned login answer only names the root; the target must
 * also be the verified root whose epoch-1 `container.create` the session user
 * signed.
 */
export async function isVerifiedLocalRootReconciliationTarget(input: {
  remoteRootState: ContainerState;
  state: LocalReconciliationState;
}): Promise<boolean> {
  const { remoteRootState, state } = input;
  const { container } = remoteRootState;
  const runtime = state.runtime;
  if (!isSessionRootState(remoteRootState, state)) return false;
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (!role) return false;
  try {
    if (role.parentId !== null) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "session root reconciliation target is not a verified root",
      );
    }
    if (role.systemSlot !== null) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "acknowledged session root cannot be a system container",
      );
    }
    if (role.createSignerUserId !== runtime.auth.userId) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "acknowledged session root was not created by the session user",
      );
    }
    return true;
  } catch (error) {
    const reported = await reportKeyingVerificationErrorInCauseChain(
      error,
      runtime.util.reportSecurityIncident,
      {
        objectId: container.id,
        objectKind: "container",
        operation: "container.root.reconcile",
        organizationId: container.organizationId,
      },
    );
    if (!reported) throw error;
    return false;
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
    container.organizationId !== runtime.auth.organizationId
  ) {
    return false;
  }
  const role = cachedDestinationRole(runtime.infra.execSql, container);
  if (!role) return false;
  try {
    if (role.systemSlot !== expectedSlot) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "system container reconciliation target has a mismatched system slot",
      );
    }
    if (
      role.createSignerUserId !== runtime.auth.userId ||
      role.rootCreateSignerUserId !== runtime.auth.userId
    ) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "system container reconciliation target was not created by the session user",
      );
    }
    if (
      runtime.auth.rootContainerId &&
      (role.rootContainerId !== runtime.auth.rootContainerId ||
        role.parentId !== runtime.auth.rootContainerId)
    ) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "system container reconciliation target does not belong to the session root",
      );
    }
    return true;
  } catch (error) {
    const reported = await reportKeyingVerificationErrorInCauseChain(
      error,
      runtime.util.reportSecurityIncident,
      {
        objectId: container.id,
        objectKind: "container",
        operation: "container.system.reconcile",
        organizationId: container.organizationId,
      },
    );
    if (!reported) throw error;
    return false;
  }
}
