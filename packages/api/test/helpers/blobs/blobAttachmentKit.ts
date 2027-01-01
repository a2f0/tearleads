import type {
  BlobEnvelopeV2Header,
  VerifiedAttachmentBinding,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import {
  bindBlobAttachment,
  detachBlobAttachment,
} from "../../../src/services/blobs/blobMutations";
import type { CreatedDocumentFixture } from "../documents/documentAcknowledgementFixture";
import {
  asVerifiedContainerManifest,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../serviceRuntime";
import { signBindRequest, signDetachRequest } from "./attachmentRequests";
import { stageBlobEnvelopeFixture } from "./stagedBlobEnvelope";

/**
 * The runtime every kit helper stages and binds against. Route-level tests
 * that need the staged bytes visible must mount their route on this runtime:
 * its in-memory blob object store is not shared with the default app.
 */
export const blobAttachmentTestRuntime = createServiceTestRuntime();

function documentManifest(
  document: CreatedDocumentFixture,
): VerifiedDocumentLinkSetManifest {
  return document.accessManifest as unknown as VerifiedDocumentLinkSetManifest;
}

export async function stageBlob(
  owner: TestUser,
  blobId: string,
  options: {
    readonly bytes?: Uint8Array<ArrayBuffer>;
    readonly organizationId?: string;
    readonly contentKeyEpoch?: number;
    readonly overrides?: Partial<BlobEnvelopeV2Header>;
  } = {},
) {
  const staged = await stageBlobEnvelopeFixture(blobAttachmentTestRuntime, {
    blobId,
    owner,
    ...options,
  });
  return { sha256: staged.sha256, stageId: staged.stageId };
}

export async function buildBind(input: {
  readonly activeBindings?: readonly VerifiedAttachmentBinding[];
  readonly blobId: string;
  readonly contentKeyEpoch?: number;
  readonly document: CreatedDocumentFixture;
  readonly documents?: readonly CreatedDocumentFixture[];
  readonly expectedBindingId?: string | null;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly containerPath?: readonly AccessManifestBundleWire[];
  readonly slotId?: string;
  readonly stagedBlob?: Awaited<ReturnType<typeof stageBlob>>;
}): Promise<{
  readonly binding: VerifiedAttachmentBinding;
  readonly request: BlobAttachmentBindRequest;
}> {
  return signBindRequest({
    activeBindings: input.activeBindings,
    blobId: input.blobId,
    containerKekStates: [input.root.kekState],
    contentKeyEpoch: input.contentKeyEpoch,
    documentManifest: documentManifest(input.document),
    documentManifests: input.documents?.map(documentManifest),
    expectedBindingId: input.expectedBindingId ?? null,
    linkedContainerManifests: [asVerifiedContainerManifest(input.root.bundle)],
    owner: input.owner,
    paths: [authorizingPath(input)],
    principalPolicies: input.root.principalPolicies,
    slotId: input.slotId ?? "ownership-regression",
    stagedBlob: input.stagedBlob,
  });
}

/** The path that authorizes the owner: `containerPath`, or the root alone. */
function authorizingPath(input: {
  readonly containerPath?: readonly AccessManifestBundleWire[];
  readonly root: StoredRootFixture;
}) {
  return (input.containerPath ?? [input.root.bundle]).map(
    asVerifiedContainerManifest,
  );
}

export async function buildDetach(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly containerPath?: readonly AccessManifestBundleWire[];
}): Promise<BlobAttachmentDetachRequest> {
  return signDetachRequest({
    binding: input.binding,
    documentManifest: documentManifest(input.document),
    owner: input.owner,
    paths: [authorizingPath(input)],
  });
}

export async function bindForTest(input: {
  readonly blobId: string;
  readonly owner: TestUser;
  readonly request: BlobAttachmentBindRequest;
}): Promise<void> {
  await bindBlobAttachment(blobAttachmentTestRuntime, {
    blobId: input.blobId,
    fingerprint: input.owner.fingerprint,
    request: input.request,
    sessionId: "blob-attachment-test-session",
    userId: input.owner.userId,
  });
}

export async function detachForTest(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly blobId: string;
  readonly owner: TestUser;
  readonly request: BlobAttachmentDetachRequest;
}): Promise<void> {
  await detachBlobAttachment(blobAttachmentTestRuntime, {
    bindingId: input.binding.bindingId,
    blobId: input.blobId,
    fingerprint: input.owner.fingerprint,
    request: input.request,
    sessionId: "blob-attachment-test-session",
    userId: input.owner.userId,
  });
}
