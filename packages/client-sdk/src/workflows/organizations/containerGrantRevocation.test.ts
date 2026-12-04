import { expect, test } from "bun:test";
import {
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../test/helpers/data/containerFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../test/helpers/data/trustedUserIdentity";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "../../../test/helpers/data/userEncryptionKeyFixtures";
import { createContainerMutationServiceFixture } from "../../../test/helpers/workflows/containerMutationServiceFixture";
import { KeyingCheckpointRepository } from "../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { TrustedUserIdentityResolver } from "../../data/trustedUserIdentity";
import { revokeOrganizationContainerGrant } from "./containerGrantRevocation";

test("organization revocation cannot acknowledge or cascade after cancellation", async () => {
  const revokedUserId = "revoked-user";
  const recipient = generateKemSeedAndKeyPair();
  const parent = await createParentProjection({
    existingUserRecipient: {
      accessLevel: "read",
      publicKey: recipient.publicKey,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userId: revokedUserId,
        userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
        userKeyEpoch: 1,
      }),
      userId: revokedUserId,
    },
  });
  const database = await createTestExecSql("cancelled-org-grant-revoke");
  let active = true;
  let submitted = false;
  let recites = 0;
  const parentResolver = createParentProjectionUserKeyResolver(parent);
  const revokedResolver = createTestTrustedUserIdentityResolver({
    userId: revokedUserId,
    encapsulationPublicKey: recipient.publicKey,
    signingKeyFingerprint: parent.author.signerKeyFingerprint,
    signingPublicKey: parent.signingPublicKey,
  });
  const resolveTrustedUserIdentity: TrustedUserIdentityResolver = Object.assign(
    async (userId: string) =>
      userId === revokedUserId
        ? revokedResolver(userId)
        : parentResolver(userId),
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof parentResolver.userDeviceChain>
        >[0],
      ) =>
        identity.userId === revokedUserId
          ? (revokedResolver.userDeviceChain?.(identity) ?? null)
          : (parentResolver.userDeviceChain?.(identity) ?? null),
    },
  );
  try {
    await expect(
      revokeOrganizationContainerGrant({
        containerId: parent.projection.containerId,
        containers: createContainerMutationServiceFixture({
          api: {
            getContainerWriterProjection: async () => parent.projection,
            revokeContainer: async (_id, request) => {
              submitted = true;
              const response = await createMutationResponseFromRequest(
                request,
                parent.projection,
              );
              active = false;
              return response;
            },
            reciteContainer: async () => {
              recites += 1;
              return null;
            },
          },
          encapsulationSecretKey: parent.secretKey,
          execSql: database.execSql,
          reportSecurityIncident: async () => {},
          resolveTrustedUserIdentity,
        }),
        organizationId: parent.author.organizationId,
        resolveTrustedUserIdentity,
        revokedSubject: { subjectType: "user", subjectId: revokedUserId },
        signerUserId: parent.author.signerUserId,
        signingFingerprint: parent.author.signerKeyFingerprint,
        signingKeyPair: {
          signingPrivateKey: parent.author.signerPrivateKey,
          signingPublicKey: parent.signingPublicKey,
        },
        stillCurrent: () => active,
      }),
    ).rejects.toThrow("could not be revoked");
    expect(submitted).toBe(true);
    expect(recites).toBe(0);
    const checkpoint = await new KeyingCheckpointRepository(
      database.execSql,
    ).loadAccessManifestCheckpoint(
      "container",
      parent.author.organizationId,
      parent.projection.containerId,
    );
    expect(checkpoint?.epoch).toBe(1);
  } finally {
    database.close();
  }
});
