import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type { PrincipalPolicyMutationResponse } from "@tearleads/validators/response";
import {
  getCurrentPrincipalState,
  listContainerGrantsForState,
  type StoredPrincipalState,
} from "../../access/read/principalStateStore";
import { assertOrganizationTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import { reconcileOrganizationBillingSeats } from "../billing/organizationSeats";
import { toMutationError } from "../containers/mutations/errors";
import { OrganizationManagerError } from "../organizations/errors";
import { pruneRegainedAccessTombstones } from "../regainedAccessTombstones";
import { listPrincipalPolicyAccessGainNotificationUserIds } from "./accessGainNotifications";
import {
  candidateContainerIdsForPrincipalState,
  persistPrincipalPolicyAccessLossTombstones,
} from "./accessLossTombstones";
import { assertGroupPolicyNamePreserved } from "./groupPolicyName";
import {
  lockGroupPolicyRematerializationInTransaction,
  lockGroupReferenceExclusiveInTransaction,
} from "./groupReferenceLock";
import { assertPrincipalOrganizationIsSyncEntitled } from "./organizationSync";
import { applyPrincipalContainerRematerializations } from "./principalContainerRematerialization";
import { runPrincipalHistoryTransaction } from "./principalHistoryTransaction";
import { lockPrincipalMutationInTransaction } from "./principalMutationLock";
import { principalOrganizationPolicyOutcome } from "./principalOrganizationPolicyOutcome";
import { toPrincipalPolicyMutationResponse } from "./principalPolicyAcknowledgement";
import { assertPolicyAuthorityConstraints } from "./principalPolicyAuthorityConstraints";
import {
  isOrgAdminAuthorizedPrincipalPolicySigner,
  lockOrganizationReadModelForPolicyMutation,
  type PutPrincipalPolicyInput,
} from "./principalPolicyMutationAuthorization";
import {
  appendPolicyReadModelChanges,
  syncRosterForStoredPrincipalState,
} from "./principalPolicyRosterSync";
import { listUserIdsReachableFromPrincipalState } from "./principalStateReachability";
import {
  assertStandalonePrincipalPolicyWrite,
  PrincipalPolicyError,
  principalPolicyErrorFromContainerMutation,
  toPrincipalPolicyError,
} from "./shared";
import { storeVerifiedPrincipalPolicyInTransaction } from "./storeVerifiedPrincipalPolicy";

export type { PutPrincipalPolicyInput } from "./principalPolicyMutationAuthorization";

export interface PutPrincipalPolicyResult {
  readonly policy: PrincipalPolicyMutationResponse;
  readonly reactivatedTwoFactorRequiredUserIds: readonly string[];
  readonly sharedWithYouUserIds: readonly string[];
}

export function assertPutPrincipalPolicyRouteBinding(
  input: PutPrincipalPolicyInput,
): void {
  if (input.state.signerUserId !== input.requesterUserId) {
    throw new PrincipalPolicyError(
      "Principal policy signer does not match authenticated requester",
      403,
    );
  }
  if (input.state.principalType !== input.expectedPrincipalType) {
    throw new PrincipalPolicyError(
      "Principal state principalType does not match route principal",
      400,
    );
  }
  if (input.state.principalId !== input.expectedPrincipalId) {
    throw new PrincipalPolicyError(
      "Principal state principalId does not match route principal",
      400,
    );
  }
  if (
    input.expectedPrincipalType === "organization" &&
    input.state.externalAuthority !== null
  ) {
    throw new PrincipalPolicyError(
      "Organization policies cannot cite external authority",
      400,
    );
  }
  if (
    input.expectedPrincipalType === "organization" &&
    (input.containerMutations?.length ?? 0) > 0
  ) {
    throw new PrincipalPolicyError(
      "Organization policies cannot carry container mutations",
      400,
    );
  }
}

async function applyPolicyContainerRematerializations(input: {
  readonly organizationId: string;
  readonly nextState: StoredPrincipalState;
  readonly policy: PutPrincipalPolicyInput;
  readonly previousState: StoredPrincipalState | null;
  readonly tx: DatabaseTransaction;
}) {
  if (input.nextState.principalType === "organization") {
    return [];
  }
  return applyPrincipalContainerRematerializations({
    executor: input.tx,
    fingerprint: input.policy.state.signerUserKeyFingerprint,
    isExactReplay: input.previousState?.stateHash === input.nextState.stateHash,
    nextHead: {
      principalType: "group",
      principalId: input.nextState.principalId,
      version: input.nextState.version,
      keyEpoch: input.nextState.keyEpoch,
      stateHash: input.nextState.stateHash,
      keyFingerprint: input.nextState.keyFingerprint,
    },
    nextGrants: input.policy.grants,
    organizationId: input.organizationId,
    previousGrants: input.previousState
      ? await listContainerGrantsForState(
          "group",
          input.previousState.principalId,
          input.previousState.stateHash,
          input.tx,
        )
      : [],
    previousKeyEpoch: input.previousState?.keyEpoch ?? null,
    requests: input.policy.containerMutations,
    userId: input.policy.requesterUserId,
  });
}

export async function putPrincipalPolicyInTransaction(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
  identityTrustDomain: string,
  options?: {
    readonly verifiedDirectAdmin?:
      | { readonly organizationId: string; readonly userId: string }
      | undefined;
  },
): Promise<PutPrincipalPolicyResult> {
  return (
    await preparePrincipalPolicyInTransaction(
      tx,
      input,
      identityTrustDomain,
      options,
    )
  ).apply();
}

/** Check direct admin access and lock the read model before Members advances; apply verifies policy authority. */
export async function preparePrincipalPolicyInTransaction(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
  identityTrustDomain: string,
  options?: {
    readonly verifiedDirectAdmin?:
      | { readonly organizationId: string; readonly userId: string }
      | undefined;
  },
): Promise<{
  readonly apply: () => Promise<PutPrincipalPolicyResult>;
  readonly verifiedDirectAdmin: boolean;
}> {
  await lockPolicyPrincipalMutation(tx, input);
  const locked = await lockOrganizationReadModelForPolicyMutation(
    tx,
    input,
    options,
  );
  if (!locked) {
    throw new PrincipalPolicyError("Principal policy target not found", 404);
  }
  return {
    apply: () =>
      applyPrincipalPolicyInTransaction(
        tx,
        input,
        locked.target.organizationId,
        identityTrustDomain,
      ),
    verifiedDirectAdmin: locked.verifiedDirectAdmin,
  };
}

async function applyPrincipalPolicyInTransaction(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
  organizationId: string,
  identityTrustDomain: string,
): Promise<PutPrincipalPolicyResult> {
  const { reservedAdmins } = await assertPolicyAuthorityConstraints(tx, input);
  const previousState = await getCurrentPrincipalState(
    input.state.principalType,
    input.state.principalId,
    tx,
  );
  const previousReachableUserIds = previousState
    ? await listUserIdsReachableFromPrincipalState({
        executor: tx,
        state: previousState,
      })
    : [];
  const nextState = await storeVerifiedPrincipalPolicyInTransaction(
    {
      state: input.state,
      encryptedPayload: input.encryptedPayload,
      projection: input.projection,
      grants: input.grants,
      memberEnvelopes: input.memberEnvelopes,
    },
    tx,
    {
      identityTrustDomain,
      reservedAdmins,
      authorizeExternalAdminSigner: (authorization) =>
        isOrgAdminAuthorizedPrincipalPolicySigner(
          tx,
          input,
          authorization.signerUserId,
        ),
    },
  );
  await assertGroupPolicyNamePreserved(tx, input, previousState);
  // Gate after authorization so an unauthorized signer still gets the
  // authorization error, not a billing error.
  await assertPrincipalOrganizationIsSyncEntitled(
    tx,
    input.state.principalType,
    input.state.principalId,
  );
  const applyRematerializations = () =>
    applyPolicyContainerRematerializations({
      organizationId,
      nextState,
      policy: input,
      previousState,
      tx,
    });
  if (previousState?.stateHash === nextState.stateHash) {
    const containerMutations = await applyRematerializations();
    return {
      policy: toPrincipalPolicyMutationResponse(nextState, containerMutations),
      reactivatedTwoFactorRequiredUserIds: [],
      sharedWithYouUserIds: [],
    };
  }
  const currentReachableUserIds = await listUserIdsReachableFromPrincipalState({
    executor: tx,
    state: nextState,
  });
  const { reactivatedTwoFactorRequiredUserIds, sharedWithYouUserIds } =
    await applyPrincipalPolicyTransitionEffects({
      currentReachableUserIds,
      nextState,
      policy: input,
      previousReachableUserIds,
      previousState,
      tx,
    });
  const containerMutations = await applyRematerializations();
  return {
    policy: toPrincipalPolicyMutationResponse(nextState, containerMutations),
    reactivatedTwoFactorRequiredUserIds,
    sharedWithYouUserIds,
  };
}

async function lockPolicyPrincipalMutation(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
): Promise<void> {
  await lockPrincipalMutationInTransaction(
    tx,
    input.expectedPrincipalType,
    input.expectedPrincipalId,
  );
  if (input.expectedPrincipalType === "group") {
    // Two group successors may each rematerialize a container that references
    // the other group. Serialize these compound transitions before either one
    // takes its own exclusive reference lock, avoiding a shared-lock cycle.
    await lockGroupPolicyRematerializationInTransaction(tx);
    // Container grants take the corresponding shared lock. Holding it
    // exclusively makes the dependent-grant set stable until the policy and
    // every required rematerialization commit together.
    await lockGroupReferenceExclusiveInTransaction(
      tx,
      input.expectedPrincipalId,
    );
  }
}

async function applyPrincipalPolicyTransitionEffects(input: {
  readonly currentReachableUserIds: readonly string[];
  readonly nextState: StoredPrincipalState;
  readonly policy: PutPrincipalPolicyInput;
  readonly previousReachableUserIds: readonly string[];
  readonly previousState: StoredPrincipalState | null;
  readonly tx: DatabaseTransaction;
}): Promise<{
  readonly reactivatedTwoFactorRequiredUserIds: readonly string[];
  readonly sharedWithYouUserIds: string[];
}> {
  await persistPrincipalPolicyAccessLossTombstones({
    currentReachableUserIds: input.currentReachableUserIds,
    currentState: input.nextState,
    executor: input.tx,
    previousReachableUserIds: input.previousReachableUserIds,
    previousState: input.previousState,
    updatedAt: new Date(),
  });
  // Prune stale access_revoked tombstones for newly reachable users. Scope the
  // repair to granted subtrees; an ungranted group prunes nothing.
  const previousReachable = new Set(input.previousReachableUserIds);
  const addedUserIds = input.currentReachableUserIds.filter(
    (userId) => !previousReachable.has(userId),
  );
  if (addedUserIds.length > 0) {
    // Grants inherit through container paths; the prune selects the gained
    // users' tombstones first and intersects them with these grant roots'
    // subtrees, so a root-level grant never materializes its whole subtree.
    await pruneRegainedAccessTombstones({
      executor: input.tx,
      userIds: addedUserIds,
      withinSubtreesOf: await candidateContainerIdsForPrincipalState({
        currentState: input.nextState,
        executor: input.tx,
      }),
    });
  }
  const rosterSyncTarget = await syncRosterForStoredPrincipalState({
    request: input.policy,
    tx: input.tx,
  });
  if (rosterSyncTarget) {
    await reconcileOrganizationBillingSeats({
      executor: input.tx,
      memberReachableUserIds: rosterSyncTarget.memberReachableUserIds,
      organizationId: rosterSyncTarget.organizationId,
      source: {
        sourceId: input.nextState.stateHash,
        sourcePrincipalId: input.policy.expectedPrincipalId,
        sourcePrincipalType: input.policy.expectedPrincipalType,
        sourceType: "principal_state",
      },
    });
    await appendPolicyReadModelChanges({
      policy: input.policy,
      rosterSync: rosterSyncTarget,
      tx: input.tx,
    });
  }

  return {
    reactivatedTwoFactorRequiredUserIds:
      rosterSyncTarget?.reactivatedTwoFactorRequiredUserIds ?? [],
    sharedWithYouUserIds:
      await listPrincipalPolicyAccessGainNotificationUserIds({
        currentReachableUserIds: input.currentReachableUserIds,
        executor: input.tx,
        previousReachableUserIds: input.previousReachableUserIds,
        principalId: input.policy.expectedPrincipalId,
        principalType: input.policy.expectedPrincipalType,
      }),
  };
}

export async function runPutPrincipalPolicyWorkflow(
  db: ApiDatabase,
  input: PutPrincipalPolicyInput,
  identityTrustDomain: string,
): Promise<PutPrincipalPolicyResult> {
  assertPutPrincipalPolicyRouteBinding(input);
  assertStandalonePrincipalPolicyWrite(input.expectedPrincipalType);

  try {
    if (input.expectedPrincipalType === "organization") {
      assertOrganizationTwoFactorStanding(input.expectedPrincipalId);
    }
    return await runPrincipalHistoryTransaction(db, async (tx) => {
      const outcome = await principalOrganizationPolicyOutcome(tx, input);
      if (outcome.response)
        return {
          policy: outcome.response,
          reactivatedTwoFactorRequiredUserIds: [],
          sharedWithYouUserIds: [],
        };
      const result = await putPrincipalPolicyInTransaction(
        tx,
        input,
        identityTrustDomain,
      );
      await outcome.save(result.policy);
      return result;
    });
  } catch (error) {
    const containerMutationError = toMutationError(error);
    if (containerMutationError) {
      throw principalPolicyErrorFromContainerMutation(containerMutationError);
    }
    if (error instanceof OrganizationManagerError) {
      throw new PrincipalPolicyError(error.message, error.status, error.code);
    }
    const principalPolicyError = toPrincipalPolicyError(error);
    if (principalPolicyError) {
      throw principalPolicyError;
    }

    throw error;
  }
}
