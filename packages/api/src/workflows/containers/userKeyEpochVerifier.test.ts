import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyWraps,
  userDeviceStates,
} from "@tearleads/api-shared/schema";
import {
  computeUserIdentityBundleFingerprint,
  deriveUserRecipientKeyEpochId,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postMutation,
} from "../../../test/helpers/containers/containerMutationRoutes";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { queryContainerWriterProjectionRequest } from "../../../test/helpers/servedWriterProjection";
import { assertPrincipalIdentityBundles } from "../principals/principalIdentityBundles";

/** An owner's child container and the request that shares it with a recipient. */
async function shareableChild() {
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(recipient);
  const root = await bootstrapRoot(owner);
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const request = await buildContainerGrantRequest({
    accessLevel: "write",
    parentKekState: root.kekState,
    previous: accessManifestFromResponse(child),
    previousContainerPath: [root.bundle, accessManifestFromResponse(child)],
    previousKekState: kekStateFromResponse(child),
    recipient,
    signer: owner,
  });
  const share = () =>
    postMutation({
      path: `/containers/${child.containerId}/share`,
      request,
      token: owner.token,
    });
  return { containerId: child.containerId, recipient, share };
}

test("writer projection rejects unparseable, missing-state, and wrong-epoch container KEK user recipient wraps", async () => {
  const { containerId, recipient, share } = await shareableChild();
  const shared = await expectMutationSuccess(await share());
  const sharedKekEpochId = kekStateFromResponse(shared).containerKeyEpochId;
  const wrapFilter = and(
    eq(containerKeyWraps.containerKeyEpochId, sharedKekEpochId),
    eq(containerKeyWraps.recipientKind, "user"),
    eq(containerKeyWraps.recipientId, recipient.userId),
  );

  const expectRefusal = async (recipientKeyEpochId: string, error: string) => {
    await db
      .update(containerKeyWraps)
      .set({ recipientKeyEpochId })
      .where(wrapFilter);
    const response = await queryContainerWriterProjectionRequest(
      containerId,
      recipient.token,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: [{ containerId, failure: { error, status: 409 } }],
    });
  };

  await expectRefusal(
    "not-a-valid-user-epoch-id",
    "Container KEK user recipient key is invalid",
  );
  // A cited user device state that does not exist.
  await expectRefusal(
    deriveUserRecipientKeyEpochId({
      userDeviceStateHash: "f".repeat(64),
      userId: recipient.userId,
      userKeyEpoch: 1,
    }),
    "Container KEK user recipient key is stale",
  );
  // The stored state's hash with another key epoch (2 instead of 1).
  await expectRefusal(
    deriveUserRecipientKeyEpochId({
      userDeviceStateHash: recipient.userDeviceStateHash,
      userId: recipient.userId,
      userKeyEpoch: 2,
    }),
    "Container KEK user recipient key is stale",
  );
});

test("container share rejects a recipient with no stored user_device_states rows with 409 not found", async () => {
  const { recipient, share } = await shareableChild();

  await db
    .delete(userDeviceStates)
    .where(eq(userDeviceStates.userId, recipient.userId));

  const res = await share();
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error: "Recipient user device state not found",
  });
});

test("assertPrincipalIdentityBundles rejects unknown userDeviceStateHash and mismatched userKeyEpoch with invalid_artifact", async () => {
  const member = createTestUser();
  await registerAndAuthenticate(member);
  const identityTrustDomain = "https://api.example.test";
  const identityBundleFingerprint = await computeUserIdentityBundleFingerprint({
    encapsulationPublicKey: member.kem.publicKey,
    identityTrustDomain,
    signingPublicKey: member.signing.signingPublicKey,
    userId: member.userId,
  });
  const memberKeyFingerprint = await toFingerprint(
    member.userEncryptionKem.publicKey,
  );
  const projection = [
    {
      identityBundleFingerprint,
      role: "member" as const,
      userId: member.userId,
    },
  ];

  const assertCited = (userDeviceStateHash: string, userKeyEpoch: number) =>
    assertPrincipalIdentityBundles({
      executor: db,
      identityTrustDomain,
      memberEnvelopes: [
        {
          kemCipherText: "AA==",
          memberKeyFingerprint,
          userDeviceStateHash,
          userId: member.userId,
          userKeyEpoch,
          wrappedKey: "AA==",
        },
      ],
      projection,
    });

  await expect(assertCited("e".repeat(64), 1)).rejects.toMatchObject({
    code: "invalid_artifact",
  });
  await expect(
    assertCited(member.userDeviceStateHash, 2),
  ).rejects.toMatchObject({ code: "invalid_artifact" });
});
