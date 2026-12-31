import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { groups as groupsTable } from "@tearleads/api-shared/schema";
import type { CreateOrganizationGroupWithPolicyRequest } from "@tearleads/validators/request";
import type { CreateOrganizationGroupResponse } from "@tearleads/validators/response";
import { getCurrentPrincipalState } from "../../../access/read/principalStateStore";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import { PrincipalHistoryPreparationUnavailable } from "../../principals/history/principalHistoryPreparationUnavailable";
import { runPrincipalHistoryTransaction } from "../../principals/history/principalHistoryTransaction";
import { assertManagedPrincipalRosterMembership } from "../../principals/managedPrincipalRosterMembership";
import { lockOrganizationGroupMutationInTransaction } from "../../principals/principalMutationLock";
import {
  assertPutPrincipalPolicyRouteBinding,
  putPrincipalPolicyInTransaction,
} from "../../principals/putPrincipalPolicy";
import {
  PrincipalPolicyError,
  toPrincipalPolicyError,
} from "../../principals/shared";
import { storeVerifiedPrincipalPolicyInTransaction } from "../../principals/storeVerifiedPrincipalPolicy";
import { requireDirectOrganizationAccess } from "../access";
import {
  OrganizationManagerError,
  organizationManagerErrorFromPolicy,
} from "../errors";
import { requireSerializedOrganizationMutationAccess } from "../mutationAccess";
import { isCurrentOrganizationAdminAuthority } from "../principalPolicyExternalAuthority";
import { appendOrganizationReadModelChangeInTransaction } from "../readmodel/readModelChanges";
import { loadCommittedReadModelDeltaInTransaction } from "../readmodel/readModelMutationDelta";
import {
  assertCreatedGroupPolicyName,
  assertCreatedGroupPolicyNameKey,
} from "./groupPolicyName";
import { toGroupSummary } from "./groupSummary";
import { wasOrganizationGroupDeleted } from "./groupTombstone";
import { organizationGroupCreationOutcome } from "./organizationGroupOperationOutcome";

function toPrincipalWriteError(
  error: unknown,
): OrganizationManagerError | null {
  if (error instanceof PrincipalHistoryPreparationUnavailable) return null;
  // `toPrincipalPolicyError` only recognises state and envelope failures, so a
  // PrincipalPolicyError raised directly — the roster rules below — would fall
  // through to a 500 without this.
  const policyError =
    error instanceof PrincipalPolicyError
      ? error
      : toPrincipalPolicyError(error);
  return policyError ? organizationManagerErrorFromPolicy(policyError) : null;
}

function assertOrganizationPolicyRouteBinding(input: {
  readonly organizationId: string;
  readonly policy: CreateOrganizationGroupWithPolicyRequest["organizationPolicy"];
  readonly sessionUserId: string;
}): void {
  try {
    assertPutPrincipalPolicyRouteBinding({
      ...input.policy,
      expectedPrincipalId: input.organizationId,
      expectedPrincipalType: "organization",
      requesterUserId: input.sessionUserId,
    });
  } catch (error) {
    const organizationManagerError = toPrincipalWriteError(error);
    if (organizationManagerError) throw organizationManagerError;
    throw error;
  }
}

async function prepareOrganizationGroupCreation(input: {
  readonly organizationId: string;
  readonly request: CreateOrganizationGroupWithPolicyRequest;
  readonly sessionUserId: string;
  readonly tx: DatabaseTransaction;
}) {
  await requireDirectOrganizationAccess({
    executor: input.tx,
    organizationId: input.organizationId,
    requireAdmin: true,
    userId: input.sessionUserId,
  });
  await lockOrganizationGroupMutationInTransaction(
    input.tx,
    input.organizationId,
    input.request.groupId,
  );
  await requireSerializedOrganizationMutationAccess({
    organizationId: input.organizationId,
    requireAdmin: true,
    tx: input.tx,
    userId: input.sessionUserId,
  });
  const outcome = await organizationGroupCreationOutcome(input.tx, {
    ...input,
    groupId: input.request.groupId,
  });
  if (outcome.response) return outcome;
  await assertOrganizationCanSync(
    input.tx,
    input.organizationId,
    input.sessionUserId,
  );
  if (
    await wasOrganizationGroupDeleted({
      executor: input.tx,
      groupId: input.request.groupId,
    })
  ) {
    throw new OrganizationManagerError(
      "Deleted organization group IDs cannot be reused",
      409,
    );
  }
  if (
    await getCurrentPrincipalState("group", input.request.groupId, input.tx)
  ) {
    throw new OrganizationManagerError("Group principal already exists", 409);
  }
  return outcome;
}

async function appendCreatedGroupReadModelChanges(input: {
  readonly groupId: string;
  readonly organizationId: string;
  readonly tx: DatabaseTransaction;
}): Promise<void> {
  await appendOrganizationReadModelChangeInTransaction(input.tx, {
    lanes: ["groups"],
    membershipGroupIds: [input.groupId],
    organizationId: input.organizationId,
  });
}

function validateOrganizationGroupCreation(
  input: CreateOrganizationGroupWithPolicyRequest,
): void {
  assertCreatedGroupPolicyName({
    ciphertext: input.initialGroupPolicy.encryptedPayload.ciphertext,
    groupId: input.groupId,
    organizationId: input.organizationPolicy.state.principalId,
  });
  if (input.initialGroupPolicy.state.principalType !== "group") {
    throw new OrganizationManagerError(
      "Initial group policy must target a group principal",
      400,
    );
  }
  if (input.initialGroupPolicy.state.principalId !== input.groupId) {
    throw new OrganizationManagerError(
      "Initial group policy principalId must match groupId",
      400,
    );
  }
  if (input.initialGroupPolicy.state.version !== 1) {
    throw new OrganizationManagerError(
      "Initial group policy version must be 1",
      400,
    );
  }
  if (input.initialGroupPolicy.grants.length !== 0) {
    throw new OrganizationManagerError(
      "New organization groups must begin with an empty grant index",
      400,
    );
  }
  if (
    input.organizationPolicy.state.principalType !== "organization" ||
    input.organizationPolicy.state.signerUserId !==
      input.initialGroupPolicy.state.signerUserId
  ) {
    throw new OrganizationManagerError(
      "Group and organization policies must have the same signer and organization scope",
      400,
    );
  }
}

/** Insert the group row and store its verified initial policy. */
async function insertCreatedGroup({
  identityTrustDomain,
  input,
  organizationId,
  sessionUserId,
  tx,
}: {
  readonly identityTrustDomain: string;
  readonly input: CreateOrganizationGroupWithPolicyRequest;
  readonly organizationId: string;
  readonly sessionUserId: string;
  readonly tx: DatabaseTransaction;
}) {
  const [insertedGroup] = await tx
    .insert(groupsTable)
    .values({
      id: input.groupId,
      organizationId,
    })
    .onConflictDoNothing({ target: groupsTable.id })
    .returning({
      groupId: groupsTable.id,
      organizationId: groupsTable.organizationId,
      createdAt: groupsTable.createdAt,
    });

  if (!insertedGroup) {
    throw new OrganizationManagerError("Group already exists", 409);
  }

  const storedState = await storeVerifiedPrincipalPolicyInTransaction(
    {
      state: input.initialGroupPolicy.state,
      encryptedPayload: input.initialGroupPolicy.encryptedPayload,
      projection: input.initialGroupPolicy.projection,
      grants: input.initialGroupPolicy.grants,
      memberEnvelopes: input.initialGroupPolicy.memberEnvelopes,
    },
    tx,
    {
      identityTrustDomain,
      authorizeExternalAdminSigner: (authorization) =>
        authorization.signerUserId === sessionUserId
          ? isCurrentOrganizationAdminAuthority({
              executor: tx,
              organizationId,
              signerUserId: authorization.signerUserId,
              submittedAuthority:
                authorization.normalizedInput.state.externalAuthority,
            })
          : Promise.resolve(false),
    },
  );
  return { insertedGroup, storedState };
}

export async function runCreateOrganizationGroupWorkflow(
  db: ApiDatabase,
  organizationId: string,
  sessionUserId: string,
  input: CreateOrganizationGroupWithPolicyRequest,
  identityTrustDomain: string,
  readModelCursor?: string,
): Promise<CreateOrganizationGroupResponse> {
  validateOrganizationGroupCreation(input);

  return runPrincipalHistoryTransaction(db, async (tx) => {
    const outcome = await prepareOrganizationGroupCreation({
      organizationId,
      request: input,
      sessionUserId,
      tx,
    });
    if (outcome.response) return outcome.response;
    assertOrganizationPolicyRouteBinding({
      organizationId,
      policy: input.organizationPolicy,
      sessionUserId,
    });
    await assertCreatedGroupPolicyNameKey({
      ciphertext: input.initialGroupPolicy.encryptedPayload.ciphertext,
      executor: tx,
      organizationId,
    });

    const { insertedGroup, storedState } = await insertCreatedGroup({
      identityTrustDomain,
      input,
      organizationId,
      sessionUserId,
      tx,
    });

    // A brand-new group's initial policy goes through this route rather than
    // the policy PUT, so it needs the same roster rule: a group must not be
    // stood up naming someone outside the organization's active roster.
    await assertManagedPrincipalRosterMembership({
      organizationId,
      principalId: input.groupId,
      principalType: "group",
      tx,
    });

    await appendCreatedGroupReadModelChanges({
      groupId: input.groupId,
      organizationId,
      tx,
    });

    const group = toGroupSummary({
      createdAt: insertedGroup.createdAt,
      groupId: insertedGroup.groupId,
      isBuiltin: false,
      organizationId,
      state: storedState,
    });
    const organization = await putPrincipalPolicyInTransaction(
      tx,
      {
        ...input.organizationPolicy,
        expectedPrincipalId: organizationId,
        expectedPrincipalType: "organization",
        requesterUserId: sessionUserId,
      },
      identityTrustDomain,
    );
    const result = {
      group,
      organizationPolicy: organization.policy,
    };
    await outcome.save(result);
    // After the last write, and outside the stored receipt a replay returns.
    const readModel = await loadCommittedReadModelDeltaInTransaction({
      heldCursor: readModelCursor,
      organizationId,
      sessionUserId,
      tx,
    });
    return readModel ? { ...result, readModel } : result;
  }).catch((error: unknown) => {
    throw toPrincipalWriteError(error) ?? error;
  });
}
