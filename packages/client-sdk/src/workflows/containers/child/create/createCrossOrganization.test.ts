import { expect, test } from "bun:test";
import {
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createAuthor,
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../../test/helpers/data/containerFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../../test/helpers/data/trustedUserIdentity";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "../../../../../test/helpers/data/userEncryptionKeyFixtures";
import { buildMaterializedContainerCreatePlan } from "./index";

test.each(["write", "read"] as const)(
  "cross-organization child creation checks the parent's %s grant",
  async (accessLevel) => {
    const database = await createTestExecSql(`cross-org-child-${accessLevel}`);
    const keys = generateKemSeedAndKeyPair();
    const signer = await createAuthor({
      organizationId: "another-active-organization",
      userId: "cross-org-author",
    });
    const keyFingerprint = await toFingerprint(keys.publicKey);
    const userDeviceHead = {
      keyFingerprint,
      userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
      userId: "cross-org-author",
      userKeyEpoch: 1,
    };
    const parent = await createParentProjection({
      existingUserRecipient: {
        accessLevel,
        publicKey: keys.publicKey,
        recipientKeyEpochId: deriveUserRecipientKeyEpochId(userDeviceHead),
        userDeviceHead,
        userId: "cross-org-author",
      },
    });
    const ownerResolver = createParentProjectionUserKeyResolver(parent);
    const signerResolver = createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: keys.publicKey,
      signingKeyFingerprint: signer.author.signerKeyFingerprint,
      signingPublicKey: signer.signingPublicKey,
      userId: signer.author.signerUserId,
    });
    try {
      const result = buildMaterializedContainerCreatePlan({
        author: signer.author,
        execSql: database.execSql,
        parentProjection: parent.projection,
        parentSecretKey: keys.secretKey,
        resolveProjectionUserKey: Object.assign(
          (userId: string) =>
            userId === parent.userId
              ? ownerResolver(userId)
              : signerResolver(userId),
          {
            userDeviceChain: async (
              identity: Parameters<
                NonNullable<typeof ownerResolver.userDeviceChain>
              >[0],
            ) =>
              identity.userId === parent.userId
                ? (ownerResolver.userDeviceChain?.(identity) ?? null)
                : (signerResolver.userDeviceChain?.(identity) ?? null),
          },
        ),
      });
      if (accessLevel === "read") {
        await expect(result).rejects.toMatchObject({ code: "unauthorized" });
        return;
      }
      const { plan } = await result;
      expect(plan.state.organizationId).toBe(parent.projection.organizationId);
      expect(plan.event.organizationId).toBe(parent.projection.organizationId);
      expect(plan.event.signerUserId).toBe(signer.author.signerUserId);
    } finally {
      await database.close();
    }
  },
);
