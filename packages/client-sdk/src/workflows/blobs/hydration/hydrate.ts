import type { BlobBytesResponse } from "@tearleads/api-client";
import { bytesToHex } from "@tearleads/crypto";
import type {
  BlobAttachmentSummary,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { attachmentContentSha256 } from "../../../data/blobs/attachmentContentIdentity";
import {
  type BlobAttachmentCollaborators,
  requireEncapsulationSecretKey,
} from "../../../data/blobs/attachments/collaborators";
import type { DocumentAttachmentHydrationApi } from "../../../data/blobs/attachments/types";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { runBlobTransfer } from "../../../data/blobs/transferPool";
import type { DocumentAttachment } from "../../../data/documents";
import type {
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../../../data/keyingProjectionVerification";
import {
  assertProjectionVerificationCurrent,
  nullOnProjectionVerificationCancellation,
} from "../../../data/keyingProjectionVerification/types";
import { errorMessage } from "../../../data/shared/errorMessage";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import { waitForRead } from "../../../data/shared/waitForRead";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { createAttachmentDecryptor } from "../verification/attachmentDecryptor";
import {
  type ExpectedDownloadSizes,
  expectedEncryptedDownloadLimits,
} from "./expectedDownloadSizes";
import { collectHydrationResults } from "./hydrationResults";
import { readAttachmentTransfer } from "./readAttachmentTransfer";

export interface HydratedDocumentAttachmentBlob {
  attachment: DocumentAttachment;
  binding: BlobAttachmentSummary;
  bytes: BlobBytes;
  /** Plaintext digest of `bytes`. */
  contentSha256: string;
  /**
   * The served binding is validly signed but its plaintext digest differs
   * from the digest the document content records for the slot. Set only when
   * the slot held no local bytes: the bind and the content update carrying
   * its digest are two server writes, and an uploader lost between them must
   * not leave the attachment permanently invisible. Never a security incident;
   * an honest crash window is indistinguishable from a served rollback.
   */
  intentMismatch: boolean;
  storageKey: string;
}

/** One hydration pass; the service supplies the API, executor, and key. */
export interface HydrateDocumentAttachmentBlobsRequest {
  attachments: ReadonlyArray<DocumentAttachment>;
  documentId: string;
  localBlobIdBySlotId?:
    | Readonly<Record<string, string | null | undefined>>
    | undefined;
  localStorageKeyBySlotId?: Readonly<Record<string, string | undefined>>;
  /** No binding target remains unchecked or unavailable in this pass. */
  onBindingsChecked?: (() => void) | undefined;
  /**
   * Served bindings already downloaded and refused for a held copy, keyed per
   * (slot, binding, intent). Populated here; a later pass skips the download
   * until the binding or the document intent changes.
   */
  rejectedServedBindings?: Set<string> | undefined;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

interface DocumentAttachmentHydrationContext
  extends Omit<
    HydrateDocumentAttachmentBlobsRequest,
    "attachments" | "onBindingsChecked"
  > {
  expectedDownloads?: ExpectedDownloadSizes | undefined;
  apiClient: DocumentAttachmentHydrationApi;
  execSql: ExecSql;
  log?: ((message: string) => void) | undefined;
  reportSecurityIncident?: SecurityIncidentReporter | undefined;
  targetSecretKey: UnwrapSecretKey;
}

function servedBindingRejectionKey(
  attachment: DocumentAttachment,
  binding: BlobAttachmentSummary,
): string {
  return JSON.stringify([
    attachment.slotId,
    binding.bindingId,
    attachment.contentSha256,
  ]);
}

interface DocumentAttachmentHydrationTarget {
  attachment: DocumentAttachment;
  binding: BlobAttachmentSummary;
}

interface LoadedDocumentAttachmentBlob
  extends DocumentAttachmentHydrationTarget {
  encryptedBytes: Uint8Array<ArrayBuffer>;
}

interface LoadedDocumentAttachmentBlobBytes {
  blobId: string;
  encryptedBytes: Uint8Array<ArrayBuffer>;
}

async function hasExpectedBlobSha256(
  blob: BlobBytesResponse,
  encryptedBytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const blobDigest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encryptedBytes),
  );

  return bytesToHex(blobDigest) === blob.sha256;
}

function shouldHydrateAttachment(input: {
  attachment: DocumentAttachment;
  binding: BlobAttachmentSummary;
  localBlobIdBySlotId:
    | Readonly<Record<string, string | null | undefined>>
    | undefined;
  localStorageKeyBySlotId:
    | Readonly<Record<string, string | undefined>>
    | undefined;
  rejectedServedBindings: ReadonlySet<string> | undefined;
}): boolean {
  const slotId = input.attachment.slotId;
  const localStorageKey = input.localStorageKeyBySlotId?.[slotId];
  // An empty slot always hydrates: a rejection only ever protected a held
  // copy, so once that copy is gone the served binding is shown (flagged).
  if (!localStorageKey) {
    return true;
  }
  if (
    input.rejectedServedBindings?.has(
      servedBindingRejectionKey(input.attachment, input.binding),
    )
  ) {
    return false;
  }

  const localBlobId = input.localBlobIdBySlotId?.[slotId];
  return localBlobId !== null && localBlobId !== input.binding.blobId;
}

async function loadDocumentAttachmentBlob(
  input: DocumentAttachmentHydrationContext & {
    binding: BlobAttachmentSummary;
    maxEncryptedBytes: number | undefined;
    signal: AbortSignal;
    progress: () => void;
  },
): Promise<LoadedDocumentAttachmentBlobBytes | null> {
  const { apiClient, binding, log } = input;
  if (input.stillCurrent?.() === false) return null;
  input.signal.throwIfAborted();
  // The download and every chunk it delivers stop once the caller retires.
  const blob = await apiClient.getBlobBytes(binding.blobId, {
    signal: input.signal,
    stillCurrent: input.stillCurrent,
    maxEncryptedByteLength: input.maxEncryptedBytes,
  });
  if (!blob) {
    return null;
  }

  if (
    input.maxEncryptedBytes !== undefined &&
    blob.byteLength > input.maxEncryptedBytes
  ) {
    void blob.encryptedBytes.cancel().catch(() => {});
    throw new Error("Attachment exceeds its expected encrypted size");
  }
  let encryptedBytes: Uint8Array<ArrayBuffer>;
  try {
    encryptedBytes = await readAttachmentTransfer(
      blob,
      input.signal,
      input.progress,
      input.maxEncryptedBytes,
    );
  } catch (error) {
    log?.(
      `Documents: blob ${binding.blobId} failed to stream during hydration: ${errorMessage(
        error,
      )}`,
    );
    return null;
  }

  if (encryptedBytes.byteLength !== blob.byteLength) {
    log?.(
      `Documents: blob ${binding.blobId} byte length mismatch during hydration.`,
    );
    return null;
  }

  if (!(await hasExpectedBlobSha256(blob, encryptedBytes))) {
    log?.(
      `Documents: blob ${binding.blobId} sha256 mismatch during hydration.`,
    );
    return null;
  }

  input.signal.throwIfAborted();
  return {
    blobId: binding.blobId,
    encryptedBytes,
  };
}

async function loadUniqueDocumentAttachmentBlobs(
  input: DocumentAttachmentHydrationContext & {
    hydrationTargets: ReadonlyArray<DocumentAttachmentHydrationTarget>;
  },
): Promise<ReadonlyMap<string, LoadedDocumentAttachmentBlobBytes>> {
  const limits = await expectedEncryptedDownloadLimits(
    input.documentId,
    input.expectedDownloads,
    input.hydrationTargets,
  );
  const targetsByBlobId = new Map<string, DocumentAttachmentHydrationTarget>();
  for (const target of input.hydrationTargets) {
    if (!targetsByBlobId.has(target.binding.blobId)) {
      targetsByBlobId.set(target.binding.blobId, target);
    }
  }

  const loadedBlobs = await collectHydrationResults({
    ...input,
    tasks: Array.from(targetsByBlobId.values()).map((target) => ({
      blobId: target.binding.blobId,
      run: () =>
        runBlobTransfer(
          input.apiClient,
          (signal, progress) =>
            loadDocumentAttachmentBlob({
              ...input,
              binding: target.binding,
              maxEncryptedBytes: limits?.get(target.binding.blobId),
              signal,
              progress,
            }),
          undefined,
          undefined,
          input.expectedDownloads?.signal,
        ),
    })),
  });

  return new Map(
    loadedBlobs.flatMap((loaded) =>
      loaded ? [[loaded.blobId, loaded] as const] : [],
    ),
  );
}

function applyLoadedBlobBytesToHydrationTargets(
  hydrationTargets: ReadonlyArray<DocumentAttachmentHydrationTarget>,
  loadedBlobsByBlobId: ReadonlyMap<string, LoadedDocumentAttachmentBlobBytes>,
): LoadedDocumentAttachmentBlob[] {
  return hydrationTargets.flatMap((target) => {
    const loaded = loadedBlobsByBlobId.get(target.binding.blobId);
    return loaded
      ? [
          {
            ...target,
            encryptedBytes: loaded.encryptedBytes,
          },
        ]
      : [];
  });
}

async function decryptLoadedDocumentAttachmentBlob(
  input: DocumentAttachmentHydrationContext & {
    loaded: LoadedDocumentAttachmentBlob;
    decryptAttachment: ReturnType<typeof createAttachmentDecryptor>;
    writerProjection: DocumentWriterProjectionResponse;
  },
): Promise<HydratedDocumentAttachmentBlob | null> {
  const bytes = await input.decryptAttachment({
    binding: input.loaded.binding,
    encryptedBytes: input.loaded.encryptedBytes,
    expectedDocumentId: input.documentId,
    expectedSlotId: input.loaded.attachment.slotId,
    execSql: input.execSql,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    targetSecretKey: input.targetSecretKey,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    writerProjection: input.writerProjection,
  });

  const { attachment, binding } = input.loaded;
  const contentSha256 = await attachmentContentSha256(bytes);
  if (input.stillCurrent?.() === false) return null;
  const intentMismatch = contentSha256 !== attachment.contentSha256;
  if (intentMismatch && input.localStorageKeyBySlotId?.[attachment.slotId]) {
    // Never replace a held copy with bytes the document does not record.
    input.rejectedServedBindings?.add(
      servedBindingRejectionKey(attachment, binding),
    );
    input.log?.(
      "Documents: served attachment bytes differ from the current document content; keeping the held copy.",
    );
    return null;
  }
  if (intentMismatch) {
    input.log?.(
      "Documents: served attachment bytes differ from the current document content; showing them flagged.",
    );
  }
  return {
    attachment,
    binding,
    bytes,
    contentSha256,
    intentMismatch,
    storageKey: `blob-${binding.blobId}`,
  };
}

/**
 * `null` is no answer about the bindings: the listing was unavailable, or the
 * caller retired, at whichever step. `[]` means the run checked and has
 * nothing to install.
 */
export async function hydrateDocumentAttachmentBlobs(
  blobs: BlobAttachmentCollaborators,
  request: HydrateDocumentAttachmentBlobsRequest,
  expectedDownloads?: ExpectedDownloadSizes,
): Promise<HydratedDocumentAttachmentBlob[] | null> {
  const signal = expectedDownloads?.signal;
  signal?.throwIfAborted();
  const input = {
    ...request,
    stillCurrent: signal
      ? () => !signal.aborted && request.stillCurrent?.() !== false
      : request.stillCurrent,
    expectedDownloads,
    apiClient: blobs.api,
    execSql: blobs.execSql,
    log: blobs.log,
    reportSecurityIncident: blobs.reportSecurityIncident,
    targetSecretKey: requireEncapsulationSecretKey(
      blobs,
      "Document attachment hydration",
    ),
  };
  return waitForRead(
    nullOnProjectionVerificationCancellation(() =>
      hydrateCurrentAttachments(input, request),
    ),
    signal,
  );
}

/** A bounded verifier owns its projection requests, including a proof refresh. */
function projectionReader(
  api: DocumentAttachmentHydrationApi,
  signal?: AbortSignal,
) {
  return signal
    ? {
        getDocumentWriterProjection: (
          id: string,
          options?: { readonly stillCurrent?: (() => boolean) | undefined },
        ) => api.getDocumentWriterProjection(id, { ...options, signal }),
      }
    : api;
}

function selectHydrationTargets(
  input: DocumentAttachmentHydrationContext,
  attachments: ReadonlyArray<DocumentAttachment>,
  attachmentBindings: ReadonlyArray<BlobAttachmentSummary>,
): DocumentAttachmentHydrationTarget[] {
  const bindingBySlotId = new Map(
    attachmentBindings.map((binding) => [binding.slotId, binding]),
  );
  return attachments.flatMap((attachment) => {
    const binding = bindingBySlotId.get(attachment.slotId);
    return binding &&
      shouldHydrateAttachment({
        attachment,
        binding,
        localBlobIdBySlotId: input.localBlobIdBySlotId,
        localStorageKeyBySlotId: input.localStorageKeyBySlotId,
        rejectedServedBindings: input.rejectedServedBindings,
      })
      ? [{ attachment, binding }]
      : [];
  });
}

async function hydrateCurrentAttachments(
  input: DocumentAttachmentHydrationContext,
  request: HydrateDocumentAttachmentBlobsRequest,
) {
  const expectedDownloads = input.expectedDownloads;
  const signal = expectedDownloads?.signal;
  const attachmentBindings = await waitForRead(
    input.apiClient.listDocumentAttachments(input.documentId, {
      refresh: true,
      boundedListing: Boolean(expectedDownloads),
      signal,
    }),
    signal,
  );
  signal?.throwIfAborted();
  assertProjectionVerificationCurrent(input.stillCurrent);
  if (!attachmentBindings) return null;

  const hydrationTargets = selectHydrationTargets(
    input,
    request.attachments,
    attachmentBindings,
  );
  if (hydrationTargets.length === 0) {
    request.onBindingsChecked?.();
    return [];
  }

  const loadedBlobs = applyLoadedBlobBytesToHydrationTargets(
    hydrationTargets,
    await loadUniqueDocumentAttachmentBlobs({
      ...input,
      hydrationTargets,
    }),
  );
  signal?.throwIfAborted();
  // A retired download yields no bytes; that is the run retiring, not an
  // attachment that has none.
  assertProjectionVerificationCurrent(input.stillCurrent);
  if (!loadedBlobs.length) return [];

  const projectionApi = projectionReader(input.apiClient, signal);
  const writerProjection = await waitForRead(
    projectionApi.getDocumentWriterProjection(input.documentId, {
      stillCurrent: input.stillCurrent,
    }),
    signal,
  );
  signal?.throwIfAborted();
  // A retired read is a superseded run, not a missing projection.
  assertProjectionVerificationCurrent(input.stillCurrent);
  if (!writerProjection) {
    input.log?.(
      `Documents: cannot hydrate attachments for document ${input.documentId} without a writer projection.`,
    );
    return [];
  }

  const decryptAttachment = createAttachmentDecryptor(
    projectionApi,
    input.documentId,
  );
  const hydrated = await collectHydrationResults({
    ...input,
    tasks: loadedBlobs.map((loaded) => ({
      blobId: loaded.binding.blobId,
      run: () =>
        decryptLoadedDocumentAttachmentBlob({
          ...input,
          decryptAttachment,
          loaded,
          writerProjection,
        }),
    })),
  });
  signal?.throwIfAborted();
  const complete = hydrated.filter(
    (item): item is HydratedDocumentAttachmentBlob => item !== null,
  );
  for (const item of complete) {
    assertProjectionVerificationCurrent(input.stillCurrent);
    expectedDownloads?.onVerifiedBinding?.(item.binding);
  }
  assertProjectionVerificationCurrent(input.stillCurrent);
  if (complete.length === hydrationTargets.length)
    request.onBindingsChecked?.();
  return complete;
}
