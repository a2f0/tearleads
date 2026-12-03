import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { buildInitialOrganizationPolicyRequest } from "../../../src/data/principals/organizationPolicyRequest";
import { buildInitialGroupPolicyRequest } from "./groupMetadata";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleFromInitialRequest,
  policyReceiptFromBundle,
  principalPolicyHead,
} from "./principalPolicyFixtures";
import { createSyntheticUserEncryptionKeyTarget } from "./userEncryptionKeyFixtures";

export async function principalMutationJournalFixture(
  includeEnrollment = false,
) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const scope = {
    identityTrustDomain: "https://journal.example.test",
    organizationId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
  };
  const group = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    creatorEncapsulationKeyPair: kem,
    groupId: crypto.randomUUID(),
    name: "Journal fixture",
    signerUserId: scope.userId,
    signingFingerprint: scope.signingFingerprint,
    signingKeyPair,
  });
  const head = principalPolicyHead(await policyBundleFromInitialRequest(group));
  const memberGroupId = crypto.randomUUID();
  const memberGroup = includeEnrollment
    ? await buildInitialGroupPolicyRequest({
        identityTrustDomain: "https://api.example.test",
        creatorEncapsulationKeyPair: kem,
        groupId: memberGroupId,
        name: "Members",
        signerUserId: scope.userId,
        signingFingerprint: scope.signingFingerprint,
        signingKeyPair,
      })
    : null;
  const memberBundle = memberGroup
    ? await policyBundleFromInitialRequest(memberGroup)
    : null;
  const organizationPolicy = await buildInitialOrganizationPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    adminGroupId: group.groupId,
    memberGroupId,
    organizationId: scope.organizationId,
    groupHeads: [
      head,
      memberBundle
        ? principalPolicyHead(memberBundle)
        : { ...head, principalId: memberGroupId },
    ],
    encapsulationPublicKey: kem.publicKey,
    signingKeyPair,
    userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: kem.publicKey,
      userId: scope.userId,
    }),
    userId: scope.userId,
  });
  const mutation = {
    kind: "compound" as const,
    groupId: group.groupId,
    request: {
      groupPolicy: group.initialGroupPolicy,
      organizationPolicy,
      ...(memberGroup ? { memberPolicy: memberGroup.initialGroupPolicy } : {}),
    },
  };
  const groupBundle = await policyBundleFromInitialRequest(group);
  const organizationBundle = await organizationPolicyBundleFromInitialRequest(
    scope.organizationId,
    organizationPolicy,
  );
  const response = {
    ...(memberBundle
      ? { memberPolicy: policyReceiptFromBundle(memberBundle) }
      : {}),
    groupPolicy: policyReceiptFromBundle(groupBundle),
    organizationPolicy: policyReceiptFromBundle(organizationBundle),
  };
  const bundles = {
    groupPolicy: groupBundle,
    organizationPolicy: organizationBundle,
    memberPolicy: memberBundle,
  };
  return { scope, mutation, signingKeyPair, response, bundles };
}
