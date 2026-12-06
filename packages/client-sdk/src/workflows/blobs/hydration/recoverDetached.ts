import type { BlobBytesResponse } from "@tearleads/api-client";
import {
  BLOB_CHUNK_SIZE_BYTES,
  BLOB_ENVELOPE_PREFIX_BYTES,
  blobContentMetadataHash,
  bytesToHex,
  computeBlobChunkCount,
  computeBlobEncryptedByteLength,
  MAX_BLOB_ENVELOPE_HEADER_BYTES,
} from "@tearleads/crypto";
import { MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE } from "@tearleads/validators/operation";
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

// Up to 5,000 detached bindings per target slot (50 pages x 100 rows) while
// preventing unbounded pagination against a dishonest repeating cursor.
const MAX_RECOVERY_PAGES_PER_SLOT = 50;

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

async function candidateMatchesTargetMetadata(
  attachment: DocumentAttachment,
  binding: RecoverableBlobAttachmentSummary,
): Promise<boolean> {
  const { metadataHash: headerMetadataHash } = binding.writeHeader;
  if (typeof headerMetadataHash !== "string") return false;
  const expectedMetadataHash = await blobContentMetadataHash({
    blobId: binding.blobId,
    byteLength: attachment.byteLength,
    chunkCount: computeBlobChunkCount(
      attachment.byteLength,
      BLOB_CHUNK_SIZE_BYTES,
    ),
    chunkSize: BLOB_CHUNK_SIZE_BYTES,
    contentKeyEpoch: binding.contentKeyBundle.contentKeyEpoch,
  });
  return headerMetadataHash === expectedMetadataHash;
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

interface RecoverySession {
  readonly blobs: BlobAttachmentCollaborators;
  readonly decryptAttachment: ReturnType<typeof createAttachmentDecryptor>;
  readonly getWriterProjection: () => Promise<DocumentWriterProjectionResponse | null>;
  readonly request: RecoverDetachedDocumentAttachmentBlobsRequest;
  readonly targetSecretKey: UnwrapSecretKey;
}

async function tryRecoverAttachmentFromPage(
  session: RecoverySession,
  attachment: DocumentAttachment,
  page: ReadonlyArray<RecoverableBlobAttachmentSummary>,
  triedBlobIds: Set<string>,
): Promise<RecoveredDetachedDocumentAttachmentBlob | null> {
  for (const binding of page) {
    if (session.request.stillCurrent?.() === false) return null;
    if (
      binding.slotId !== attachment.slotId ||
      triedBlobIds.has(binding.blobId)
    ) {
      continue;
    }
    if (!(await candidateMatchesTargetMetadata(attachment, binding))) {
      continue;
    }
    triedBlobIds.add(binding.blobId);
    const writerProjection = await session.getWriterProjection();
    if (!writerProjection || session.request.stillCurrent?.() === false) {
      return null;
    }
    const recovered = await tryDecryptRecoverableCandidate({
      attachment,
      binding,
      blobs: session.blobs,
      decryptAttachment: session.decryptAttachment,
      request: session.request,
      targetSecretKey: session.targetSecretKey,
      writerProjection,
    });
    if (recovered) return recovered;
  }
  return null;
}

interface RecoverablePageCursor {
  readonly afterBindingId: string;
  readonly beforeDetachedAt: string;
}

function nextRecoverablePageCursor(
  page: ReadonlyArray<RecoverableBlobAttachmentSummary>,
  previous: RecoverablePageCursor | null,
): RecoverablePageCursor | null {
  // Continue paging until an empty page or a non-advancing cursor rather than
  // stopping on `page.length < pageLimit`, so a racing GC/rewrap drop inside a
  // page never hides older recoverable bindings behind a short page.
  const last = page.at(-1);
  if (!last || last.bindingId === previous?.afterBindingId) return null;
  return { afterBindingId: last.bindingId, beforeDetachedAt: last.detachedAt };
}

async function recoverAttachmentBySlotPages(
  session: RecoverySession,
  attachment: DocumentAttachment,
): Promise<RecoveredDetachedDocumentAttachmentBlob | null> {
  const listRecoverable = session.blobs.api.listRecoverableDocumentAttachments;
  if (!listRecoverable) return null;

  const triedBlobIds = new Set<string>();
  let cursor: RecoverablePageCursor | null = null;

  for (
    let pageIndex = 0;
    pageIndex < MAX_RECOVERY_PAGES_PER_SLOT;
    pageIndex += 1
  ) {
    if (session.request.stillCurrent?.() === false) return null;
    const page = await listRecoverable(session.request.documentId, {
      ...cursor,
      limit: MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE,
      slotId: attachment.slotId,
      stillCurrent: session.request.stillCurrent,
    });
    if (!page || page.length === 0) return null;

    const match = await tryRecoverAttachmentFromPage(
      session,
      attachment,
      page,
      triedBlobIds,
    );
    if (match) return match;

    cursor = nextRecoverablePageCursor(page, cursor);
    if (!cursor) return null;
  }
  return null;
}

async function runDetachedAttachmentRecovery(
  blobs: BlobAttachmentCollaborators,
  request: RecoverDetachedDocumentAttachmentBlobsRequest,
  targetSecretKey: UnwrapSecretKey,
): Promise<RecoveredDetachedDocumentAttachmentBlob[]> {
  let projectionPromise:
    | Promise<DocumentWriterProjectionResponse | null>
    | undefined;
  const session: RecoverySession = {
    blobs,
    decryptAttachment: createAttachmentDecryptor(blobs.api, request.documentId),
    getWriterProjection: () => {
      projectionPromise ??= blobs.api.getDocumentWriterProjection(
        request.documentId,
        { stillCurrent: request.stillCurrent },
      );
      return projectionPromise;
    },
    request,
    targetSecretKey,
  };

  const recovered: RecoveredDetachedDocumentAttachmentBlob[] = [];
  for (const attachment of request.attachments) {
    if (request.stillCurrent?.() === false) break;
    const match = await recoverAttachmentBySlotPages(session, attachment);
    if (match) recovered.push(match);
  }
  return recovered;
}

/**
 * Recovers detached attachments that still survive on the server, filtering
 * and keyset-paginating per target slot, pre-filtering candidates by signed
 * metadata hash before downloading bounded encrypted bytes, and verifying each
 * candidate's signed binding, signed write header, wrap scope, AEAD ciphertext,
 * and plaintext SHA-256 + byte length against the target history stop.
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
