import {
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  KeyingVerificationError,
  makeVerifiedBlobKekTargets,
  type VerifiedBlobKekTargets,
  verifyWriteHeader,
} from "@tearleads/crypto";
import type { BlobKekTargetsResponse } from "@tearleads/validators/response";
import {
  readBlobKekTarget,
  sortBlobTargets,
} from "../../../data/blobs/attachments/readers";
import type { DecryptDocumentAttachmentBlobInput } from "../../../data/blobs/attachments/types";
import {
  readWriteHeader,
  uniqueSortedStrings,
} from "../../../data/documents/shared/readers";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import {
  type DocumentWriterProjectionAuthorization,
  readRecordString,
  type requireProjectionUserKeyResolver,
  resolveArtifactSignerPublicKey,
  writeHeaderSigner,
} from "../../../data/keyingProjectionVerification";
import { resolveAnchoredBlobWriteContainerPaths } from "../hydration/blobWriteAuthorizationAnchor";

type Binding = DecryptDocumentAttachmentBlobInput["binding"];

function assertStringSetEquals(input: {
  readonly actual: readonly string[];
  readonly expected: readonly string[];
  readonly label: string;
}): void {
  const actual = uniqueSortedStrings(input.actual);
  const expected = uniqueSortedStrings(input.expected);
  if (
    actual.length !== expected.length ||
    actual.some((value, index) => value !== expected[index])
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `${input.label} is inconsistent`,
    );
  }
}

function attachmentBindingDocumentId(binding: Binding): string {
  if (!binding.bindingEvent) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment binding lacks a signed event",
    );
  }
  return readRecordString(
    readCanonicalRecord(
      binding.bindingEvent.body,
      "Attachment binding event body",
    ),
    "documentId",
    "Attachment binding event body",
  );
}

async function verifiedBlobKekTargetsForBinding(input: {
  readonly binding: Binding;
  readonly requireBindingMembership: boolean;
  readonly projection: BlobKekTargetsResponse | undefined;
}): Promise<VerifiedBlobKekTargets> {
  const { binding, projection } = input;
  if (!projection) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment binding lacks blob KEK verification material",
    );
  }
  const targets = sortBlobTargets(
    projection.targets.map((target, index) =>
      readBlobKekTarget(target, `Attachment blob KEK target[${index}]`),
    ),
  );
  const targetHash = await computeBlobContentKeyTargetHash(targets);
  if (
    targetHash !== projection.blobKeyTargetHash ||
    projection.blobId !== binding.blobId
  ) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Attachment blob KEK target hash is inconsistent",
    );
  }
  if (
    input.requireBindingMembership &&
    (!projection.activeBindingIds.includes(binding.bindingId) ||
      !targets.some(
        (target) =>
          target.bindingId === binding.bindingId &&
          target.documentId === attachmentBindingDocumentId(binding),
      ))
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment binding is absent from blob KEK targets",
    );
  }
  assertStringSetEquals({
    actual: projection.linkedContainerManifestHashes,
    expected: targets.map((target) => target.containerManifestHash),
    label: "Attachment blob container manifests",
  });
  assertStringSetEquals({
    actual: projection.linkedContainerKeyEpochIds,
    expected: targets.map((target) => target.containerKeyEpochId),
    label: "Attachment blob container KEKs",
  });
  const accessManifestHash = await computeBlobAccessManifestHash({
    version: 1,
    blobId: projection.blobId,
    organizationId: projection.organizationId,
    activeBindingIds: projection.activeBindingIds,
    documentManifestHashes: projection.documentManifestHashes,
    linkedContainerManifestHashes: projection.linkedContainerManifestHashes,
    linkedContainerKeyEpochIds: projection.linkedContainerKeyEpochIds,
    blobKeyTargetHash: projection.blobKeyTargetHash,
  });
  if (accessManifestHash !== projection.blobAccessManifestHash) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Attachment blob access manifest hash is inconsistent",
    );
  }
  return makeVerifiedBlobKekTargets({ ...projection, targets });
}

/**
 * The listing omits the write's target set when its hash equals the current
 * set's, so refill it from `blobKekTargets`; verification re-hashes it against
 * the write authorization and the signed header. Any other omission fails.
 */
function writeAuthorizationWithTargets(
  binding: Binding,
): BlobKekTargetsResponse | undefined {
  const { blobKekTargets, writeAuthorization } = binding;
  if (!writeAuthorization) return undefined;
  if (writeAuthorization.targets) {
    return { ...writeAuthorization, targets: writeAuthorization.targets };
  }
  if (
    !blobKekTargets ||
    writeAuthorization.blobKeyTargetHash !== blobKekTargets.blobKeyTargetHash
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write authorization lacks its targets",
    );
  }
  return { ...writeAuthorization, targets: blobKekTargets.targets };
}

/**
 * Verifies a binding's signed write header and anchored write authorization,
 * returning the cryptographically committed target set without requiring
 * encrypted bytes.
 */
export async function verifyBlobWriteHeaderTargets(input: {
  readonly authorization: DocumentWriterProjectionAuthorization | undefined;
  readonly binding: Binding;
  readonly documentId: string;
  readonly organizationId: string;
  readonly resolveProjectionUserKey: ReturnType<
    typeof requireProjectionUserKeyResolver
  >;
}) {
  if (!input.authorization || !input.binding.writeHeader) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob lacks verified write authority",
    );
  }
  const header = readWriteHeader(
    input.binding.writeHeader,
    "Attachment blob write header",
  );
  if (
    header.contentKeyEpoch !== input.binding.contentKeyBundle.contentKeyEpoch
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write header epoch does not match content-key bundle",
    );
  }
  const writerPublicKey = await resolveArtifactSignerPublicKey(
    input.resolveProjectionUserKey,
    writeHeaderSigner(header),
  );
  if (!writerPublicKey) {
    throw new Error("Attachment blob writer identity is unavailable");
  }
  await verifiedBlobKekTargetsForBinding({
    binding: input.binding,
    projection: input.binding.blobKekTargets,
    requireBindingMembership: true,
  });
  const blobKekTargets = await verifiedBlobKekTargetsForBinding({
    binding: input.binding,
    projection: writeAuthorizationWithTargets(input.binding),
    // The signed binding proves which slot exposes the blob now. Writer
    // authorization describes the older target set committed when the bytes
    // were written, so a later valid binding need not appear in that set.
    requireBindingMembership: false,
  });
  const verified = await verifyWriteHeader({
    authorizationMembership: "referenced",
    blobAuthorization: {
      authorizingContainerPaths: resolveAnchoredBlobWriteContainerPaths({
        authorization: input.authorization,
        blobKekTargets,
        dependencyManifestHashes: header.dependencyManifestHashes,
        documentId: input.documentId,
        organizationId: input.organizationId,
      }),
      blobKekTargets,
      principalPolicies: input.authorization.principalPolicies,
    },
    expectedAccessManifestHash: blobKekTargets.blobAccessManifestHash,
    expectedObject: {
      objectKind: "blob",
      objectId: input.binding.blobId,
      organizationId: input.organizationId,
    },
    expectedTargetHash: blobKekTargets.blobKeyTargetHash,
    header,
    writerPublicKey,
  });
  if (!verified.ok) {
    throw verified.error;
  }
  return { blobKekTargets, header };
}
