import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  type BlobWriteAuthorization,
  blobs,
} from "@tearleads/api-shared/schema";
import type { WriteHeader } from "@tearleads/crypto";
import type {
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

function toRecoverableWriteAuthorization(writeHeader: {
  readonly authorization: BlobWriteAuthorization;
  readonly header: WriteHeader;
}) {
  const { targets, ...rest } = toBlobKekTargetsResponse(
    writeHeader.authorization,
  );
  return writeHeader.header.targetHash ===
    writeHeader.authorization.blobKeyTargetHash
    ? rest
    : { ...rest, targets };
}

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
    .orderBy(desc(attachmentBindings.detachedAt), asc(attachmentBindings.id));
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

function buildRecoverableAttachmentSummary(input: {
  readonly bindingEvent: LoadedBindingEvent | undefined;
  readonly contentKeyBundle: LoadedContentKeyBundle | undefined;
  readonly documentId: string;
  readonly row: RecoverableAttachmentRow;
  readonly writeHeader: LoadedWriteHeader | undefined;
}): RecoverableBlobAttachmentSummary | null {
  const { bindingEvent, contentKeyBundle, documentId, row, writeHeader } =
    input;
  if (
    !row.detachedAt ||
    !row.attachmentEventHash ||
    !row.documentManifestHash
  ) {
    throw new ListDocumentAttachmentsError(
      "Attachment binding verification material missing",
      409,
    );
  }
  if (!contentKeyBundle) {
    throw new ListDocumentAttachmentsError(
      "Blob content-key bundle missing",
      409,
    );
  }
  if (!writeHeader) {
    throw new ListDocumentAttachmentsError("Blob write header missing", 409);
  }
  if (!bindingEvent) {
    throw new ListDocumentAttachmentsError(
      "Attachment binding event missing",
      409,
    );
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

  return {
    bindingEvent: projectionVerifiedAccessEventRecord(bindingEvent),
    bindingId: row.bindingId,
    blobId: row.blobId,
    blobKekTargets: toBlobKekTargetsResponse(writeHeader.authorization),
    contentKeyBundle: toContentKeyBundleResponse(contentKeyBundle),
    detachedAt: row.detachedAt.toISOString(),
    documentManifestHash: row.documentManifestHash,
    previousBindingId: row.previousBindingId,
    slotId: row.slotId,
    writeAuthorization: toRecoverableWriteAuthorization(writeHeader),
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
    const summary = buildRecoverableAttachmentSummary({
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
