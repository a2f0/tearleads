import { KeyingVerificationError } from "@tearleads/crypto";
import { reportKeyingVerificationErrorInCauseChain } from "../../../../data/shared/securityIncidents";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  assertVerifiedSessionRootRole,
  cachedDestinationRole,
} from "../destination/destinationRoleCache";
import type { ContainerState, RemoteContainerHydrationState } from "../types";

const reportedSystemReconcileIncidents = new WeakMap<ExecSql, Set<string>>();

function hasReportedSystemReconcileIncident(
  execSql: ExecSql,
  key: string,
): boolean {
  return reportedSystemReconcileIncidents.get(execSql)?.has(key) ?? false;
}

function recordReportedSystemReconcileIncident(
  execSql: ExecSql,
  key: string,
): void {
  let reported = reportedSystemReconcileIncidents.get(execSql);
  if (!reported) {
    reported = new Set<string>();
    reportedSystemReconcileIncidents.set(execSql, reported);
  }
  if (reported.size >= 256) reported.clear();
  reported.add(key);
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

async function reportSystemReconcileMismatch(input: {
  readonly container: ContainerState["container"];
  readonly error: unknown;
  readonly runtime: LocalReconciliationState["runtime"];
}): Promise<void> {
  const { container, error, runtime } = input;
  const dedupeKey =
    error instanceof KeyingVerificationError
      ? `${container.organizationId}:${container.id}:${runtime.auth.userId ?? ""}:${error.code}`
      : null;
  if (
    dedupeKey !== null &&
    hasReportedSystemReconcileIncident(runtime.infra.execSql, dedupeKey)
  ) {
    return;
  }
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
  if (dedupeKey !== null) {
    recordReportedSystemReconcileIncident(runtime.infra.execSql, dedupeKey);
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
    await reportSystemReconcileMismatch({ container, error, runtime });
    return false;
  }
}
