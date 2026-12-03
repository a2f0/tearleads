import { decryptGroupMetadata, readGroupMetadata } from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  buildInitialGroupPolicyRequest as buildGroup,
  groupPolicyNameMismatch as mismatch,
  readGroupPolicyPayloadName as readName,
} from "../../../src/data/principals/principalPolicyRequest";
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

export async function readTestGroupName(
  bundle: Pick<
    PrincipalPolicyBundleResponse,
    "currentState" | "currentPayload"
  >,
): Promise<string> {
  const metadata = readGroupMetadata(bundle.currentPayload.ciphertext);
  if ("role" in metadata)
    return metadata.role === "admins" ? "Admins" : "Members";
  return decryptGroupMetadata({
    key: { ...metadata, keyMaterial: testGroupMetadataKey().keyMaterial },
    groupId: bundle.currentState.principalId,
    payload: bundle.currentPayload.ciphertext,
  });
}
export const testGroupMetadataAccess = (organizationId: string) => ({
  readName: readTestGroupName,
  loadEncryptionKey: async () => testGroupMetadataKey(organizationId),
});
export const readGroupPolicyPayloadName = (
  bundle: Pick<
    PrincipalPolicyBundleResponse,
    "currentState" | "currentPayload"
  >,
) => readName(bundle, readTestGroupName);
export const groupPolicyNameMismatch = (
  bundle: Pick<
    PrincipalPolicyBundleResponse,
    "currentState" | "currentPayload"
  >,
  expectedName: string,
) => mismatch(bundle, expectedName, readTestGroupName);
