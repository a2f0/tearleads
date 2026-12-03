import { expect, test } from "bun:test";
import {
  type ContainerKeyWrap,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  createAuthor,
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  createRecipientIdentityResolver,
  SIGNED_AT,
} from "../../../../../test/helpers/data/containerFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../../test/helpers/data/trustedUserIdentity";
import { withTestUserDeviceChain } from "../../../../../test/helpers/data/userEncryptionKeyFixtures";
import { createContainerMutationServiceFixture } from "../../../../../test/helpers/workflows/containerMutationServiceFixture";

test("shareRemoteContainer replaces stale wraps when re-sharing a user", async () => {
  const existingUserId = "user-2";
  const oldRecipientKeyPair = generateKemSeedAndKeyPair();
  const newRecipientKeyPair = generateKemSeedAndKeyPair();
  const oldRecipientStateHash = "1".repeat(64);
  const oldRecipientFingerprint = await toFingerprint(
    oldRecipientKeyPair.publicKey,
  );
  const oldRecipientDeviceHead = {
    keyFingerprint: oldRecipientFingerprint,
    userDeviceStateHash: oldRecipientStateHash,
    userId: existingUserId,
    userKeyEpoch: 1,
  };
  const oldRecipientKeyEpochId = deriveUserRecipientKeyEpochId(
    oldRecipientDeviceHead,
  );
  const parent = await createParentProjection({
    existingUserRecipient: {
      accessLevel: "read",
      publicKey: oldRecipientKeyPair.publicKey,
      recipientKeyEpochId: oldRecipientKeyEpochId,
      userDeviceHead: oldRecipientDeviceHead,
      userId: existingUserId,
    },
  });
  const ownerResolver = createParentProjectionUserKeyResolver(parent);
  const baseOldRecipientResolver = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: oldRecipientKeyPair.publicKey,
    signingKeyFingerprint: parent.author.signerKeyFingerprint,
    signingPublicKey: parent.signingPublicKey,
    userId: existingUserId,
  });
  const oldRecipientIdentity = await baseOldRecipientResolver(existingUserId);
  const baseOldProgress =
    oldRecipientIdentity && baseOldRecipientResolver.userDeviceChain
      ? await baseOldRecipientResolver.userDeviceChain(oldRecipientIdentity)
      : null;
  if (!baseOldProgress) {
    throw new Error("Expected old recipient user device progress");
  }
  const oldRecipientResolver = withTestUserDeviceChain(
    baseOldRecipientResolver,
    [
      {
        progress: {
          ...baseOldProgress,
          stateHashes: [oldRecipientStateHash],
        },
        userId: existingUserId,
      },
    ],
  );
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const previousKek = parent.projection.containerKeks[0];
  if (!previousKek) {
    throw new Error("Expected parent projection KEK");
  }
  const projectionWithExistingShare = parent.projection;
  const submittedRequests: ContainerMutationRequest[] = [];
  const database = await createTestExecSql("container-reshare-user");

  const shared = await createContainerMutationServiceFixture({
    reportSecurityIncident: async () => {},
    api: {
      reciteContainer: async () => null,
      getContainerWriterProjection: async () => projectionWithExistingShare,
      shareContainer: async (_containerId, request) => {
        submittedRequests.push(request);
        return createMutationResponseFromRequest(request);
      },
    },
    execSql: database.execSql,
    resolveTrustedUserIdentity: createRecipientIdentityResolver({
      encapsulationPublicKey: newRecipientKeyPair.publicKey,
      signingKeyFingerprint: parent.author.signerKeyFingerprint,
      signingPublicKey: parent.signingPublicKey,
    }),
    encapsulationSecretKey: parent.secretKey,
  }).shareRemoteContainer({
    accessLevel: "write",
    author,
    containerId: parent.projection.containerId,
    recipientUserId: existingUserId,
    resolveProjectionUserKey: Object.assign(
      async (userId: string) => {
        if (userId === parent.userId) return ownerResolver(userId);
        if (userId === existingUserId) return oldRecipientResolver(userId);
        return null;
      },
      {
        userDeviceChain: async (
          identity: Parameters<
            NonNullable<typeof ownerResolver.userDeviceChain>
          >[0],
        ) =>
          identity.userId === parent.userId
            ? (ownerResolver.userDeviceChain?.(identity) ?? null)
            : identity.userId === existingUserId
              ? (oldRecipientResolver.userDeviceChain?.(identity) ?? null)
              : null,
      },
    ),
    signedAt: SIGNED_AT,
  });
  database.close();

  expect(shared).not.toBeNull();
  const submittedRequest = submittedRequests[0];
  if (!submittedRequest) {
    throw new Error("Expected submitted share request");
  }
  const submittedWraps =
    submittedRequest.wraps as unknown as ContainerKeyWrap[];
  const existingUserWraps = submittedWraps.filter(
    (wrap) =>
      wrap.recipientKind === "user" && wrap.recipientId === existingUserId,
  );
  expect(existingUserWraps).toHaveLength(1);
  expect(existingUserWraps[0]?.recipientKeyEpochId).not.toBe(
    oldRecipientKeyEpochId,
  );
  expect(submittedWraps).not.toContainEqual(
    expect.objectContaining({
      recipientId: existingUserId,
      recipientKeyEpochId: oldRecipientKeyEpochId,
    }),
  );
  expect(submittedWraps).toHaveLength(previousKek.wraps.length);
});
