import type { ApiClient } from "@tearleads/api-client";
import type {
  VerifiedAttachmentBinding,
  VerifiedContainerKekState,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { sha256Hex } from "../../../src/utils/sha256";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "../containers/containerMutationRotations";
import { signBindRequest, signDetachRequest } from "./attachmentRequests";
import { createBlobEnvelopeFixture } from "./blobEnvelope";
import { firstPartOf } from "./blobStageParts";

export interface StagedRouteBlob {
  readonly blobId: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly stageId: string;
}

export async function stageRouteBlob(input: {
  readonly apiClient: ApiClient;
  readonly blobId?: string;
  readonly contentKeyEpoch?: number;
  readonly organizationId: string;
}): Promise<StagedRouteBlob> {
  const blobId = input.blobId ?? crypto.randomUUID();
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    contentKeyEpoch: input.contentKeyEpoch ?? 1,
    organizationId: input.organizationId,
  });
  const sha256 = sha256Hex(bytes);
  const initiated = await input.apiClient.initiateMultipartBlobStage({
    byteLength: bytes.byteLength,
    firstParts: firstPartOf(bytes),
    organizationId: input.organizationId,
    sha256,
  });
  if (!initiated) throw new Error("Expected multipart blob stage initiation");
  const [firstPart] = initiated.partUploads;
  if (!firstPart) throw new Error("Expected first multipart upload part");
  const uploaded = await input.apiClient.uploadMultipartBlobPartBytes(
    initiated.stageId,
    firstPart.partNumber,
    {
      byteLength: bytes.byteLength,
      encryptedBytes: bytes,
      sha256,
      source: firstPart.source,
      uploadId: initiated.uploadId,
    },
  );
  if (!uploaded) throw new Error("Expected multipart blob part upload");
  return { blobId, bytes, sha256, stageId: initiated.stageId };
}

export async function buildBindFromProjection(input: {
  readonly blobId: string;
  readonly contentKeyEpoch?: number;
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
  readonly slotId: string;
  readonly stagedBlob?: { readonly sha256: string; readonly stageId: string };
}): Promise<{
  readonly binding: VerifiedAttachmentBinding;
  readonly request: BlobAttachmentBindRequest;
}> {
  const authority = projectedAuthority(input);
  const paths = input.projection.authorizingContainerPaths;
  return signBindRequest({
    ...authority,
    blobId: input.blobId,
    containerKekStates: paths.map(
      (entry) =>
        tailOf(entry.containerKeks) as unknown as VerifiedContainerKekState,
    ),
    contentKeyEpoch: input.contentKeyEpoch,
    expectedBindingId: null,
    linkedContainerManifests: authority.paths.map(tailOf),
    principalPolicies: await loadPrincipalPoliciesForContainerPaths(
      paths.map(
        (entry) => entry.path as unknown as readonly AccessManifestBundleWire[],
      ),
    ),
    slotId: input.slotId,
    stagedBlob: input.stagedBlob,
  });
}

function tailOf<T>(path: readonly T[]): T {
  const tail = path.at(-1);
  if (!tail) throw new Error("Expected an authorizing container path");
  return tail;
}

/** The document and container paths a served projection gives its writer. */
function projectedAuthority(input: {
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
}) {
  const { authorizingContainerPaths, documentManifest } = input.projection;
  return {
    documentManifest:
      documentManifest as unknown as VerifiedDocumentLinkSetManifest,
    owner: input.owner,
    paths: authorizingContainerPaths.map((entry) =>
      entry.path.map((bundle) =>
        asVerifiedContainerManifest(
          bundle as unknown as AccessManifestBundleWire,
        ),
      ),
    ),
  };
}

export async function buildDetachFromProjection(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
}): Promise<BlobAttachmentDetachRequest> {
  return signDetachRequest({
    ...projectedAuthority(input),
    binding: input.binding,
  });
}
