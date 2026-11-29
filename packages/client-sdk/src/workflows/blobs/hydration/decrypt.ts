import {
  blobContentMetadataHash,
  bytesToHex,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeContentRecordNonceDomainHash,
  KeyingVerificationError,
  makeVerifiedBlobKekTargets,
  verifyWriteHeader,
} from "@tearleads/crypto";
import type { BlobKekTargetsResponse } from "@tearleads/validators/response";
import { deriveBlobContentRecordKey } from "../../../data/blobs/attachments/crypto";
import { unwrapBlobContentKey } from "../../../data/blobs/attachments/projection";
import {
  parseBlobEncryptedBytes,
  readBlobKekTarget,
  readDocumentManifestIdentity,
  sortBlobTargets,
} from "../../../data/blobs/attachments/readers";
import { assertBlobContentKeyBundleTargetHash } from "../../../data/blobs/attachments/responses";
import type {
  BlobEncryptedBytesHeader,
  DecryptDocumentAttachmentBlobInput,
} from "../../../data/blobs/attachments/types";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { importContentKeyMaterial } from "../../../data/documents/shared/contentRecordKeys";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  asWebCryptoBytes,
  readWriteHeader,
  uniqueSortedStrings,
} from "../../../data/documents/shared/readers";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import {
  readRecordString,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";

import { assertAttachmentBindingVerified } from "../verification/attachmentBindingVerification";
import { assertBlobWrapScopeVerified } from "../verification/verifiedWrapScope";
import { decryptBlobChunks } from "./blobChunkDecryption";
import { resolveAnchoredBlobWriteContainerPaths } from "./blobWriteAuthorizationAnchor";

async function assertBlobEncryptionMetadata(input: {
  readonly contentKeyBundle: DecryptDocumentAttachmentBlobInput["binding"]["contentKeyBundle"];
  readonly encrypted: BlobEncryptedBytesHeader;
  readonly expectedBlobId: string;
  readonly organizationId: string;
}): Promise<void> {
  const { contentKeyBundle, encrypted, expectedBlobId, organizationId } = input;
  if (
    encrypted.blobId !== expectedBlobId ||
    encrypted.contentRecordId !== expectedBlobId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Blob encrypted bytes blob id mismatch",
    );
  }
  if (
    encrypted.contentKeyEpoch !== contentKeyBundle.contentKeyEpoch ||
    contentKeyBundle.blobId !== expectedBlobId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Blob encrypted bytes content-key bundle mismatch",
    );
  }
  await assertBlobContentKeyBundleTargetHash(contentKeyBundle);

  const expectedNonceDomainHash = await computeContentRecordNonceDomainHash({
    version: 1,
    organizationId,
    objectKind: "blob",
    objectId: expectedBlobId,
    contentKeyEpoch: encrypted.contentKeyEpoch,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: encrypted.contentRecordId,
  });
  if (encrypted.nonceDomainHash !== expectedNonceDomainHash) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Blob encrypted bytes nonce domain mismatch",
    );
  }
  const expectedMetadataHash = await blobContentMetadataHash({
    blobId: expectedBlobId,
    byteLength: encrypted.byteLength,
    chunkCount: encrypted.chunkCount,
    chunkSize: encrypted.chunkSize,
    contentKeyEpoch: encrypted.contentKeyEpoch,
  });
  if (encrypted.metadataHash !== expectedMetadataHash) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Blob encrypted bytes metadata hash mismatch",
    );
  }
}

export type AttachmentBlobDecryptionInput = Omit<
  DecryptDocumentAttachmentBlobInput,
  "encryptedBytes"
> & {
  encrypted: BlobEncryptedBytesHeader;
};

/** Verifies metadata and authority; the caller must still authenticate ciphertext. */
export async function prepareDocumentAttachmentBlobDecryption({
  binding,
  encrypted,
  expectedDocumentId,
  expectedSlotId,
  execSql,
  resolveProjectionUserKey,
  targetSecretKey,
  stillCurrent,
  warmReferencedPrincipalPolicies,
  writerProjection,
}: AttachmentBlobDecryptionInput): Promise<{
  contentKey: Uint8Array;
  recordKey: CryptoKey;
  organizationId: string;
}> {
  const requiredResolveProjectionUserKey = requireProjectionUserKeyResolver(
    resolveProjectionUserKey,
    "Document attachment blob decrypt",
  );
  const verificationOptions = projectionVerificationOptions({
    execSql,
    stillCurrent,
    warmReferencedPrincipalPolicies,
    resolveProjectionUserKey: requiredResolveProjectionUserKey,
  });
  let documentAuthorization: DocumentWriterProjectionAuthorization | undefined;
  await assertDocumentWriterProjectionConsistent(writerProjection, {
    allowStaleContentKeyBundle: true,
    execSql,
    onVerifiedAuthorization: (authorization) => {
      documentAuthorization = authorization;
    },
    ...verificationOptions,
  });
  const { documentId, organizationId } =
    readDocumentManifestIdentity(writerProjection);
  await assertBlobEncryptionMetadata({
    contentKeyBundle: binding.contentKeyBundle,
    encrypted,
    expectedBlobId: binding.blobId,
    organizationId,
  });
  await assertAttachmentBindingVerified({
    authorization: documentAuthorization,
    binding,
    expectedDocumentId,
    expectedSlotId,
    resolveProjectionUserKey: requiredResolveProjectionUserKey,
  });
  const verifiedWriteTargets = await assertBlobWriteHeaderVerified({
    authorization: documentAuthorization,
    binding,
    documentId,
    encrypted,
    organizationId,
    resolveProjectionUserKey: requiredResolveProjectionUserKey,
  });

  if (!documentAuthorization)
    throw new Error("Blob document authorization is unavailable");
  assertBlobWrapScopeVerified({
    authorization: documentAuthorization,
    binding,
    documentId,
    verifiedWriteTargets,
    writerProjection,
  });
  const contentKey = await unwrapBlobContentKey({
    blobId: binding.blobId,
    contentKeyBundle: binding.contentKeyBundle,
    documentId,
    encrypted,
    execSql,
    expectedBindingId: binding.bindingId,
    secretKey: targetSecretKey,
    ...verificationOptions,
    writerProjection,
  });
  const contentKeyMaterial = await importContentKeyMaterial(contentKey);
  const recordKey = await deriveBlobContentRecordKey({
    blobId: binding.blobId,
    contentKeyEpoch: encrypted.contentKeyEpoch,
    contentKeyMaterial,
    contentRecordId: encrypted.contentRecordId,
    organizationId,
    usage: "decrypt",
  });
  return { contentKey, recordKey, organizationId };
}

async function decryptDocumentAttachmentBlobWithKey(
  input: DecryptDocumentAttachmentBlobInput,
): Promise<{ bytes: BlobBytes; contentKey: Uint8Array }> {
  const encrypted = parseBlobEncryptedBytes(input.encryptedBytes);
  const context = await prepareDocumentAttachmentBlobDecryption({
    ...input,
    encrypted,
  });
  const header = readWriteHeader(
    input.binding.writeHeader,
    "Attachment blob write header",
  );
  const ciphertextHash = bytesToHex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        asWebCryptoBytes(input.encryptedBytes),
      ),
    ),
  );
  if (header.ciphertextHash !== ciphertextHash)
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Attachment blob write header does not match ciphertext",
    );
  const bytes = await decryptBlobChunks({
    ...context,
    encrypted,
    expectedBlobId: input.binding.blobId,
  });
  return { bytes, contentKey: context.contentKey };
}

export async function decryptDocumentAttachmentBlob(
  input: DecryptDocumentAttachmentBlobInput,
): Promise<BlobBytes> {
  return (await decryptDocumentAttachmentBlobWithKey(input)).bytes;
}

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

async function verifiedBlobKekTargetsForBinding(input: {
  readonly binding: DecryptDocumentAttachmentBlobInput["binding"];
  readonly requireBindingMembership: boolean;
  readonly projection: BlobKekTargetsResponse | undefined;
}) {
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

function attachmentBindingDocumentId(
  binding: DecryptDocumentAttachmentBlobInput["binding"],
): string {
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

/**
 * The listing omits the write's target set when its hash equals the current
 * set's, so refill it from `blobKekTargets`; verification re-hashes it against
 * the write authorization and the signed header. Any other omission fails.
 */
function writeAuthorizationWithTargets(
  binding: DecryptDocumentAttachmentBlobInput["binding"],
): BlobKekTargetsResponse | undefined {
  const { blobKekTargets, writeAuthorization } = binding;
  if (!writeAuthorization) return undefined;
  if (writeAuthorization.targets)
    return { ...writeAuthorization, targets: writeAuthorization.targets };
  if (
    !blobKekTargets ||
    writeAuthorization.blobKeyTargetHash !== blobKekTargets.blobKeyTargetHash
  )
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write authorization lacks its targets",
    );
  return { ...writeAuthorization, targets: blobKekTargets.targets };
}

/**
 * Verifies a binding's signed write header and anchored write authorization,
 * returning the cryptographically committed target set without requiring
 * encrypted bytes.
 */
export async function verifyBlobWriteHeaderTargets(input: {
  readonly authorization: DocumentWriterProjectionAuthorization | undefined;
  readonly binding: DecryptDocumentAttachmentBlobInput["binding"];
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
  const writer = await input.resolveProjectionUserKey(header.writerUserId);
  if (!writer) {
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
    writerPublicKey: writer.signingPublicKey,
  });
  if (!verified.ok) {
    throw verified.error;
  }
  return { blobKekTargets, header };
}

async function assertBlobWriteHeaderVerified(input: {
  readonly authorization: DocumentWriterProjectionAuthorization | undefined;
  readonly binding: DecryptDocumentAttachmentBlobInput["binding"];
  readonly documentId: string;
  readonly encrypted: BlobEncryptedBytesHeader;
  readonly organizationId: string;
  readonly resolveProjectionUserKey: ReturnType<
    typeof requireProjectionUserKeyResolver
  >;
}) {
  const { blobKekTargets, header } = await verifyBlobWriteHeaderTargets(input);
  if (
    header.metadataHash !== input.encrypted.metadataHash ||
    header.contentKeyEpoch !== input.encrypted.contentKeyEpoch ||
    header.contentRecordId !== input.encrypted.contentRecordId ||
    header.nonceDomainHash !== input.encrypted.nonceDomainHash
  ) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Attachment blob write header does not match ciphertext",
    );
  }
  return blobKekTargets;
}
