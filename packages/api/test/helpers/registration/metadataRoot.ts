import {
  deriveOrganizationMetadataContainerSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import {
  createRootContainerArtifacts,
  type RegistrationRootInput,
} from "./rootContainer";
import { rootContainerProjectionFromArtifacts } from "./rootProjection";

async function createIndependentSystemRoot(
  input: RegistrationRootInput,
  systemSlot: string,
  containerId: string = crypto.randomUUID(),
) {
  if (!input.adminGroup || !input.memberGroup)
    throw new Error("Independent system root requires both reserved groups");
  const artifacts = await createRootContainerArtifacts({
    ...input,
    rootContainerId: containerId,
    rootMetadataDocumentId: containerId,
    systemSlot,
  });
  return {
    containerKey: artifacts.containerKey,
    metadataDocumentId: containerId,
    request: artifacts.request,
    projection: rootContainerProjectionFromArtifacts(artifacts),
  };
}

export async function createRegistrationMetadataRoot(
  input: RegistrationRootInput & {
    organizationMetadataContainerId?: string | undefined;
  },
) {
  const { organizationId } = input;
  return createIndependentSystemRoot(
    input,
    await deriveOrganizationMetadataContainerSystemSlot({ organizationId }),
    input.organizationMetadataContainerId,
  );
}

export async function createRegistrationRosterProfileRoot(
  input: RegistrationRootInput & {
    rosterProfileContainerId?: string | undefined;
  },
) {
  return createIndependentSystemRoot(
    input,
    organizationRosterProfileContainerSystemSlot(input.organizationId),
    input.rosterProfileContainerId,
  );
}
