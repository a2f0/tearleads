import type { BlobBytesResponse } from "@tearleads/api-client";
import {
  BLOB_CHUNK_SIZE_BYTES,
  BLOB_ENVELOPE_PREFIX_BYTES,
  bytesToHex,
  computeBlobChunkCount,
  computeBlobEncryptedByteLength,
  MAX_BLOB_ENVELOPE_HEADER_BYTES,
} from "@tearleads/crypto";
import type {
  DocumentWriterProjectionResponse,
  RecoverableBlobAttachmentSummary,
} from "@tearleads/validators/response";
import { attachmentContentSha256 } from "../../../data/blobs/attachmentContentIdentity";
import {
  type BlobAttachmentCollaborators,
  requireEncapsulationSecretKey,
} from "../../../data/blobs/attachments/collaborators";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { runBlobTransfer } from "../../../data/blobs/transferPool";
import type { DocumentAttachment } from "../../../data/documents";
import type {
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../../../data/keyingProjectionVerification";
import { rethrowDatabaseUnavailableError } from "../../../data/keyingProjectionVerification/error";
import {
  nullOnProjectionVerificationCancellation,
  rethrowProjectionVerificationCancelled,
} from "../../../data/keyingProjectionVerification/types";
import { reportKeyingVerificationErrorInCauseChain } from "../../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import { createAttachmentDecryptor } from "../verification/attachmentDecryptor";
import { readAttachmentTransfer } from "./readAttachmentTransfer";

export interface RecoverDetachedDocumentAttachmentBlobsRequest {
  readonly attachments: ReadonlyArray<DocumentAttachment>;
  readonly documentId: string;
  readonly resolveProjectionUserKey: ProjectionUserKeyResolver;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly warmReferencedPrincipalPolicies?:
    | ReferencedPrincipalPolicyWarmer
    | undefined;
}

export interface RecoveredDetachedDocumentAttachmentBlob {
  readonly attachment: DocumentAttachment;
  readonly binding: RecoverableBlobAttachmentSummary;
  readonly bytes: BlobBytes;
}

async function hasExpectedCiphertextSha256(
  blob: BlobBytesResponse,
  encryptedBytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encryptedBytes),
  );
  return bytesToHex(digest) === blob.sha256;
}

function expectedMaxEncryptedBytes(plaintextByteLength: number): number {
  const chunkCount = computeBlobChunkCount(
    plaintextByteLength,
    BLOB_CHUNK_SIZE_BYTES,
  );
  return computeBlobEncryptedByteLength({
    chunkCount,
    headerByteLength:
      BLOB_ENVELOPE_PREFIX_BYTES + MAX_BLOB_ENVELOPE_HEADER_BYTES,
    plaintextByteLength,
  });
}

async function downloadRecoverableEncryptedBytes(input: {
  readonly blobs: BlobAttachmentCollaborators;
  readonly blobId: string;
  readonly documentId: string;
  readonly maxEncryptedBytes: number;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<Uint8Array<ArrayBuffer> | null> {
  const fetchBytes = input.blobs.api.getRecoverableDocumentAttachmentBytes;
  if (!fetchBytes || input.stillCurrent?.() === false) return null;
  return runBlobTransfer(input.blobs.api, async (signal, progress) => {
    if (input.stillCurrent?.() === false) return null;
    const blob = await fetchBytes(input.documentId, input.blobId, {
      ...(input.blobs.api.supportsBoundedAttachmentReads
        ? { maxEncryptedByteLength: input.maxEncryptedBytes }
        : {}),
      signal,
      stillCurrent: input.stillCurrent,
    });
    if (!blob) return null;
    if (blob.byteLength > input.maxEncryptedBytes) {
      void blob.encryptedBytes.cancel().catch(() => {});
      input.blobs.log?.(
        "Documents: skipped recoverable attachment exceeding expected encrypted size.",
      );
      return null;
    }
    const encryptedBytes = await readAttachmentTransfer(
      blob,
      signal,
      progress,
      input.maxEncryptedBytes,
    );
    if (
      encryptedBytes.byteLength !== blob.byteLength ||
      !(await hasExpectedCiphertextSha256(blob, encryptedBytes))
    ) {
      input.blobs.log?.(
        "Documents: skipped recoverable attachment with mismatched ciphertext digest.",
      );
      return null;
    }
    return encryptedBytes;
  });
}

async function tryDecryptRecoverableCandidate(input: {
  readonly attachment: DocumentAttachment;
  readonly binding: RecoverableBlobAttachmentSummary;
  readonly blobs: BlobAttachmentCollaborators;
  readonly decryptAttachment: ReturnType<typeof createAttachmentDecryptor>;
  readonly request: RecoverDetachedDocumentAttachmentBlobsRequest;
  readonly targetSecretKey: UnwrapSecretKey;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<RecoveredDetachedDocumentAttachmentBlob | null> {
  const { attachment, binding, blobs, request } = input;
  const maxEncryptedBytes = expectedMaxEncryptedBytes(attachment.byteLength);
  try {
    const encryptedBytes = await downloadRecoverableEncryptedBytes({
      blobs,
      blobId: binding.blobId,
      documentId: request.documentId,
      maxEncryptedBytes,
      stillCurrent: request.stillCurrent,
    });
    if (!encryptedBytes || request.stillCurrent?.() === false) return null;

    const bytes = await input.decryptAttachment({
      binding,
      encryptedBytes,
      execSql: blobs.execSql,
      expectedDocumentId: request.documentId,
      expectedSlotId: attachment.slotId,
      resolveProjectionUserKey: request.resolveProjectionUserKey,
      stillCurrent: request.stillCurrent,
      targetSecretKey: input.targetSecretKey,
      warmReferencedPrincipalPolicies: request.warmReferencedPrincipalPolicies,
      writerProjection: input.writerProjection,
    });
    if (request.stillCurrent?.() === false) return null;
    if (
      bytes.byteLength !== attachment.byteLength ||
      (await attachmentContentSha256(bytes)) !== attachment.contentSha256
    ) {
      return null;
    }
    return { attachment, binding, bytes };
  } catch (error) {
    rethrowDatabaseUnavailableError(error);
    rethrowProjectionVerificationCancelled(error);
    await reportKeyingVerificationErrorInCauseChain(
      error,
      blobs.reportSecurityIncident,
      {
        objectId: binding.blobId,
        objectKind: "blob",
        operation: "recover_detached_attachment",
      },
    );
    blobs.log?.(
      "Documents: skipped unverified detached attachment candidate during restore.",
    );
    return null;
  }
}

async function recoverSingleAttachment(input: {
  readonly attachment: DocumentAttachment;
  readonly blobs: BlobAttachmentCollaborators;
  readonly candidates: ReadonlyArray<RecoverableBlobAttachmentSummary>;
  readonly decryptAttachment: ReturnType<typeof createAttachmentDecryptor>;
  readonly request: RecoverDetachedDocumentAttachmentBlobsRequest;
  readonly targetSecretKey: UnwrapSecretKey;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<RecoveredDetachedDocumentAttachmentBlob | null> {
  const triedBlobIds = new Set<string>();
  for (const binding of input.candidates) {
    if (input.request.stillCurrent?.() === false) return null;
    if (triedBlobIds.has(binding.blobId)) continue;
    triedBlobIds.add(binding.blobId);
    const recovered = await tryDecryptRecoverableCandidate({
      attachment: input.attachment,
      binding,
      blobs: input.blobs,
      decryptAttachment: input.decryptAttachment,
      request: input.request,
      targetSecretKey: input.targetSecretKey,
      writerProjection: input.writerProjection,
    });
    if (recovered) return recovered;
  }
  return null;
}

function groupRecoverableBindingsBySlot(
  bindings: ReadonlyArray<RecoverableBlobAttachmentSummary>,
): Map<string, RecoverableBlobAttachmentSummary[]> {
  const bySlot = new Map<string, RecoverableBlobAttachmentSummary[]>();
  for (const binding of bindings) {
    const list = bySlot.get(binding.slotId) ?? [];
    list.push(binding);
    bySlot.set(binding.slotId, list);
  }
  return bySlot;
}

async function runDetachedAttachmentRecovery(
  blobs: BlobAttachmentCollaborators,
  request: RecoverDetachedDocumentAttachmentBlobsRequest,
  targetSecretKey: UnwrapSecretKey,
): Promise<RecoveredDetachedDocumentAttachmentBlob[]> {
  const listRecoverable = blobs.api.listRecoverableDocumentAttachments;
  if (!listRecoverable) return [];
  const recoverableBindings = await listRecoverable(request.documentId, {
    stillCurrent: request.stillCurrent,
  });
  if (
    !recoverableBindings ||
    recoverableBindings.length === 0 ||
    request.stillCurrent?.() === false
  ) {
    return [];
  }

  const candidatesBySlot = groupRecoverableBindingsBySlot(recoverableBindings);
  const relevantAttachments = request.attachments.filter((attachment) =>
    candidatesBySlot.has(attachment.slotId),
  );
  if (relevantAttachments.length === 0) return [];

  const writerProjection = await blobs.api.getDocumentWriterProjection(
    request.documentId,
    { stillCurrent: request.stillCurrent },
  );
  if (!writerProjection || request.stillCurrent?.() === false) return [];

  const decryptAttachment = createAttachmentDecryptor(
    blobs.api,
    request.documentId,
  );
  const recovered: RecoveredDetachedDocumentAttachmentBlob[] = [];
  for (const attachment of relevantAttachments) {
    const match = await recoverSingleAttachment({
      attachment,
      blobs,
      candidates: candidatesBySlot.get(attachment.slotId) ?? [],
      decryptAttachment,
      request,
      targetSecretKey,
      writerProjection,
    });
    if (match) recovered.push(match);
  }
  return recovered;
}

/**
 * Recovers detached attachments that still survive in the API's retention
 * grace period, verifying each candidate's signed binding, signed write
 * header, wrap scope, AEAD ciphertext, and plaintext SHA-256 + byte length
 * against the target history stop before returning plaintext bytes.
 */
export async function recoverDetachedDocumentAttachmentBlobs(
  blobs: BlobAttachmentCollaborators,
  request: RecoverDetachedDocumentAttachmentBlobsRequest,
): Promise<RecoveredDetachedDocumentAttachmentBlob[]> {
  if (
    request.attachments.length === 0 ||
    request.stillCurrent?.() === false ||
    !blobs.api.listRecoverableDocumentAttachments ||
    !blobs.api.getRecoverableDocumentAttachmentBytes
  ) {
    return [];
  }

  const targetSecretKey = requireEncapsulationSecretKey(
    blobs,
    "Detached attachment recovery",
  );
  return (
    (await nullOnProjectionVerificationCancellation(() =>
      runDetachedAttachmentRecovery(blobs, request, targetSecretKey),
    )) ?? []
  );
}
