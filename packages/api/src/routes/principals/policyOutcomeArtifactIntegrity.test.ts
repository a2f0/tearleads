import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalPolicyCommits,
  principalStates,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  CommitOrganizationGroupPolicyResponseSchema,
  ReferencedPrincipalStateResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import {
  createPolicyTestGroup,
  createSignedPrincipalState,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";

async function commitSignedGroupPolicy(input: {
  readonly actor: ReturnType<typeof createTestUser>;
  readonly groupId: string;
  readonly organizationId: string;
  readonly prevStateHash?: string;
  readonly version: number;
}) {
  const groupPolicy = await createSignedPrincipalState({
    principalType: "group",
    principalId: input.groupId,
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.actor.fingerprint,
    signingPrivateKey: input.actor.signing.signingPrivateKey,
    members: [{ userId: input.actor.userId }],
    version: input.version,
    keyEpoch: input.version,
    ...(input.prevStateHash === undefined
      ? {}
      : { prevStateHash: input.prevStateHash }),
  });
  let path = "";
  let init: RequestInit = {};
  const response = await submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    organizationId: input.organizationId,
    groupId: input.groupId,
    groupPolicy,
    request(capturedPath, capturedInit) {
      path = capturedPath;
      init = capturedInit;
      return requestPreparedPrincipalPolicy(capturedPath, capturedInit);
    },
  });
  expect(response.status).toBe(200);
  const parsed = CommitOrganizationGroupPolicyResponseSchema.parse(
    await response.json(),
  );
  return { groupPolicy, init, parsed, path };
}

test("compound receipt replay refuses single-field reference tampering and altered stored signatures", async () => {
  const actor = createTestUser();
  await registerAndAuthenticateUsers(actor);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const groupId = crypto.randomUUID();
  await createPolicyTestGroup(actor.userId, groupId);

  const first = await commitSignedGroupPolicy({
    actor,
    groupId,
    organizationId,
    version: 1,
  });
  const later = await commitSignedGroupPolicy({
    actor,
    groupId,
    organizationId,
    prevStateHash: first.parsed.groupPolicy.head.stateHash,
    version: 2,
  });

  const receipts = await db
    .select()
    .from(principalPolicyCommits)
    .where(eq(principalPolicyCommits.groupId, groupId));
  const originalReceipt = receipts.find((row) =>
    row.responseJson.includes(first.parsed.groupPolicy.head.stateHash),
  );
  if (!originalReceipt) {
    throw new Error("Expected stored compound receipt");
  }

  const parsedReceipt = JSON.parse(originalReceipt.responseJson) as {
    readonly groupPolicy: unknown;
    readonly organizationPolicy: unknown;
  };
  const validGroupRef = ReferencedPrincipalStateResponseSchema.parse(
    parsedReceipt.groupPolicy,
  );
  const mismatchedError = {
    error: "Stored principal policy acknowledgement does not match its request",
  };

  try {
    // Each field of the stored receipt reference must match the replayed request.
    for (const tamperedGroupRef of [
      { ...validGroupRef, stateHash: "0".repeat(64) },
      { ...validGroupRef, version: validGroupRef.version + 1 },
      { ...validGroupRef, keyEpoch: validGroupRef.keyEpoch + 1 },
      { ...validGroupRef, keyFingerprint: "f".repeat(64) },
    ]) {
      await db
        .update(principalPolicyCommits)
        .set({
          responseJson: JSON.stringify({
            ...parsedReceipt,
            groupPolicy: tamperedGroupRef,
          }),
        })
        .where(
          eq(principalPolicyCommits.requestHash, originalReceipt.requestHash),
        );
      const replay = await requestPreparedPrincipalPolicy(
        first.path,
        first.init,
      );
      expect(replay.status).toBe(409);
      expect(await replay.json()).toEqual(mismatchedError);
    }
  } finally {
    await db
      .update(principalPolicyCommits)
      .set({ responseJson: originalReceipt.responseJson })
      .where(
        eq(principalPolicyCommits.requestHash, originalReceipt.requestHash),
      );
  }

  // The stored retired state's signature must also match the replayed request.
  const stateHash = first.parsed.groupPolicy.head.stateHash;
  try {
    await db
      .update(principalStates)
      .set({ signature: later.groupPolicy.state.signature })
      .where(eq(principalStates.stateHash, stateHash));
    const replay = await requestPreparedPrincipalPolicy(first.path, first.init);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual(mismatchedError);
  } finally {
    await db
      .update(principalStates)
      .set({ signature: first.groupPolicy.state.signature })
      .where(eq(principalStates.stateHash, stateHash));
  }

  // Restoring both returns the original committed acknowledgement.
  const restored = await requestPreparedPrincipalPolicy(first.path, first.init);
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({
    ...first.parsed,
    groupPolicy: { ...first.parsed.groupPolicy, containerMutations: [] },
    organizationPolicy: {
      ...first.parsed.organizationPolicy,
      containerMutations: [],
    },
  });
}, 20_000);
