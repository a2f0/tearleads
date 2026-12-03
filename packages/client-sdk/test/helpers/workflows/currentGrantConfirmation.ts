import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { buildInitialOrganizationPolicyRequest } from "../../../src/data/principals/organizationPolicyRequest";
import {
  buildRootContainerCreatePlan,
  rootContainerWriterProjectionFromCreatePlan,
} from "../../../src/workflows/containers/root/create";
import { createAuthor } from "../data/containerFixtures";
import { buildInitialGroupPolicyRequest } from "../data/groupMetadata";
import { createLocalAuthorityRecoveryFixture } from "../data/principalAuthorityLocal";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleFromInitialRequest,
  principalPolicyHead,
} from "../data/principalPolicyFixtures";
import {
  projectionDirectoryPayload,
  projectionHistoryPages,
  projectionPolicySource,
} from "../data/projectionPolicyPages";
import { createTestTrustedUserIdentityResolver } from "../data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../data/userEncryptionKeyFixtures";
import { createShareTestRuntime } from "./groupShareScenario";
import { withPrincipalPolicies } from "./principalPolicyServiceFixture";

export async function createCurrentGrantConfirmationFixture() {
  const containerId = crypto.randomUUID();
  const { author, signingPublicKey } = await createAuthor({
    organizationId: crypto.randomUUID(),
  });
  const keyPair = generateKemSeedAndKeyPair();
  const signingKeyPair = {
    signingPrivateKey: author.signerPrivateKey,
    signingPublicKey,
  };
  const initial = async (name: "Admins" | "Members") =>
    buildInitialGroupPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      name,
      groupId: crypto.randomUUID(),
      grants: [
        { accessLevel: name === "Admins" ? "admin" : "read", containerId },
      ],
      creatorEncapsulationKeyPair: keyPair,
      signerUserId: author.signerUserId,
      signingFingerprint: author.signerKeyFingerprint,
      signingKeyPair,
    });
  const adminRequest = await initial("Admins");
  const admin = await policyBundleFromInitialRequest(adminRequest);
  const member = await policyBundleFromInitialRequest(await initial("Members"));
  const directory = await organizationPolicyBundleFromInitialRequest(
    author.organizationId,
    await buildInitialOrganizationPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      adminGroupId: admin.currentState.principalId,
      memberGroupId: member.currentState.principalId,
      groupHeads: [principalPolicyHead(admin), principalPolicyHead(member)],
      organizationId: author.organizationId,
      signingKeyPair,
      userId: author.signerUserId,
      encapsulationPublicKey: keyPair.publicKey,
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: keyPair.publicKey,
        userId: author.signerUserId,
      }),
    }),
  );
  const root = await buildRootContainerCreatePlan({
    adminGroup: adminRequest,
    author,
    containerId,
    metadataDocumentId: crypto.randomUUID(),
    recipientEncapsulationPublicKey: keyPair.publicKey,
  });
  const projection = {
    ...rootContainerWriterProjectionFromCreatePlan(root.plan),
    policyEvidence: {
      organization: projectionPolicySource(directory),
      organizationPayloads: [projectionDirectoryPayload(directory)],
      groups: [projectionPolicySource(admin)],
    },
  };
  const f = await createLocalAuthorityRecoveryFixture({
    directory,
    admin,
    group: admin,
  });
  const resolveUser = createTestTrustedUserIdentityResolver({
    userId: author.signerUserId,
    signingPublicKey,
    signingKeyFingerprint: author.signerKeyFingerprint,
    encapsulationPublicKey: keyPair.publicKey,
  });
  let fullReads = 0;
  f.options.apiClient.getCurrentPrincipalPolicy = async () => {
    fullReads += 1;
    throw new Error("Unexpected Full fallback");
  };
  f.options.apiClient.getContainerWriterProjection = async () => projection;
  f.options.apiClient.getProjectionPolicyHistoryPages = projectionHistoryPages([
    directory,
    admin,
  ]).getProjectionPolicyHistoryPages;
  const runtime = withPrincipalPolicies(
    createShareTestRuntime({
      apiClient: f.options.apiClient,
      author,
      execSql: f.options.execSql,
      logs: [],
      resolveTrustedUserIdentity: resolveUser,
    }),
    async <T>(
      work: (input: {
        protection: typeof f.options.protection;
        stillCurrent: () => boolean;
      }) => Promise<T>,
    ) => work({ protection: f.options.protection, stillCurrent: () => true }),
  );
  return {
    ...f,
    admin,
    author,
    containerId,
    projection,
    runtime,
    resolveUser,
    fullReads: () => fullReads,
  };
}
