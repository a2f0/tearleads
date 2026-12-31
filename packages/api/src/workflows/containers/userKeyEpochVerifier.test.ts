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

test("writer projection rejects unparseable, missing-state, and wrong-epoch container KEK user recipient wraps", async () => {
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
  const shared = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${child.containerId}/share`,
      request: await buildContainerGrantRequest({
        accessLevel: "write",
        parentKekState: root.kekState,
        previous: accessManifestFromResponse(child),
        previousContainerPath: [root.bundle, accessManifestFromResponse(child)],
        previousKekState: kekStateFromResponse(child),
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const sharedKekEpochId = kekStateFromResponse(shared).containerKeyEpochId;
  const wrapFilter = and(
    eq(containerKeyWraps.containerKeyEpochId, sharedKekEpochId),
    eq(containerKeyWraps.recipientKind, "user"),
    eq(containerKeyWraps.recipientId, recipient.userId),
  );

  // 1. Unparseable recipientKeyEpochId -> 409 "Container KEK user recipient key is invalid"
  await db
    .update(containerKeyWraps)
    .set({ recipientKeyEpochId: "not-a-valid-user-epoch-id" })
    .where(wrapFilter);
  const invalidRes = await queryContainerWriterProjectionRequest(
    child.containerId,
    recipient.token,
  );
  expect(invalidRes.status).toBe(200);
  expect(await invalidRes.json()).toMatchObject({
    results: [
      {
        containerId: child.containerId,
        failure: {
          error: "Container KEK user recipient key is invalid",
          status: 409,
        },
      },
    ],
  });

  // 2. Nonexistent cited userDeviceStateHash -> 409 "Container KEK user recipient key is stale"
  await db
    .update(containerKeyWraps)
    .set({
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userDeviceStateHash: "f".repeat(64),
        userId: recipient.userId,
        userKeyEpoch: 1,
      }),
    })
    .where(wrapFilter);
  const missingStateRes = await queryContainerWriterProjectionRequest(
    child.containerId,
    recipient.token,
  );
  expect(missingStateRes.status).toBe(200);
  expect(await missingStateRes.json()).toMatchObject({
    results: [
      {
        containerId: child.containerId,
        failure: {
          error: "Container KEK user recipient key is stale",
          status: 409,
        },
      },
    ],
  });

  // 3. Valid stateHash but mismatched userKeyEpoch (2 instead of 1) -> 409 stale
  await db
    .update(containerKeyWraps)
    .set({
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userDeviceStateHash: recipient.userDeviceStateHash,
        userId: recipient.userId,
        userKeyEpoch: 2,
      }),
    })
    .where(wrapFilter);
  const wrongEpochRes = await queryContainerWriterProjectionRequest(
    child.containerId,
    recipient.token,
  );
  expect(wrongEpochRes.status).toBe(200);
  expect(await wrongEpochRes.json()).toMatchObject({
    results: [
      {
        containerId: child.containerId,
        failure: {
          error: "Container KEK user recipient key is stale",
          status: 409,
        },
      },
    ],
  });
});

test("container share rejects a recipient with no stored user_device_states rows with 409 not found", async () => {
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

  await db
    .delete(userDeviceStates)
    .where(eq(userDeviceStates.userId, recipient.userId));

  const res = await postMutation({
    path: `/containers/${child.containerId}/share`,
    request,
    token: owner.token,
  });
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

  // Unknown userDeviceStateHash -> invalid_artifact
  await expect(
    assertPrincipalIdentityBundles({
      executor: db,
      identityTrustDomain,
      memberEnvelopes: [
        {
          kemCipherText: "AA==",
          memberKeyFingerprint,
          userDeviceStateHash: "e".repeat(64),
          userId: member.userId,
          userKeyEpoch: 1,
          wrappedKey: "AA==",
        },
      ],
      projection,
    }),
  ).rejects.toMatchObject({ code: "invalid_artifact" });

  // Valid userDeviceStateHash with wrong userKeyEpoch (2 instead of 1) -> invalid_artifact
  await expect(
    assertPrincipalIdentityBundles({
      executor: db,
      identityTrustDomain,
      memberEnvelopes: [
        {
          kemCipherText: "AA==",
          memberKeyFingerprint,
          userDeviceStateHash: member.userDeviceStateHash,
          userId: member.userId,
          userKeyEpoch: 2,
          wrappedKey: "AA==",
        },
      ],
      projection,
    }),
  ).rejects.toMatchObject({ code: "invalid_artifact" });
});
