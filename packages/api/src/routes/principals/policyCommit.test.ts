import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  groups,
  organizationRosterEntries,
  principalPolicyCommits,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { withGroupMembershipContainerMutations } from "../../../test/helpers/organizations/organizationMembershipGrants";
import {
  expectPrincipalStateHashes,
  loadDefaultOrganization,
  submitPolicyCommitRequest,
} from "../../../test/helpers/principals/compoundPolicyFixtures";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  expectCommittedGroupPolicyResponse,
  expectJsonErrorResponse,
  signGroupSuccessorWithOrganizationDirectory,
} from "../../../test/helpers/principals/principalRouteFixtures";
import {
  registeredUser,
  registerUser,
} from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/reads/getCurrentPrincipalPolicy";

async function prepareCompoundPolicy(input: {
  actor: TestUser;
  commitNextGroupHead: boolean;
  groupPayload?: Record<string, unknown>;
}) {
  const organization = await loadDefaultOrganization(input.actor.userId);
  const signed = await signGroupSuccessorWithOrganizationDirectory({
    actor: input.actor,
    commitNextGroupHead: input.commitNextGroupHead,
    groupId: organization.memberGroupId,
    groupSignedAt: "2026-08-11T12:00:00.000Z",
    orgSignedAt: "2026-08-11T12:00:01.000Z",
    ...(input.groupPayload === undefined
      ? {}
      : {
          payloadCiphertext: Buffer.from(
            JSON.stringify(input.groupPayload),
          ).toString("base64"),
        }),
  });
  return {
    ...signed,
    groupPolicy: await withGroupMembershipContainerMutations({
      actor: input.actor,
      currentPolicy: await loadVerifiedPrincipalPolicy(
        db,
        "group",
        organization.memberGroupId,
      ),
      signedState: signed.groupPolicy,
    }),
  };
}

async function commitPrepared(
  actor: TestUser,
  prepared: Awaited<ReturnType<typeof prepareCompoundPolicy>>,
  overrides: {
    readonly groupId?: string;
    readonly groupPolicy?: typeof prepared.groupPolicy;
    readonly organizationId?: string;
    readonly organizationPolicy?: typeof prepared.organizationPolicy;
  } = {},
) {
  return submitPolicyCommitRequest({
    token: actor.token,
    organizationId:
      overrides.organizationId ?? prepared.organization.organizationId,
    groupId: overrides.groupId ?? prepared.organization.memberGroupId,
    body: {
      groupPolicy: overrides.groupPolicy ?? prepared.groupPolicy,
      organizationPolicy:
        overrides.organizationPolicy ?? prepared.organizationPolicy,
    },
  });
}

function expectCompoundUnchanged(
  prepared: Awaited<ReturnType<typeof prepareCompoundPolicy>>,
) {
  return expectPrincipalStateHashes([
    {
      principalType: "group",
      principalId: prepared.organization.memberGroupId,
      stateHash: prepared.previousGroupStateHash,
    },
    {
      principalType: "organization",
      principalId: prepared.organization.organizationId,
      stateHash: prepared.previousOrganizationStateHash,
    },
  ]);
}

test("group policy commits atomically advance the signed organization directory", async () => {
  const actor = await registeredUser();
  const prepared = await prepareCompoundPolicy({
    actor,
    commitNextGroupHead: true,
  });

  const body = await expectCommittedGroupPolicyResponse(
    await commitPrepared(actor, prepared),
  );
  expect(body.groupPolicy.head.stateHash).toBe(
    prepared.nextGroupHead.stateHash,
  );
  expect(body.organizationPolicy.head.version).toBe(
    prepared.organizationPolicy.state.version,
  );
});

async function expectPreparedCommitRejected(options: {
  readonly beforeCommit?: (
    prepared: Awaited<ReturnType<typeof prepareCompoundPolicy>>,
  ) => Promise<void>;
  readonly commitOverrides?: (
    prepared: Awaited<ReturnType<typeof prepareCompoundPolicy>>,
  ) => Parameters<typeof commitPrepared>[2];
  readonly error: string;
  readonly groupPayload?: Record<string, unknown>;
  readonly status: number;
}): Promise<void> {
  const actor = await registeredUser();
  const prepared = await prepareCompoundPolicy({
    actor,
    commitNextGroupHead: true,
    ...(options.groupPayload === undefined
      ? {}
      : { groupPayload: options.groupPayload }),
  });
  await options.beforeCommit?.(prepared);
  await expectJsonErrorResponse(
    await commitPrepared(actor, prepared, options.commitOverrides?.(prepared)),
    options.status,
    options.error,
  );
  await expectCompoundUnchanged(prepared);
}

test.each([{}, { name: "Other" }, { name: "Mem\u200bbers" }])(
  "group successors cannot discard or change their encrypted creation metadata: %j",
  async (groupPayload) => {
    await expectPreparedCommitRejected({
      error: "Group metadata cannot change during a policy update",
      groupPayload,
      status: 400,
    });
  },
);

test("a stateless group row blocks organization policy commits", async () => {
  const actor = await registeredUser();
  const prepared = await prepareCompoundPolicy({
    actor,
    commitNextGroupHead: true,
  });
  await db.insert(groups).values({
    id: crypto.randomUUID(),
    organizationId: prepared.organization.organizationId,
  });

  await expectJsonErrorResponse(
    await commitPrepared(actor, prepared),
    409,
    "Organization group policy is missing",
  );
  await expectPrincipalStateHashes([
    {
      principalType: "group",
      principalId: prepared.organization.memberGroupId,
      stateHash: prepared.previousGroupStateHash,
    },
  ]);
});

test("a stale signed directory rejects and rolls back its paired group successor", async () => {
  const actor = await registeredUser();
  const prepared = await prepareCompoundPolicy({
    actor,
    commitNextGroupHead: false,
  });

  await expectJsonErrorResponse(
    await commitPrepared(actor, prepared),
    409,
    "Organization authority descriptor must commit every current group head",
  );
  const storedGroup = await getCurrentPrincipalState(
    "group",
    prepared.organization.memberGroupId,
    db,
  );
  expect(storedGroup?.stateHash).toBe(prepared.previousGroupStateHash);
  expect(
    await db
      .select()
      .from(principalPolicyCommits)
      .where(
        eq(principalPolicyCommits.groupId, prepared.organization.memberGroupId),
      ),
  ).toEqual([]);
});

test("compound commits reject organization policies signed by another user", async () => {
  await expectPreparedCommitRejected({
    commitOverrides: (prepared) => ({
      organizationPolicy: {
        ...prepared.organizationPolicy,
        state: {
          ...prepared.organizationPolicy.state,
          signerUserId: crypto.randomUUID(),
        },
      },
    }),
    error: "Principal policy signer does not match authenticated requester",
    status: 403,
  });
});

test("compound commits reject groups rebound to another organization", async () => {
  await expectPreparedCommitRejected({
    beforeCommit: async (prepared) => {
      const foreignOwner = createTestUser();
      await registerUser(foreignOwner);
      const foreignOrganization = await loadDefaultOrganization(
        foreignOwner.userId,
      );
      await db
        .update(groups)
        .set({ organizationId: foreignOrganization.organizationId })
        .where(eq(groups.id, prepared.organization.memberGroupId));
    },
    error: "Group does not belong to the committed organization",
    status: 404,
  });
});

test("replayed groupPolicy cannot bypass 2FA standing for a new memberPolicy", async () => {
  const actor = await registeredUser();
  const prepared = await prepareCompoundPolicy({
    actor,
    commitNextGroupHead: true,
    // Fails at assertGroupPolicyNamePreserved (400) before sync entitlement
    // runs, proving requireDirectOrganizationAccess (403 2FA) gated it first.
    groupPayload: { name: "Other" },
  });
  const adminState = await getCurrentPrincipalState(
    "group",
    prepared.organization.adminGroupId,
    db,
  );
  invariant(adminState, "expected Admins policy");
  const adminBundle = await getPrincipalPolicyForStateWithExecutor(
    db,
    adminState,
  );
  await db
    .update(organizationRosterEntries)
    .set({ twoFactorRequired: true })
    .where(
      and(
        eq(
          organizationRosterEntries.organizationId,
          prepared.organization.organizationId,
        ),
        eq(organizationRosterEntries.userId, actor.userId),
      ),
    );
  // Re-authenticate so the session carries the organization's 2FA requirement
  // with twoFactorVerified = false (matching real login before 2FA enrollment).
  await authenticate(actor);

  const response = await submitPolicyCommitRequest({
    token: actor.token,
    organizationId: prepared.organization.organizationId,
    groupId: prepared.organization.adminGroupId,
    body: {
      groupPolicy: {
        state: adminBundle.currentState,
        encryptedPayload: adminBundle.currentPayload,
        projection: adminBundle.currentProjection,
        grants: adminBundle.currentGrants,
        memberEnvelopes: adminBundle.currentMemberEnvelopes.envelopes,
      },
      memberPolicy: prepared.groupPolicy,
      organizationPolicy: prepared.organizationPolicy,
    },
  });

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
  });
  await expectPrincipalStateHashes([
    {
      principalType: "group",
      principalId: prepared.organization.memberGroupId,
      stateHash: prepared.previousGroupStateHash,
    },
  ]);
});
