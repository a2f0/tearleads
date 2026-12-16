import { buildInitialGroupPolicyRequest as buildGroup } from "../../../src/data/principals/principalPolicyRequest";
import { createSyntheticUserEncryptionKeyTarget } from "./userEncryptionKeyFixtures";

export function testGroupMetadataKey(organizationId = "organization-1") {
  return {
    organizationId,
    containerId: "test-metadata-container",
    containerKeyEpochId: "test-metadata-epoch",
    keyMaterial: new Uint8Array(32).fill(7),
  };
}

export async function buildInitialGroupPolicyRequest(
  input: Parameters<typeof buildGroup>[0],
) {
  const creatorUserEncryptionKey =
    input.creatorUserEncryptionKey ??
    (input.includeSignerAsAdmin !== false && input.creatorEncapsulationKeyPair
      ? await createSyntheticUserEncryptionKeyTarget({
          publicKey: input.creatorEncapsulationKeyPair.publicKey,
          userId: input.signerUserId,
        })
      : undefined);
  return buildGroup({
    ...input,
    ...(creatorUserEncryptionKey ? { creatorUserEncryptionKey } : {}),
    ...(input.name === "Admins"
      ? { builtinRole: "admins" as const }
      : input.name === "Members"
        ? { builtinRole: "members" as const }
        : {}),
    metadataKey: input.metadataKey ?? testGroupMetadataKey(),
  });
}
