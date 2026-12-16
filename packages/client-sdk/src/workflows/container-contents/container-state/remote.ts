import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { ProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";

import {
  createRemoteContainerWithMetadataDocument,
  type RemoteContainerCreateResult,
} from "./create/createWithMetadata";
import type { ContainerWorkflowRuntime } from "./types";

export async function createRemoteContainer(input: {
  systemSlot?: ContainerSystemSlot | null | undefined;
  containerId: string;
  metadataSeedUpdate?: Parameters<
    typeof createRemoteContainerWithMetadataDocument
  >[0]["metadataSeedUpdate"];
  onFailure?: Parameters<
    typeof createRemoteContainerWithMetadataDocument
  >[0]["onFailure"];
  parentContainerId: string;
  parentProjection?: ContainerWriterProjectionResponse | undefined;
  policyOperation?: Parameters<
    typeof createRemoteContainerWithMetadataDocument
  >[0]["policyOperation"];
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  runtime: ContainerWorkflowRuntime;
  stillCurrent?: (() => boolean) | undefined;
}): Promise<RemoteContainerCreateResult> {
  return createRemoteContainerWithMetadataDocument(input);
}
