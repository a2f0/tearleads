import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import { buildInitialGroupPolicyRequest } from "../../../../test/helpers/data/groupMetadata";
import {
  principalPolicyBundleFromInitialPolicy,
  referencedPrincipalStateFromBundle,
} from "../../../../test/helpers/data/principalPolicyBundles";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { cacheReferencedPolicies } from "../../../../test/helpers/workflows/policyCacheFixtures";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildInitialOrganizationPolicyRequest } from "../../../data/principals/organizationPolicyRequest";

test("principal policy sync authorizes empty group bundles from verified organization admins", async () => {
  const { close, execSql } = await createTestExecSql(
    "principal-policy-sync-test",
  );

  try {
    const organizationId = "organization-1";
    const groupId = "group-empty-1";
    const adminGroupId = "admins-group-1";
    const signerUserId = "organization-admin-1";
    const signingKeyPair = generateSigningSeedAndKeyPair();
    const encapsulationKeyPair = generateKemSeedAndKeyPair();
    const signingKeyFingerprint = await toFingerprint(
      signingKeyPair.signingPublicKey,
    );
    const encapsulationKeyFingerprint = await toFingerprint(
      encapsulationKeyPair.publicKey,
    );
    const signerKeyResponse = {
      encapsulationKeyFingerprint,
      userId: signerUserId,
      signingPublicKey: bytesToBase64(signingKeyPair.signingPublicKey),
      signingKeyFingerprint,
      encapsulationPublicKey: bytesToBase64(encapsulationKeyPair.publicKey),
    };
    const adminPolicy = await principalPolicyBundleFromInitialPolicy({
      principalId: adminGroupId,
      policy: (
        await buildInitialGroupPolicyRequest({
          identityTrustDomain: "https://api.example.test",
          creatorEncapsulationKeyPair: encapsulationKeyPair,
          groupId: adminGroupId,
          name: "Admins",
          signerUserId,
          signingFingerprint: signingKeyFingerprint,
          signingKeyPair,
        })
      ).initialGroupPolicy,
    });
    const groupPolicy = await principalPolicyBundleFromInitialPolicy({
      principalId: groupId,
      policy: (
        await buildInitialGroupPolicyRequest({
          identityTrustDomain: "https://api.example.test",
          creatorEncapsulationKeyPair: encapsulationKeyPair,
          externalAuthority: {
            principalType: "group",
            principalId: adminPolicy.currentState.principalId,
            version: adminPolicy.currentState.version,
            keyEpoch: adminPolicy.currentState.keyEpoch,
            stateHash: adminPolicy.currentState.stateHash,
            keyFingerprint: adminPolicy.currentState.keyFingerprint,
          },
          groupId,
          includeSignerAsAdmin: false,
          name: "Operators",
          signerUserId,
          signingFingerprint: signingKeyFingerprint,
          signingKeyPair,
        })
      ).initialGroupPolicy,
    });
    const organizationPolicy = await principalPolicyBundleFromInitialPolicy({
      principalId: organizationId,
      policy: await buildInitialOrganizationPolicyRequest({
        identityTrustDomain: "https://api.example.test",
        adminGroupId,
        encapsulationPublicKey: encapsulationKeyPair.publicKey,
        groupHeads: [
          referencedPrincipalStateFromBundle(adminPolicy),
          {
            ...referencedPrincipalStateFromBundle(adminPolicy),
            principalId: "members-group-1",
          },
          referencedPrincipalStateFromBundle(groupPolicy),
        ],
        memberGroupId: "members-group-1",
        organizationId,
        signingKeyPair,
        userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
          publicKey: encapsulationKeyPair.publicKey,
          userId: signerUserId,
        }),
        userId: signerUserId,
      }),
    });
    const logs: string[] = [];

    await cacheReferencedPolicies({
      execSql,
      getCurrentPrincipalPolicy: async (principalType, principalId) => {
        if (
          principalType === "organization" &&
          principalId === organizationId
        ) {
          return organizationPolicy;
        }
        if (principalType === "group" && principalId === adminGroupId) {
          return adminPolicy;
        }

        expect(principalType).toBe("group");
        expect(principalId).toBe(groupId);
        return groupPolicy;
      },
      getUserIdentity: async (userId) => {
        expect(userId).toBe(signerUserId);
        return signerKeyResponse;
      },
      log: (message) => logs.push(message),
      organizationId,
      references: [referencedPrincipalStateFromBundle(groupPolicy)],
    });

    expect(logs).toEqual([]);
    await expect(
      new PrincipalPolicyBundleRepository(execSql).loadPrincipalPolicyBundle(
        "group",
        groupId,
      ),
    ).resolves.toEqual(groupPolicy);
    await expect(
      new PrincipalPolicyBundleRepository(execSql).loadPrincipalPolicyBundle(
        "organization",
        organizationId,
      ),
    ).resolves.toEqual(organizationPolicy);
    await expect(
      new PrincipalPolicyBundleRepository(execSql).loadPrincipalPolicyBundle(
        "group",
        adminGroupId,
      ),
    ).resolves.toEqual(adminPolicy);
  } finally {
    close();
  }
});
