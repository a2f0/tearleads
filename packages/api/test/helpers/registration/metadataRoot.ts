import {
  deriveOrganizationMetadataContainerSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import type { CreateOrganizationGroupRequest } from "@tearleads/validators/request";
import { createRootContainerArtifacts } from "./rootContainer";
import { rootContainerProjectionFromArtifacts } from "./rootProjection";

async function createIndependentSystemRoot(input: {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  containerId?: string | undefined;
  organizationId: string;
  signingPrivateKey: Uint8Array;
  signerKeyFingerprint: string;
  signerDeviceId: string;
  systemSlot: string;
  userId: string;
  encapsulationPublicKey: Uint8Array;
}) {
  if (!input.adminGroup || !input.memberGroup)
    throw new Error("Independent system root requires both reserved groups");
  const containerId = input.containerId ?? crypto.randomUUID();
  const artifacts = await createRootContainerArtifacts({
    adminGroup: input.adminGroup,
    encapsulationPublicKey: input.encapsulationPublicKey,
    memberGroup: input.memberGroup,
    organizationId: input.organizationId,
    rootContainerId: containerId,
    rootMetadataDocumentId: containerId,
    signerDeviceId: input.signerDeviceId,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signingPrivateKey: input.signingPrivateKey,
    systemSlot: input.systemSlot,
    userId: input.userId,
  });
  return {
    containerKey: artifacts.containerKey,
    metadataDocumentId: containerId,
    request: artifacts.request,
    projection: rootContainerProjectionFromArtifacts(artifacts),
  };
}

export async function createRegistrationMetadataRoot(input: {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  organizationMetadataContainerId?: string | undefined;
  organizationId: string;
  signingPrivateKey: Uint8Array;
  signerKeyFingerprint: string;
  signerDeviceId: string;
  userId: string;
  encapsulationPublicKey: Uint8Array;
}) {
  return createIndependentSystemRoot({
    ...input,
    containerId: input.organizationMetadataContainerId,
    systemSlot: await deriveOrganizationMetadataContainerSystemSlot({
      organizationId: input.organizationId,
    }),
  });
}

export async function createRegistrationRosterProfileRoot(input: {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  rosterProfileContainerId?: string | undefined;
  organizationId: string;
  signingPrivateKey: Uint8Array;
  signerKeyFingerprint: string;
  signerDeviceId: string;
  userId: string;
  encapsulationPublicKey: Uint8Array;
}) {
  return createIndependentSystemRoot({
    ...input,
    containerId: input.rosterProfileContainerId,
    systemSlot: organizationRosterProfileContainerSystemSlot(
      input.organizationId,
    ),
  });
}
