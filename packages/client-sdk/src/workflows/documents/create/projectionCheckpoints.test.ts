import { expect, test } from "bun:test";
import {
  computeContainerKekKeyringHash,
  computeContainerKekMaterialId,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  sealContainerKekKeyring,
  toFingerprint,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  createContainerRevokeManifestFixture,
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../test/helpers/data/containerFixtures";
import { createResponse } from "../../../../test/helpers/data/documentFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { verifyDocumentWriterProjection } from "../../../data/keyingProjectionVerification";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildMaterializedDocumentCreatePlan } from ".";

test("document dependency evidence cannot hide a newer container head", async () => {
  const revokedUserId = "revoked-user";
  const revokedUserKem = generateKemSeedAndKeyPair();
  const revokedUserSigning = generateSigningSeedAndKeyPair();
  const revokedUserFingerprint = await toFingerprint(revokedUserKem.publicKey);
  const revokedUserDeviceHead = {
    keyFingerprint: revokedUserFingerprint,
    userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
    userId: revokedUserId,
    userKeyEpoch: 1,
  };
  const parent = await createParentProjection({
    existingUserRecipient: {
      accessLevel: "write",
      publicKey: revokedUserKem.publicKey,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId(revokedUserDeviceHead),
      userDeviceHead: revokedUserDeviceHead,
      userId: revokedUserId,
    },
  });
  const firstManifest = parent.projection.path[0];
  if (!firstManifest) {
    throw new Error("Expected initial container manifest");
  }
  const rotatedContainerKek = crypto.getRandomValues(new Uint8Array(32));
  const rotatedContainerKeyEpochId = await computeContainerKekMaterialId({
    containerId: parent.parentKekState.containerId,
    keyEpoch: parent.parentKekState.containerKeyEpoch + 1,
    keyMaterial: rotatedContainerKek,
  });
  const keyring = await sealContainerKekKeyring({
    containerId: parent.parentKekState.containerId,
    entries: [
      {
        containerKeyEpochId: parent.parentKekState.containerKeyEpochId,
        keyMaterial: parent.parentContainerKek,
      },
    ],
    keyEpoch: parent.parentKekState.containerKeyEpoch + 1,
    successorContainerKey: rotatedContainerKek,
    successorContainerKeyEpochId: rotatedContainerKeyEpochId,
  });
  const secondManifest = await createContainerRevokeManifestFixture({
    author: parent.author,
    containerId: parent.parentKekState.containerId,
    containerKeyEpochId: rotatedContainerKeyEpochId,
    eventId: "document-dependency-container-revoke",
    keyringHash: await computeContainerKekKeyringHash(keyring),
    organizationId: parent.projection.organizationId,
    predecessorBridgeHash: "0".repeat(64),
    previousManifest:
      firstManifest as unknown as VerifiedContainerAccessManifest,
    subjectId: revokedUserId,
    subjectType: "user",
    signingPublicKey: parent.signingPublicKey,
  });
  const created = await buildMaterializedDocumentCreatePlan({
    author: parent.author,
    containerProjection: parent.projection,
    documentId: "document-hidden-newer-container-dependency",
    targetSecretKey: parent.secretKey,
    trustedLocalProjection: true,
  });
  const response = createResponse(created.plan);
  const projection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: [parent.projection],
    contentKeyBundle: response.contentKeyBundle,
    documentId: response.id,
    documentKekTargets: response.documentKekTargets,
    documentManifest: response.accessManifest,
    documentManifestHistory: [],
    documentManifestContainerPaths: [
      [secondManifest as unknown as AccessManifestBundleWireResponse],
    ],
    documentContainerManifestHistory: [],
  };
  const { close, execSql } = await createTestExecSql(
    "document-hidden-newer-container-dependency",
  );

  const ownerResolver = createParentProjectionUserKeyResolver(parent);
  const revokedResolver = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: revokedUserKem.publicKey,
    signingKeyFingerprint: "revoked-user-signing-fingerprint",
    signingPublicKey: revokedUserSigning.signingPublicKey,
    userId: revokedUserId,
  });

  try {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey: Object.assign(
          async (userId: string) => {
            if (userId === parent.userId) return ownerResolver(userId);
            if (userId === revokedUserId) return revokedResolver(userId);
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
                : identity.userId === revokedUserId
                  ? (revokedResolver.userDeviceChain?.(identity) ?? null)
                  : null,
          },
        ),
      }),
    ).rejects.toMatchObject({ code: "stale_predecessor" });
    await expect(
      new KeyingCheckpointRepository(execSql).loadAccessManifestCheckpoint(
        "container",
        parent.projection.organizationId,
        parent.projection.containerId,
      ),
    ).resolves.toBeNull();
    await expect(
      new KeyingCheckpointRepository(execSql).loadAccessManifestCheckpoint(
        "document",
        parent.projection.organizationId,
        response.id,
      ),
    ).resolves.toBeNull();
  } finally {
    close();
  }
});
