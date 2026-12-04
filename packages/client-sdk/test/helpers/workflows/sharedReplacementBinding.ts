import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signOrganizationReplacementAuthorization,
  toFingerprint,
} from "@tearleads/crypto";
import { rememberOrganizationFounder } from "../../../src/data/persistence/organizationFounderPersistence";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import type { assertPermittedDestinationBinding } from "../../../src/workflows/container-contents/remoteHydration/destination/replacementBinding";
import { buildOrganizationProvisioningArtifacts } from "../../../src/workflows/registration/organizationProvisioning";
import { policySnapshot } from "../data/organizationPolicyHistory";
import { organizationPolicyBundleFromInitialRequest } from "../data/principalPolicyFixtures";
import { verifyPrincipalPolicySnapshots } from "../data/principalPolicySnapshotVerification";
import { createTestTrustedUserIdentityResolver } from "../data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../data/userEncryptionKeyFixtures";

export async function sharedReplacementBindingFixture(execSql: ExecSql) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const rootContainerId = crypto.randomUUID();
  const userEncryptionKey = await createSyntheticUserEncryptionKeyTarget({
    publicKey: encapsulationKeyPair.publicKey,
    userId,
  });
  const provision = (root: string) =>
    buildOrganizationProvisioningArtifacts({
      identityTrustDomain: "https://api.example.test",
      signingKeyPair,
      encapsulationKeyPair,
      userEncryptionKey,
      userEncryptionKeyPair: encapsulationKeyPair,
      userId,
      rootContainerId: root,
    });
  const old = await provision(crypto.randomUUID());
  const replacement = await provision(rootContainerId);
  const proof = await signOrganizationReplacementAuthorization(
    {
      ...replacement,
      replacesOrganizationId: old.organizationId,
      userId,
      rootContainerId,
    },
    signingKeyPair,
  );
  const resolveTrustedUserIdentity = createTestTrustedUserIdentityResolver({
    userId,
    signingKeyFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
    signingPublicKey: signingKeyPair.signingPublicKey,
    encapsulationPublicKey: encapsulationKeyPair.publicKey,
  });
  const snapshots = await Promise.all(
    [old, replacement].map(async (artifacts) =>
      policySnapshot(
        await organizationPolicyBundleFromInitialRequest(
          artifacts.organizationId,
          artifacts.initialOrganizationPolicy,
        ),
      ),
    ),
  );
  const policies = await verifyPrincipalPolicySnapshots({
    snapshots,
    resolveUserKey: resolveTrustedUserIdentity,
  });
  for (const organization of policies)
    await rememberOrganizationFounder({ execSql, organization });
  const input: Parameters<typeof assertPermittedDestinationBinding>[0] = {
    heldBinding: {
      organizationId: old.organizationId,
      metadataDocumentId: "held-metadata",
    },
    listed: {
      id: crypto.randomUUID(),
      organizationId: replacement.organizationId,
    },
    role: {
      createSignerUserId: userId,
      metadataDocumentId: "replacement-metadata",
      systemSlot: null,
      rootContainerId,
      rootCreateManifestHash: proof.rootManifestHash,
      rootCreateSignerUserId: userId,
      rootMetadataDocumentId: proof.rootMetadataDocumentId,
    },
    runtime: {
      apiClient: {
        getContainerReplacementAuthorizationsResult: async () => ({
          ok: true,
          data: { authorizations: [proof] },
        }),
      },
      auth: { userId: "reshared-member" },
      infra: { execSql },
      resolveTrustedUserIdentity,
    } as unknown as Parameters<
      typeof assertPermittedDestinationBinding
    >[0]["runtime"],
  };
  return {
    input,
    policies,
    proof,
    signingKeyPair,
    encapsulationKeyPair,
    replacement,
    userId,
    rootContainerId,
  };
}
