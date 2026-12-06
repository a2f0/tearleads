import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  type BlobWriteAuthorization,
  blobs,
} from "@tearleads/api-shared/schema";
import {
  computeBlobAccessManifestHash,
  type WriteHeader,
} from "@tearleads/crypto";
import type {
  BlobKekTargetsResponse,
  ListRecoverableDocumentAttachmentsResponse,
  RecoverableBlobAttachmentSummary,
} from "@tearleads/validators/response";
import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { getStoredAccessEvents } from "../../access/read/accessManifestStore";
import {
  getLatestBlobContentKeyBundles,
  listBlobContentWriteHeaders,
} from "../../access/read/blobContentKeyStore";
import { projectionVerifiedAccessEventRecord } from "../../keyingProjectionRecords";
import { uniqueSortedStrings } from "../../utils/array";
import {
  toBlobKekTargetsResponse,
  toContentKeyBundleResponse,
} from "../blobs/mutations/records";
import {
  KeyingReadAccessError,
  resolveWritableDocumentAccess,
} from "../keyingReadAccess";
import { ListDocumentAttachmentsError } from "./listDocumentAttachments";

interface ListRecoverableDocumentAttachmentsWorkflowInput {
  readonly documentId: string;
  readonly userId: string;
}

function toRecoverableWriteAuthorization(
  writeHeader: {
    readonly authorization: BlobWriteAuthorization;
    readonly header: WriteHeader;
  },
  blobKekTargets: BlobKekTargetsResponse,
) {
  const { targets, ...rest } = toBlobKekTargetsResponse(
    writeHeader.authorization,
  );
  return writeHeader.header.targetHash ===
    writeHeader.authorization.blobKeyTargetHash &&
    writeHeader.header.targetHash === blobKekTargets.blobKeyTargetHash
    ? rest
    : { ...rest, targets };
}

async function resolveRecoverableBlobKekTargets(input: {
  readonly contentKeyBundle: LoadedContentKeyBundle;
  readonly row: RecoverableAttachmentRow;
  readonly writeHeader: LoadedWriteHeader;
}): Promise<BlobKekTargetsResponse> {
  const { contentKeyBundle, row, writeHeader } = input;
  const writeAuth = writeHeader.authorization;
  if (
    contentKeyBundle.targetHash === writeAuth.blobKeyTargetHash &&
    writeAuth.activeBindingIds.includes(row.bindingId)
  ) {
    return toBlobKekTargetsResponse(writeAuth);
  }

  const targets = contentKeyBundle.targets.map((target) => ({
    bindingId: target.bindingId,
    containerId: target.containerId,
    containerKeyEpoch: target.containerKeyEpoch,
    containerKeyEpochId: target.containerKeyEpochId,
    containerManifestHash: target.containerManifestHash,
    documentId: target.documentId,
  }));
  const activeBindingIds = uniqueSortedStrings(
    targets.map((target) => target.bindingId),
  );
  const documentManifestHashes = uniqueSortedStrings([
    ...(row.documentManifestHash ? [row.documentManifestHash] : []),
    ...writeAuth.documentManifestHashes,
  ]);
  const linkedContainerManifestHashes = uniqueSortedStrings(
    targets.map((target) => target.containerManifestHash),
  );
  const linkedContainerKeyEpochIds = uniqueSortedStrings(
    targets.map((target) => target.containerKeyEpochId),
  );
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    activeBindingIds,
    blobId: row.blobId,
    blobKeyTargetHash: contentKeyBundle.targetHash,
    documentManifestHashes,
    linkedContainerKeyEpochIds,
    linkedContainerManifestHashes,
    organizationId: writeAuth.organizationId,
    version: 1,
  });

  return {
    activeBindingIds,
    blobAccessManifestHash,
    blobId: row.blobId,
    blobKeyTargetHash: contentKeyBundle.targetHash,
    documentManifestHashes,
    linkedContainerKeyEpochIds,
    linkedContainerManifestHashes,
    organizationId: writeAuth.organizationId,
    targets,
  };
}

const MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS = 500;

function loadRecoverableAttachmentRows(
  documentId: string,
  executor: DatabaseSession,
) {
  return executor
    .select({
      attachmentEventHash: attachmentBindings.attachmentEventHash,
      bindingId: attachmentBindings.id,
      blobId: attachmentBindings.blobId,
      detachedAt: attachmentBindings.detachedAt,
      documentManifestHash: attachmentBindings.documentManifestHash,
      previousBindingId: attachmentBindings.previousBindingId,
      slotId: attachmentBindings.slotId,
    })
    .from(attachmentBindings)
    .innerJoin(blobs, eq(blobs.id, attachmentBindings.blobId))
    .where(
      and(
        eq(attachmentBindings.documentId, documentId),
        isNotNull(attachmentBindings.detachedAt),
      ),
    )
    .orderBy(desc(attachmentBindings.detachedAt), asc(attachmentBindings.id))
    .limit(MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS);
}

type RecoverableAttachmentRow = Awaited<
  ReturnType<typeof loadRecoverableAttachmentRows>
>[number];

type LoadedWriteHeader = NonNullable<
  ReturnType<Awaited<ReturnType<typeof listBlobContentWriteHeaders>>["get"]>
>;
type LoadedBindingEvent = NonNullable<
  ReturnType<Awaited<ReturnType<typeof getStoredAccessEvents>>["get"]>
>;
type LoadedContentKeyBundle = NonNullable<
  ReturnType<Awaited<ReturnType<typeof getLatestBlobContentKeyBundles>>["get"]>
>;

async function buildRecoverableAttachmentSummary(input: {
  readonly bindingEvent: LoadedBindingEvent | undefined;
  readonly contentKeyBundle: LoadedContentKeyBundle | undefined;
  readonly documentId: string;
  readonly row: RecoverableAttachmentRow;
  readonly writeHeader: LoadedWriteHeader | undefined;
}): Promise<RecoverableBlobAttachmentSummary | null> {
  const { bindingEvent, contentKeyBundle, documentId, row, writeHeader } =
    input;
  // On a recovery path, skip any row lacking complete verification material
  // (for example racing blob GC) so healthy detached attachments remain
  // recoverable instead of failing the entire listing.
  if (
    !row.detachedAt ||
    !row.attachmentEventHash ||
    !row.documentManifestHash ||
    !contentKeyBundle ||
    !writeHeader ||
    !bindingEvent
  ) {
    return null;
  }
  // Skip detached bindings whose target wraps were superseded on another
  // document's rewrap of a deduplicated blob: the caller could never unwrap
  // the DEK through this binding.
  const hasBindingTarget = contentKeyBundle.targets.some(
    (target) =>
      target.bindingId === row.bindingId && target.documentId === documentId,
  );
  if (!hasBindingTarget) {
    return null;
  }

  const blobKekTargets = await resolveRecoverableBlobKekTargets({
    contentKeyBundle,
    row,
    writeHeader,
  });

  return {
    bindingEvent: projectionVerifiedAccessEventRecord(bindingEvent),
    bindingId: row.bindingId,
    blobId: row.blobId,
    blobKekTargets,
    contentKeyBundle: toContentKeyBundleResponse(contentKeyBundle),
    detachedAt: row.detachedAt.toISOString(),
    documentManifestHash: row.documentManifestHash,
    previousBindingId: row.previousBindingId,
    slotId: row.slotId,
    writeAuthorization: toRecoverableWriteAuthorization(
      writeHeader,
      blobKekTargets,
    ),
    writeHeader: { ...writeHeader.header },
  };
}

export async function runListRecoverableDocumentAttachmentsWorkflow(
  executor: DatabaseSession,
  input: ListRecoverableDocumentAttachmentsWorkflowInput,
): Promise<ListRecoverableDocumentAttachmentsResponse> {
  try {
    await resolveWritableDocumentAccess({
      documentId: input.documentId,
      executor,
      userId: input.userId,
    });
  } catch (error) {
    if (error instanceof KeyingReadAccessError) {
      throw new ListDocumentAttachmentsError(error.message, error.status);
    }
    throw error;
  }

  const rows = await loadRecoverableAttachmentRows(input.documentId, executor);
  if (rows.length === 0) {
    return [];
  }

  const blobIds = uniqueSortedStrings(rows.map((row) => row.blobId));
  const [writeHeadersByBlobId, bindingEventsByHash, bundlesByBlobId] =
    await Promise.all([
      listBlobContentWriteHeaders(blobIds, executor),
      getStoredAccessEvents(
        rows.flatMap((row) =>
          row.attachmentEventHash ? [row.attachmentEventHash] : [],
        ),
        executor,
      ),
      getLatestBlobContentKeyBundles(blobIds, executor),
    ]);

  const summaries: RecoverableBlobAttachmentSummary[] = [];
  for (const row of rows) {
    const summary = await buildRecoverableAttachmentSummary({
      bindingEvent: row.attachmentEventHash
        ? bindingEventsByHash.get(row.attachmentEventHash)
        : undefined,
      contentKeyBundle: bundlesByBlobId.get(row.blobId),
      documentId: input.documentId,
      row,
      writeHeader: writeHeadersByBlobId.get(row.blobId),
    });
    if (summary) {
      summaries.push(summary);
    }
  }
  return summaries;
}
