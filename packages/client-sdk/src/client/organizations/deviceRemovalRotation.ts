import {
  clearPendingPersonalOrgRotation,
  loadPendingPersonalOrgRotation,
  markPendingPersonalOrgRotation,
} from "../../data/trustedUserIdentity";
import { createRuntimeCurrentOrganizationMutation } from "../../workflows/organizations/principalMutations/runtimeCurrentOrganizationMutation";
import type { Database } from "../runtime/database";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";

export type PersonalOrgRotationOutcome =
  | { readonly rotated: true }
  | { readonly rotated: false; readonly reason: string };

export type PendingPersonalOrgRotationFlushOutcome =
  | { readonly status: "none" }
  | { readonly status: "rotated" }
  | { readonly status: "failed"; readonly reason: string };

const inFlightPersonalOrgRotations = new Map<
  string,
  Promise<PersonalOrgRotationOutcome>
>();
const scopeRotationTails = new Map<string, Promise<unknown>>();

function runSerializedPersonalOrgRotation(
  scopeKey: string,
  targetKeyEpoch: number,
  run: () => Promise<PersonalOrgRotationOutcome>,
): Promise<PersonalOrgRotationOutcome> {
  const epochKey = `${scopeKey}:${targetKeyEpoch}`;
  const existing = inFlightPersonalOrgRotations.get(epochKey);
  if (existing) return existing;
  const previous = scopeRotationTails.get(scopeKey) ?? Promise.resolve();
  const promise = previous
    .catch(() => undefined)
    .then(run)
    .finally(() => {
      if (inFlightPersonalOrgRotations.get(epochKey) === promise) {
        inFlightPersonalOrgRotations.delete(epochKey);
      }
      if (scopeRotationTails.get(scopeKey) === promise) {
        scopeRotationTails.delete(scopeKey);
      }
    });
  inFlightPersonalOrgRotations.set(epochKey, promise);
  scopeRotationTails.set(scopeKey, promise);
  return promise;
}

/**
 * Rotates the user's personal organization keys (`Admins` and `Members`
 * reserved groups, their directory, and all granted containers including the
 * personal root) after another device is removed from the user's device chain.
 *
 * Returns whether rotation completed so `devices.remove()` can surface
 * `personalOrgRotated` to callers if rotation failed or the session ended
 * before completion.
 */
export async function rotatePersonalOrganizationAfterDeviceRemoval(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<PersonalOrgRotationOutcome> {
  const baseSnapshot = input.runtime.workflowInput();
  const organizationId = baseSnapshot.auth.defaultOrganizationId;
  const signerUserId = baseSnapshot.auth.userId;
  const signingFingerprint = baseSnapshot.crypto.signingFingerprint;
  const signingKeyPair = baseSnapshot.crypto.signingKeyPair;
  if (
    !organizationId ||
    !signerUserId ||
    !signingFingerprint ||
    !signingKeyPair ||
    !input.runtime.identityTrustDomain ||
    baseSnapshot.infra.dbStatus !== "ready" ||
    !input.stillCurrent()
  ) {
    return {
      rotated: false,
      reason: "Personal organization rotation prerequisites are unavailable",
    };
  }

  const runtime =
    baseSnapshot.auth.organizationId === organizationId
      ? baseSnapshot
      : {
          ...baseSnapshot,
          auth: { ...baseSnapshot.auth, organizationId },
        };

  try {
    const mutateOrg = createRuntimeCurrentOrganizationMutation(runtime);
    if (!mutateOrg) {
      return {
        rotated: false,
        reason: "Organization mutation runtime is unavailable",
      };
    }
    const { adminGroupId, memberGroupId } = await mutateOrg(
      {
        organizationId,
        signerUserId,
        stillCurrent: input.stillCurrent,
      },
      async (context) => ({
        adminGroupId: context.descriptor.adminGroupId,
        memberGroupId: context.descriptor.memberGroupId,
      }),
    );
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended before rotation" };
    }
    const mutateCurrent = createCurrentPrincipalMutation({
      organizationId,
      runtime,
      signerUserId,
      signingFingerprint,
      signingKeyPair,
      stillCurrent: input.stillCurrent,
    });
    if (!mutateCurrent) {
      return {
        rotated: false,
        reason: "Principal mutation runtime is unavailable",
      };
    }
    await mutateCurrent(adminGroupId, { kind: "rotate" });
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended during rotation" };
    }
    await mutateCurrent(memberGroupId, { kind: "rotate" });
    return { rotated: true };
  } catch (error) {
    input.logError(
      "Personal organization rotation after device removal failed",
      error,
    );
    return {
      rotated: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Durably marks the personal organization as needing rotation to at least
 * `targetKeyEpoch`, attempts rotation immediately, and clears the marker only
 * once rotation succeeds. Any offline/transient failure leaves the marker in
 * SQLite so the next sign-in or hydration retries automatically.
 */
export async function recordAndRotatePersonalOrganizationAfterDeviceRemoval(input: {
  readonly database: Pick<Database, "execSql" | "status"> & {
    readonly id?: string | null | undefined;
  };
  readonly execSql?: Database["execSql"] | undefined;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
  readonly targetKeyEpoch: number;
  readonly userId: string | null;
}): Promise<PersonalOrgRotationOutcome> {
  if (!input.stillCurrent()) {
    return {
      rotated: false,
      reason: "Sign-in ended before personal organization rotation",
    };
  }
  const execSql = input.execSql ?? input.database.execSql;
  const scope =
    execSql &&
    input.database.status === "ready" &&
    input.database.execSql === execSql &&
    input.identityTrustDomain &&
    input.userId
      ? {
          identityTrustDomain: input.identityTrustDomain,
          userId: input.userId,
        }
      : null;
  if (scope && execSql) {
    await markPendingPersonalOrgRotation(
      execSql,
      scope,
      input.targetKeyEpoch,
    ).catch((error: unknown) => {
      input.logError(
        "Failed to persist pending personal organization rotation",
        error,
      );
    });
  }
  const dbId = input.database.id ?? "";
  const scopeKey = scope
    ? `${dbId}:${scope.identityTrustDomain}:${scope.userId}`
    : `${dbId}:anon:${input.userId ?? ""}`;
  const outcome = await runSerializedPersonalOrgRotation(
    scopeKey,
    input.targetKeyEpoch,
    () =>
      rotatePersonalOrganizationAfterDeviceRemoval({
        logError: input.logError,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      }),
  );
  if (outcome.rotated && scope && execSql) {
    await clearPendingPersonalOrgRotation(
      execSql,
      scope,
      input.targetKeyEpoch,
    ).catch((error: unknown) => {
      input.logError(
        "Failed to clear pending personal organization rotation",
        error,
      );
    });
  }
  return outcome;
}

/**
 * Retries any pending personal organization rotation recorded for this user
 * once the install holds enrolled encryption keys covering the pending epoch.
 */
export async function flushPendingPersonalOrgRotation(input: {
  readonly currentKeyEpoch: number;
  readonly database: Pick<Database, "execSql" | "status"> & {
    readonly id?: string | null | undefined;
  };
  readonly identityTrustDomain: string;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
  readonly userId: string;
}): Promise<PendingPersonalOrgRotationFlushOutcome> {
  const execSql = input.database.execSql;
  if (
    !execSql ||
    input.database.status !== "ready" ||
    input.currentKeyEpoch < 1 ||
    !input.stillCurrent()
  ) {
    return { status: "none" };
  }
  const scope = {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
  const pendingEpoch = await loadPendingPersonalOrgRotation(execSql, scope);
  if (pendingEpoch === null || input.currentKeyEpoch < pendingEpoch) {
    return { status: "none" };
  }
  const scopeKey = `${input.database.id ?? ""}:${scope.identityTrustDomain}:${scope.userId}`;
  const outcome = await runSerializedPersonalOrgRotation(
    scopeKey,
    input.currentKeyEpoch,
    () =>
      rotatePersonalOrganizationAfterDeviceRemoval({
        logError: input.logError,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      }),
  );
  if (!outcome.rotated) {
    return { status: "failed", reason: outcome.reason };
  }
  await clearPendingPersonalOrgRotation(
    execSql,
    scope,
    input.currentKeyEpoch,
  ).catch((error: unknown) => {
    input.logError(
      "Failed to clear pending personal organization rotation",
      error,
    );
  });
  return { status: "rotated" };
}
