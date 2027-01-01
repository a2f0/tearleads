import { test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateExternalAuthority,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { createOrganizationGroupAndAssert } from "../../../test/helpers/organizations/groupRouteFixtures";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { expectPrincipalStateHashes } from "../../../test/helpers/principals/compoundPolicyFixtures";
import {
  putOrganizationPolicyCommit,
  signPolicySuccessorBundle,
} from "../../../test/helpers/principals/policyFixtures";
import { registeredProjection } from "../../../test/helpers/principals/policyProjection";
import {
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { loadOrganizationGroups } from "../../../test/helpers/principals/principalPolicyFixture";
import { expectJsonErrorResponse } from "../../../test/helpers/principals/principalRouteFixtures";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import {
  getCurrentPrincipalState,
  listCurrentPrincipalProjectionMembers,
} from "../../access/read/principalStateStore";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/reads/getCurrentPrincipalPolicy";

async function prepareOrganizationPolicySuccessor(input: {
  readonly actor: TestUser;
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly projection?: PrincipalProjectionMember[];
}) {
  const organizationId = await getDefaultOrganizationId(input.actor.userId);
  const currentState = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  invariant(currentState, "expected organization policy");
  const currentPolicy = await getPrincipalPolicyForStateWithExecutor(
    db,
    currentState,
  );
  const projection =
    input.projection ??
    currentPolicy.currentProjection.map((member) => ({ ...member }));
  const successor = await signPolicySuccessorBundle({
    actor: input.actor,
    currentState,
    ...(input.grants === undefined ? {} : { grants: input.grants }),
    payloadCiphertext: currentPolicy.currentPayload.ciphertext,
    principalId: organizationId,
    principalType: "organization",
    projection,
  });
  return { currentState, organizationId, successor };
}

test("PUT policy rejects non-admin roles in the reserved Admins group", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const currentState = await getCurrentPrincipalState(
    "group",
    adminGroupId,
    db,
  );
  invariant(currentState, "expected Admins policy");
  const projection: PrincipalProjectionMember[] = await registeredProjection([
    { userId: actor.userId, role: "member" },
  ]);
  const successor = await signPolicySuccessorBundle({
    actor,
    currentState,
    principalType: "group",
    principalId: adminGroupId,
    projection,
  });

  const response = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: adminGroupId,
    groupPolicy: successor,
    organizationId,
  });

  await expectJsonErrorResponse(
    response,
    400,
    "Reserved Admins policy must contain only direct admin users",
  );
});

test("PUT policy rejects an organization descriptor with the wrong reserved groups", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const currentState = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  invariant(currentState, "expected organization policy");
  const projection = (
    await listCurrentPrincipalProjectionMembers(
      "organization",
      organizationId,
      db,
    )
  ).map((member) => ({
    userId: member.userId,
    role: member.role,
    identityBundleFingerprint: member.identityBundleFingerprint,
  }));
  const payloadCiphertext = bytesToBase64(
    new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        organizationId,
        adminGroupId: crypto.randomUUID(),
        memberGroupId: crypto.randomUUID(),
      }),
    ),
  );
  const successor = await signPolicySuccessorBundle({
    actor,
    currentState,
    principalType: "organization",
    principalId: organizationId,
    projection,
    payloadCiphertext,
  });

  const response = await putOrganizationPolicyCommit({
    actor,
    organizationId,
    organizationPolicy: successor,
  });

  await expectJsonErrorResponse(
    response,
    400,
    "Organization authority descriptor scope is invalid",
  );
});

async function expectRejectedOrganizationSuccessor(input: {
  readonly actor: TestUser;
  readonly expectedError: string;
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly projection?: PrincipalProjectionMember[];
}): Promise<void> {
  const prepared = await prepareOrganizationPolicySuccessor(input);
  const response = await putOrganizationPolicyCommit({
    actor: input.actor,
    organizationId: prepared.organizationId,
    organizationPolicy: prepared.successor,
  });
  await expectJsonErrorResponse(response, 400, input.expectedError);
  await expectPrincipalStateHashes([
    {
      principalType: "organization",
      principalId: prepared.organizationId,
      stateHash: prepared.currentState.stateHash,
    },
  ]);
}

test("PUT policy rejects organization container grants and preserves its head", async () => {
  const actor = createTestUser();
  await registerAndAuthenticateWithOrganization(actor);
  await expectRejectedOrganizationSuccessor({
    actor,
    expectedError: "Organization policy cannot contain container grants",
    grants: [{ accessLevel: "admin", containerId: crypto.randomUUID() }],
  });
});

test("PUT policy rejects projections that diverge from Admins and preserves its head", async () => {
  const actor = createTestUser();
  await registerAndAuthenticateWithOrganization(actor);
  await expectRejectedOrganizationSuccessor({
    actor,
    expectedError:
      "Organization policy projection must match the current Admins policy",
    projection: await registeredProjection([
      { role: "member", userId: actor.userId },
    ]),
  });
});

test("PUT policy rejects a stale signed Admins authority head", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const adminState = await getCurrentPrincipalState("group", adminGroupId, db);
  invariant(adminState, "expected Admins policy");
  const staleAuthority: PrincipalStateExternalAuthority = {
    principalType: "group",
    principalId: adminState.principalId,
    version: adminState.version,
    keyEpoch: adminState.keyEpoch,
    stateHash: adminState.stateHash,
    keyFingerprint: adminState.keyFingerprint,
  };
  const { groupId } = await createOrganizationGroupAndAssert({
    actor,
    includeActorAsAdmin: false,
    name: "Externally administered",
    organizationId,
  });
  const groupState = await getCurrentPrincipalState("group", groupId, db);
  invariant(groupState, "expected group policy");
  const successor = await signPolicySuccessorBundle({
    actor,
    currentState: groupState,
    externalAuthority: staleAuthority,
    principalId: groupId,
    principalType: "group",
    projection: [],
  });

  const replacement = createTestUser();
  await registerUser(replacement);
  await addUserToAdminGroup({ actor, member: replacement, organizationId });

  const response = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId,
    groupPolicy: successor,
    organizationId,
  });

  await expectJsonErrorResponse(
    response,
    403,
    "Principal state signer must be an admin",
  );
  await expectPrincipalStateHashes([
    {
      principalType: "group",
      principalId: groupId,
      stateHash: groupState.stateHash,
    },
  ]);
});
