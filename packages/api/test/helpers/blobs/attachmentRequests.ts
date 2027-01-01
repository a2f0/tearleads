import {
  type AttachmentBindAccessEventBody,
  type AttachmentDetachAccessEventBody,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  deriveBlobKekTargets,
  type KeyingCanonicalJson,
  signWriteHeader,
  type VerifiedAttachmentBinding,
  type VerifiedBlobKekTargets,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  type VerifiedDocumentLinkSetManifest,
  type VerifiedPrincipalPolicy,
  verifyAttachmentBindingEvent,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import { committedDocumentVersionVector } from "../documents/committedDocumentVersion";
import { createSignedAccessEvent } from "../keyingWriterProjectionCore";
import { fixtureBlobMetadataHash } from "./blobEnvelope";

/** Who changes a document's attachments, and what lets them write it. */
interface AttachmentAuthority {
  readonly documentManifest: VerifiedDocumentLinkSetManifest;
  readonly owner: TestUser;
  /** The container paths that authorize the owner, each root first. */
  readonly paths: readonly (readonly VerifiedContainerAccessManifest[])[];
}

function pathHashes({ paths }: AttachmentAuthority): string[] {
  return paths.flatMap((path) => path.map((head) => head.manifestHash));
}

async function signAttachmentRequest<
  Body extends AttachmentBindAccessEventBody | AttachmentDetachAccessEventBody,
>(authority: AttachmentAuthority, body: Body) {
  const { documentManifest, owner, paths } = authority;
  const { event } = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      ...new Set([documentManifest.manifestHash, ...pathHashes(authority)]),
    ],
    objectId: body.blobId,
    objectKind: "blob",
    organizationId: documentManifest.state.organizationId,
    previousManifestHash: null,
    signer: owner,
  });
  return {
    event,
    request: {
      authorizingContainerPathRefs: paths.map((path) =>
        path.map((head) => ({
          containerId: head.state.containerId,
          manifestHash: head.manifestHash,
        })),
      ),
      body,
      documentVersionVector: await committedDocumentVersionVector(
        documentManifest.state.documentId,
      ),
      event: event as unknown as Record<string, unknown>,
    },
  };
}

async function signBlobWriteHeader(
  authority: AttachmentAuthority,
  input: {
    readonly blobId: string;
    readonly contentKeyEpoch: number;
    readonly sha256: string;
    readonly targets: VerifiedBlobKekTargets;
  },
) {
  const { blobId, contentKeyEpoch, targets } = input;
  const { owner } = authority;
  const nonceDomain = {
    version: 1 as const,
    organizationId: targets.organizationId,
    objectKind: "blob" as const,
    objectId: blobId,
    contentKeyEpoch,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: blobId,
  };
  return signWriteHeader(
    {
      ...nonceDomain,
      dependencyManifestHashes: [...new Set(pathHashes(authority))].sort(),
      accessManifestHash: targets.blobAccessManifestHash,
      targetHash: targets.blobKeyTargetHash,
      nonceDomainHash: await computeContentRecordNonceDomainHash(nonceDomain),
      metadataHash: await fixtureBlobMetadataHash(blobId, 32, contentKeyEpoch),
      ciphertextHash: input.sha256,
      writerUserId: owner.userId,
      writerDeviceId: "test-device",
      writerKeyFingerprint: owner.fingerprint,
      signedAt: "2026-08-22T12:00:00.000Z",
    },
    owner.signing.signingPrivateKey,
  );
}

/** Signs the bind of a blob to a document's slot, with its content-key bundle. */
export async function signBindRequest(
  input: AttachmentAuthority & {
    readonly activeBindings?: readonly VerifiedAttachmentBinding[] | undefined;
    readonly bindingId?: string | undefined;
    readonly blobId: string;
    readonly containerKekStates: readonly VerifiedContainerKekState[];
    readonly contentKeyEpoch?: number | undefined;
    /** The documents the blob is bound to, when more than this one. */
    readonly documentManifests?:
      | readonly VerifiedDocumentLinkSetManifest[]
      | undefined;
    readonly expectedBindingId: string | null;
    readonly linkedContainerManifests: readonly VerifiedContainerAccessManifest[];
    readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
    readonly slotId: string;
    readonly stagedBlob?:
      | { readonly sha256: string; readonly stageId: string }
      | undefined;
  },
): Promise<{
  readonly binding: VerifiedAttachmentBinding;
  readonly request: BlobAttachmentBindRequest;
  readonly targets: VerifiedBlobKekTargets;
}> {
  const { blobId, documentManifest, expectedBindingId, stagedBlob } = input;
  const body: AttachmentBindAccessEventBody = {
    bindingId: input.bindingId ?? crypto.randomUUID(),
    blobId,
    documentId: documentManifest.state.documentId,
    documentManifestHash: documentManifest.manifestHash,
    eventType: "attachment.bind",
    expectedBindingId,
    slotId: input.slotId,
  };
  const { event, request } = await signAttachmentRequest(input, body);
  const binding = await verifyAttachmentBindingEvent({
    authorizingContainerPaths: input.paths,
    body: body as unknown as KeyingCanonicalJson,
    documentManifest,
    event,
    expectedPreviousBindingId: expectedBindingId,
    principalPolicies: input.principalPolicies,
    signerPublicKey: input.owner.signing.signingPublicKey,
  });
  if (!binding.ok) throw binding.error;
  const targets = await deriveBlobKekTargets({
    activeBindings: [...(input.activeBindings ?? []), binding.value],
    blobId,
    containerKekStates: input.containerKekStates,
    documentManifests: input.documentManifests ?? [documentManifest],
    linkedContainerManifests: input.linkedContainerManifests,
  });
  if (!targets.ok) throw targets.error;

  const contentKeyEpoch = input.contentKeyEpoch ?? 1;
  return {
    binding: binding.value,
    request: {
      ...request,
      contentKeyBundle: {
        contentKeyEpoch,
        targetHash: targets.value.blobKeyTargetHash,
        targets: targets.value.targets.map((target) => ({
          ...target,
          ...contentKeyEnvelopeFixture(
            "Blob",
            `wrapped:${target.bindingId}:${target.containerId}`,
          ),
        })),
      },
      ...(stagedBlob
        ? {
            stagedBlob: {
              stageId: stagedBlob.stageId,
              writeHeader: (await signBlobWriteHeader(input, {
                blobId,
                contentKeyEpoch,
                sha256: stagedBlob.sha256,
                targets: targets.value,
              })) as unknown as Record<string, unknown>,
            },
          }
        : {}),
    },
    targets: targets.value,
  };
}

/** Signs the detach of `binding` from its document. */
export async function signDetachRequest(
  input: AttachmentAuthority & { readonly binding: VerifiedAttachmentBinding },
): Promise<BlobAttachmentDetachRequest> {
  const { binding, documentManifest } = input;
  const { request } = await signAttachmentRequest(input, {
    bindingId: binding.bindingId,
    blobId: binding.blobId,
    documentId: binding.documentId,
    documentManifestHash: documentManifest.manifestHash,
    eventType: "attachment.detach",
    slotId: binding.slotId,
  });
  return request;
}
