import { expect, test } from "bun:test";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
  SIGNED_AT,
} from "../../../../test/helpers/data/containerFixtures";
import { buildInitialGroupPolicyRequest } from "../../../../test/helpers/data/groupMetadata";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleFromInitialRequest,
  principalPolicyHead,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import { buildInitialOrganizationPolicyRequest } from "../../../data/principals/organizationPolicyRequest";
import { shareRemoteContainerWithGroup } from "./shareWithGroup";

// Only a re-wrap of an existing signed grant may run without the chosen group
// name. A share that would mint a grant is the operation the name binding
// protects, so reaching the mint with `expectedGroupName: null` must fail
// closed before any policy mutation is committed.
test("minting a group grant without the chosen name fails closed", async () => {
  const parent = await createParentProjection();
  const author = parent.author;
  const groupSigningKeyPair = {
    signingPrivateKey: author.signerPrivateKey,
    signingPublicKey: parent.signingPublicKey,
  };
  const groupId = "group-1";
  const groupPolicy = await policyBundleFromInitialRequest(
    await buildInitialGroupPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      creatorEncapsulationKeyPair: {
        publicKey: parent.encapsulationPublicKey,
        secretKey: parent.secretKey,
      },
      groupId,
      name: "Admins",
      signerUserId: author.signerUserId,
      signingFingerprint: author.signerKeyFingerprint,
      signingKeyPair: groupSigningKeyPair,
    }),
  );
  const organizationPolicy = await organizationPolicyBundleFromInitialRequest(
    parent.projection.organizationId,
    await buildInitialOrganizationPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      adminGroupId: groupId,
      encapsulationPublicKey: parent.encapsulationPublicKey,
      groupHeads: [
        principalPolicyHead(groupPolicy),
        principalPolicyHead(groupPolicy, "members-group"),
      ],
      memberGroupId: "members-group",
      organizationId: parent.projection.organizationId,
      signingKeyPair: groupSigningKeyPair,
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: parent.encapsulationPublicKey,
        userId: author.signerUserId,
      }),
      userId: author.signerUserId,
    }),
  );
  let policyCommits = 0;
  let shareCalls = 0;

  await expect(
    withTestExecSql("container-group-share-mint-unnamed", (execSql) =>
      shareRemoteContainerWithGroup({
        reportSecurityIncident: async () => {},
        accessLevel: "read",
        apiClient: {
          reciteContainer: async () => null,
          evictContainerWriterProjection: () => {},
          commitOrganizationGroupPolicy: async () => {
            policyCommits += 1;
            return null;
          },
          getContainerWriterProjectionResult: async () => ({
            ok: true,
            data: parent.projection,
          }),
          getContainerWriterProjection: async () => parent.projection,
          getCurrentPrincipalPolicy: async (principalType) =>
            principalType === "organization" ? organizationPolicy : groupPolicy,
          shareContainer: async () => {
            shareCalls += 1;
            return null;
          },
        },
        author,
        containerId: parent.projection.containerId,
        execSql,
        expectedGroupName: null,
        recipientGroupId: groupId,
        resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
        resolveTrustedUserIdentity: async (userId) =>
          createTestTrustedUserIdentity({
            encapsulationPublicKey: parent.encapsulationPublicKey,
            signingKeyFingerprint: author.signerKeyFingerprint,
            signingPublicKey: groupSigningKeyPair.signingPublicKey,
            userId,
          }),
        signedAt: SIGNED_AT,
        signingKeyPair: groupSigningKeyPair,
        targetSecretKey: parent.secretKey,
      }),
    ),
  ).rejects.toThrow("Minting a group grant requires the chosen group name");
  expect(policyCommits).toBe(0);
  expect(shareCalls).toBe(0);
});
