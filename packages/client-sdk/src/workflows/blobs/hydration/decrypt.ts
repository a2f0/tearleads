import {
  blobContentMetadataHash,
  bytesToHex,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { deriveBlobContentRecordKey } from "../../../data/blobs/attachments/crypto";
import { unwrapBlobContentKey } from "../../../data/blobs/attachments/projection";
import {
  parseBlobEncryptedBytes,
  readDocumentManifestIdentity,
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
} from "../../../data/documents/shared/readers";
import {
  type DocumentWriterProjectionAuthorization,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";

import { assertAttachmentBindingVerified } from "../verification/attachmentBindingVerification";
import { verifyBlobWriteHeaderTargets } from "../verification/blobWriteHeaderVerification";
import { assertBlobWrapScopeVerified } from "../verification/verifiedWrapScope";
import { decryptBlobChunks } from "./blobChunkDecryption";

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
