import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signOrganizationReplacementAuthorization,
  verifyOrganizationReplacementAuthorization,
} from "@tearleads/crypto";
import { buildOrganizationProvisioningArtifacts } from "../../../src/workflows/registration/organizationProvisioning";
import { createSyntheticUserEncryptionKeyTarget } from "../data/userEncryptionKeyFixtures";

export async function createReplacementAuthorizationFixture() {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const rootContainerId = crypto.randomUUID();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const artifacts = await buildOrganizationProvisioningArtifacts({
    identityTrustDomain: "https://api.example.test",
    encapsulationKeyPair,
    rootContainerId,
    signingKeyPair,
    userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: encapsulationKeyPair.publicKey,
      userId,
    }),
    userEncryptionKeyPair: encapsulationKeyPair,
    userId,
  });
  const input = {
    ...artifacts,
    replacesOrganizationId: String(crypto.randomUUID()),
    rootContainerId,
    userId,
  };
  const authorization = verifyOrganizationReplacementAuthorization(
    await signOrganizationReplacementAuthorization(input, signingKeyPair),
    signingKeyPair.signingPublicKey,
  );
  return { input, signingKeyPair, authorization };
}
