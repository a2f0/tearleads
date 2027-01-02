import { expect } from "bun:test";
import type {
  VerifiedAttachmentBinding,
  VerifiedContainerKekState,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  bindBlobAttachmentOperation,
  initiateMultipartBlobStageOperation,
  listDocumentAttachmentsOperation,
} from "@tearleads/validators/operation";
import type {
  AccessManifestBundleWire,
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { routeApp } from "../../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../../src/services/runtime";
import { sha256Hex } from "../../../src/utils/sha256";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "../containers/containerMutationRotations";
import { postJson } from "../containers/postJson";
import { fetchDocumentProjection } from "../documents/pureApiDocumentOps";
import { signBindRequest, signDetachRequest } from "./attachmentRequests";
import { createBlobEnvelopeFixture } from "./blobEnvelope";
import { uploadSignedPart } from "./blobObjectStore";
import { firstPartOf } from "./blobStageParts";

interface StagedRouteBlob {
  readonly blobId: string;
  readonly sha256: string;
  readonly stageId: string;
}

async function requireOk(response: Response): Promise<Response> {
  if (response.status !== 200) {
    expect(response.status, await response.text()).toBe(200);
  }
  return response;
}

async function requireGet(user: TestUser, path: string): Promise<Response> {
  const headers = { Authorization: `Bearer ${user.token}` };
  return requireOk(await routeApp.request(path, { headers }));
}

/** Uploads an encrypted blob as a client does: a stage, then its only part. */
export async function stageRouteBlob(input: {
  readonly organizationId: string;
  readonly owner: TestUser;
}): Promise<StagedRouteBlob> {
  const blobId = crypto.randomUUID();
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    contentKeyEpoch: 1,
    organizationId: input.organizationId,
  });
  const sha256 = sha256Hex(bytes);
  const initiated = await requireOk(
    await postJson({
      path: "/blobs/stages/multipart",
      request: {
        byteLength: bytes.byteLength,
        firstParts: firstPartOf(bytes),
        organizationId: input.organizationId,
        sha256,
      },
      token: input.owner.token,
    }),
  );
  const { partUploads, stageId } =
    initiateMultipartBlobStageOperation.responses[200].parse(
      await initiated.json(),
    );
  const [firstPart] = partUploads;
  if (!firstPart) throw new Error("Expected first multipart upload part");
  const { blobObjectStore } = getDefaultApiServiceRuntime();
  await uploadSignedPart(blobObjectStore, firstPart.source.url, bytes);
  return { blobId, sha256, stageId };
}

/** Binds a staged blob to a slot of the document that `projection` serves. */
export async function bindRouteBlob(input: {
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
  readonly slotId: string;
  readonly staged: StagedRouteBlob;
}) {
  const { blobId } = input.staged;
  const signed = await buildBindFromProjection({
    ...input,
    blobId,
    stagedBlob: input.staged,
  });
  const response = await requireOk(
    await postJson({
      path: `/blobs/${blobId}/attachment-bindings`,
      request: signed.request,
      token: input.owner.token,
    }),
  );
  const bound = bindBlobAttachmentOperation.responses[200].parse(
    await response.json(),
  );
  return { ...signed, bound };
}

/** Requires that `user` can download the blob, and gets the bytes of `sha256`. */
export async function expectDownloadedBlobSha256(
  user: TestUser,
  { blobId, sha256 }: StagedRouteBlob,
): Promise<void> {
  const response = await requireGet(user, `/blobs/${blobId}/bytes`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect(sha256Hex(bytes)).toBe(sha256);
}

/** The attachment of a document that has one, as the API lists it for `user`. */
export async function fetchOnlyAttachment(user: TestUser, documentId: string) {
  const response = await requireGet(
    user,
    `/documents/${documentId}/attachments`,
  );
  const { attachments } = listDocumentAttachmentsOperation.responses[200].parse(
    await response.json(),
  );
  const [attachment] = attachments;
  if (!attachment || attachments.length > 1)
    throw new Error(`Expected one attachment, got ${attachments.length}`);
  return attachment;
}

export async function loadProjectionAndAttachment(
  user: TestUser,
  documentId: string,
) {
  const projection = await fetchDocumentProjection(user, documentId);
  return { binding: await fetchOnlyAttachment(user, documentId), projection };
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
