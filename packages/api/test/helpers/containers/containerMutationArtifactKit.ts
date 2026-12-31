import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  createContainerKeyWrap,
  createSignedAccessEvent,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { createTestContainerKekMaterial } from "./containerKekMaterial";
import { assembleContainerCreateRequest } from "./containerMutationWire";

export async function buildChildCreateRequest(input: {
  readonly root: StoredRootFixture;
  readonly signer: TestUser;
  readonly containerId?: string;
  readonly metadataDocumentId?: string;
  readonly parentPath?: readonly AccessManifestBundleWire[];
  readonly systemSlot?: string | null;
}): Promise<ContainerMutationRequest> {
  const parentBundle = input.root.bundle;
  const parentContainerPath = [...(input.parentPath ?? []), parentBundle];
  const containerId = input.containerId ?? crypto.randomUUID();
  const metadataDocumentId = input.metadataDocumentId ?? crypto.randomUUID();
  const { containerKeyEpochId } = await createTestContainerKekMaterial({
    containerId,
    keyEpoch: 1,
  });

  return assembleContainerCreateRequest({
    buildWraps: (wrapManifestHash) => [
      createContainerKeyWrap({
        containerKeyEpochId,
        parentKekState: input.root.kekState,
        wrapManifestHash,
      }),
    ],
    containerId,
    containerKeyEpochId,
    dependencyManifestHashes: parentContainerPath.map(
      (head) => head.manifestHash,
    ),
    metadataDocumentId,
    parent: parentBundle,
    parentContainerPath,
    parentKekState: input.root.kekState,
    signEvent: (eventInput) =>
      createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
    signer: input.signer,
    ...(input.systemSlot !== undefined ? { systemSlot: input.systemSlot } : {}),
  });
}
