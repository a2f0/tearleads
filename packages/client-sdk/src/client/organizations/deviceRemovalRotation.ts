import type { DomainScope } from "../../data/shared/domainScope";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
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
  | { readonly rotated: true; readonly skipped?: boolean | undefined }
  | { readonly rotated: false; readonly reason: string };

export type PendingPersonalOrgRotationFlushOutcome =
  | { readonly status: "none" }
  | { readonly status: "rotated" }
  | { readonly status: "failed"; readonly reason: string };

interface RotationQueueState {
  readonly inFlight: Map<string, Promise<PersonalOrgRotationOutcome>>;
  readonly tails: Map<string, Promise<unknown>>;
}

function createRotationQueueState(): RotationQueueState {
  return { inFlight: new Map(), tails: new Map() };
}

const rotationQueueByScope = new WeakMap<DomainScope, RotationQueueState>();
const fallbackRotationQueue = createRotationQueueState();

function rotationQueueFor(runtime: InternalRuntime): RotationQueueState {
  const domainScope = runtime.workflowInput().state?.domainScope;
  if (!domainScope) return fallbackRotationQueue;
  let state = rotationQueueByScope.get(domainScope);
  if (!state) {
    state = createRotationQueueState();
    rotationQueueByScope.set(domainScope, state);
  }
  return state;
}

function runSerializedPersonalOrgRotation(
  runtime: InternalRuntime,
  scopeKey: string,
  targetKeyEpoch: number,
  run: () => Promise<PersonalOrgRotationOutcome>,
): Promise<PersonalOrgRotationOutcome> {
  const queue = rotationQueueFor(runtime);
  const epochKey = `${scopeKey}:${targetKeyEpoch}`;
  const existing = queue.inFlight.get(epochKey);
  if (existing) return existing;
  const previous = queue.tails.get(scopeKey) ?? Promise.resolve();
  const promise = previous
    .catch(() => undefined)
    .then(run)
    .finally(() => {
      if (queue.inFlight.get(epochKey) === promise) {
        queue.inFlight.delete(epochKey);
      }
      if (queue.tails.get(scopeKey) === promise) {
        queue.tails.delete(scopeKey);
      }
    });
  queue.inFlight.set(epochKey, promise);
  queue.tails.set(scopeKey, promise);
  return promise;
}

function selfEnvelopeNeedsRotation(
  envelopes: ReadonlyArray<{
    readonly userId: string;
    readonly userKeyEpoch: number;
  }>,
  userId: string,
  minUserKeyEpoch: number,
): boolean {
  const self = envelopes.find((entry) => entry.userId === userId);
  return self !== undefined && self.userKeyEpoch < minUserKeyEpoch;
}

async function selectPersonalOrgGroupsToRotate(input: {
  readonly minUserKeyEpoch: number | undefined;
  readonly mutateOrg: NonNullable<
    ReturnType<typeof createRuntimeCurrentOrganizationMutation>
  >;
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}) {
  return input.mutateOrg(
    {
      organizationId: input.organizationId,
      signerUserId: input.signerUserId,
      stillCurrent: input.stillCurrent,
    },
    async (context) => {
      const adminGroupId = context.descriptor.adminGroupId;
      const memberGroupId = context.descriptor.memberGroupId;
      if (input.minUserKeyEpoch === undefined) {
        return {
          adminGroupId,
          memberGroupId,
          rotateAdmins: true,
          rotateMembers: true,
        };
      }
      const members = await context.readGroup(memberGroupId);
      return {
        adminGroupId,
        memberGroupId,
        rotateAdmins: selfEnvelopeNeedsRotation(
          context.admins.current.currentMemberEnvelopes.envelopes,
          input.signerUserId,
          input.minUserKeyEpoch,
        ),
        rotateMembers: selfEnvelopeNeedsRotation(
          members.current.currentMemberEnvelopes.envelopes,
          input.signerUserId,
          input.minUserKeyEpoch,
        ),
      };
    },
  );
}

export function resolveRotationSigningContext(
  crypto: ReturnType<InternalRuntime["workflowInput"]>["crypto"],
) {
  const deviceSigner = crypto.artifactSigner;
  if (deviceSigner?.publicKey) {
    return {
      signerDeviceId: deviceSigner.deviceName,
      signingFingerprint: deviceSigner.fingerprint,
      signingKeyPair: {
        signingPrivateKey: deviceSigner.privateKey,
        signingPublicKey: deviceSigner.publicKey,
      },
    };
  }
  if (!crypto.signingFingerprint || !crypto.signingKeyPair) return null;
  return {
    signerDeviceId: "root",
    signingFingerprint: crypto.signingFingerprint,
    signingKeyPair: crypto.signingKeyPair,
  };
}

/**
 * Rotates the user's personal organization keys (`Admins` and `Members`
 * reserved groups, their directory, and all granted containers including the
 * personal root) after another device is removed from the user's device chain.
 *
 * When `minUserKeyEpoch` is provided, skips any reserved group whose self
 * member envelope already targets `>= minUserKeyEpoch`.
 *
 * Returns whether rotation completed so `devices.remove()` can surface
 * `personalOrgRotated` to callers if rotation failed or the session ended
 * before completion.
 */
export async function rotatePersonalOrganizationAfterDeviceRemoval(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly minUserKeyEpoch?: number | undefined;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<PersonalOrgRotationOutcome> {
  const baseSnapshot = input.runtime.workflowInput();
  const organizationId = baseSnapshot.auth.defaultOrganizationId;
  const signerUserId = baseSnapshot.auth.userId;
  const signingContext = resolveRotationSigningContext(baseSnapshot.crypto);
  if (
    !organizationId ||
    !signerUserId ||
    !signingContext ||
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
    const { adminGroupId, memberGroupId, rotateAdmins, rotateMembers } =
      await selectPersonalOrgGroupsToRotate({
        minUserKeyEpoch: input.minUserKeyEpoch,
        mutateOrg,
        organizationId,
        signerUserId,
        stillCurrent: input.stillCurrent,
      });
    if (!rotateAdmins && !rotateMembers) {
      return { rotated: true, skipped: true };
    }
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended before rotation" };
    }
    const mutateCurrent = createCurrentPrincipalMutation({
      organizationId,
      runtime,
      signerUserId,
      ...signingContext,
      stillCurrent: input.stillCurrent,
    });
    if (!mutateCurrent) {
      return {
        rotated: false,
        reason: "Principal mutation runtime is unavailable",
      };
    }
    if (rotateAdmins) {
      await mutateCurrent(adminGroupId, { kind: "rotate" });
    }
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended during rotation" };
    }
    if (rotateMembers) {
      await mutateCurrent(memberGroupId, { kind: "rotate" });
    }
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
    isSameReadyDatabase(input.database, execSql) &&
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
    input.runtime,
    scopeKey,
    input.targetKeyEpoch,
    () =>
      rotatePersonalOrganizationAfterDeviceRemoval({
        logError: input.logError,
        minUserKeyEpoch: input.targetKeyEpoch,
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
 * once the install holds enrolled encryption keys covering the pending epoch,
 * and on any surviving enrolled install at `currentKeyEpoch > 1` checks
 * whether personal-org Admins/Members envelopes still target an older epoch
 * (e.g. if another install removed a device and went offline before rotating).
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
  const hasSatisfiedPendingMarker =
    pendingEpoch !== null && input.currentKeyEpoch >= pendingEpoch;
  const shouldInspectStaleEnvelopes =
    pendingEpoch === null && input.currentKeyEpoch > 1;
  if (!hasSatisfiedPendingMarker && !shouldInspectStaleEnvelopes) {
    return { status: "none" };
  }
  const targetKeyEpoch =
    pendingEpoch === null
      ? input.currentKeyEpoch
      : Math.max(pendingEpoch, input.currentKeyEpoch);
  const scopeKey = `${input.database.id ?? ""}:${scope.identityTrustDomain}:${scope.userId}`;
  const outcome = await runSerializedPersonalOrgRotation(
    input.runtime,
    scopeKey,
    targetKeyEpoch,
    () =>
      rotatePersonalOrganizationAfterDeviceRemoval({
        logError: input.logError,
        minUserKeyEpoch: targetKeyEpoch,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      }),
  );
  if (!outcome.rotated) {
    return { status: "failed", reason: outcome.reason };
  }
  if (hasSatisfiedPendingMarker) {
    await clearPendingPersonalOrgRotation(execSql, scope, targetKeyEpoch).catch(
      (error: unknown) => {
        input.logError(
          "Failed to clear pending personal organization rotation",
          error,
        );
      },
    );
  }
  return outcome.skipped && !hasSatisfiedPendingMarker
    ? { status: "none" }
    : { status: "rotated" };
}
