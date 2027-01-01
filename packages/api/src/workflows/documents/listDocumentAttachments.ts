import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { gatherWithExecutor } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  type BlobWriteAuthorization,
  blobs,
} from "@tearleads/api-shared/schema";
import type { WriteHeader } from "@tearleads/crypto";
import type { ListDocumentAttachmentsResponse } from "@tearleads/validators/response";
import { and, eq, isNull } from "drizzle-orm";
import { getStoredAccessEvents } from "../../access/read/accessManifestStore";
import {
  BlobContentKeyBundleError,
  type getLatestBlobContentKeyBundle,
  getLatestBlobContentKeyBundles,
  listBlobContentWriteHeaders,
} from "../../access/read/blobContentKeyStore";
import {
  BlobKekTargetError,
  prefetchBlobKekTargets,
  resolveCurrentBlobKekTargets,
} from "../../access/read/blobKekTargets";
import { projectionVerifiedAccessEventRecord } from "../../keyingProjectionRecords";
import { uniqueSortedStrings } from "../../utils/array";
import {
  toBlobKekTargetsResponse,
  toContentKeyBundleResponse,
} from "../blobs/mutations/records";
import {
  KeyingReadAccessError,
  resolveReadableDocumentAccess,
} from "../keyingReadAccess";

interface ListDocumentAttachmentsWorkflowInput {
  documentId: string;
  userId: string;
}

type AvailableBlobContentKeyBundle = NonNullable<
  Awaited<ReturnType<typeof getLatestBlobContentKeyBundle>>
>;

interface BlobContentKeyBundleEntry {
  readonly blobId: string;
  readonly contentKeyBundle: AvailableBlobContentKeyBundle;
  readonly currentTargets: Awaited<
    ReturnType<typeof resolveCurrentBlobKekTargets>
  >;
  readonly writeHeader: {
    readonly authorization: BlobWriteAuthorization;
    readonly header: WriteHeader;
    readonly headerHash: string;
  };
}

/**
 * The write's authorization, without its target set when the signed header
 * commits to the same target hash as the current set in this listing entry:
 * the reader refills it from `blobKekTargets` and re-hashes it.
 */
function toListedWriteAuthorization(blobKeying: BlobContentKeyBundleEntry) {
  const { authorization, header } = blobKeying.writeHeader;
  const { targets, ...rest } = toBlobKekTargetsResponse(authorization);
  return header.targetHash === authorization.blobKeyTargetHash &&
    header.targetHash === blobKeying.currentTargets.blobKeyTargetHash
    ? rest
    : { ...rest, targets };
}

export class ListDocumentAttachmentsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}

/** A refused document access as this listing's error; any other as it is. */
export function toListAccessError(error: unknown): unknown {
  return error instanceof KeyingReadAccessError
    ? new ListDocumentAttachmentsError(error.message, error.status)
    : error;
}

async function loadAvailableBlobContentKeyBundleEntry(
  blobId: string,
  writeHeader: BlobContentKeyBundleEntry["writeHeader"] | undefined,
  executor: DatabaseSession,
  prefetch: Awaited<ReturnType<typeof prefetchBlobKekTargets>>,
  contentKeyBundle: AvailableBlobContentKeyBundle | undefined,
): Promise<BlobContentKeyBundleEntry> {
  try {
    const currentTargets = await resolveCurrentBlobKekTargets(
      blobId,
      executor,
      true,
      prefetch,
    );
    if (!contentKeyBundle) {
      throw new ListDocumentAttachmentsError(
        "Blob content-key bundle missing",
        409,
      );
    }
    if (!writeHeader) {
      throw new ListDocumentAttachmentsError("Blob write header missing", 409);
    }
    return { blobId, contentKeyBundle, currentTargets, writeHeader };
  } catch (error) {
    if (
      error instanceof BlobKekTargetError ||
      error instanceof BlobContentKeyBundleError
    ) {
      throw new ListDocumentAttachmentsError(error.message, error.status);
    }
    throw error;
  }
}

function loadActiveAttachmentRows(
  documentId: string,
  executor: DatabaseSession,
) {
  return executor
    .select({
      bindingId: attachmentBindings.id,
      attachmentEventHash: attachmentBindings.attachmentEventHash,
      blobId: attachmentBindings.blobId,
      bytesMissingAt: blobs.bytesMissingAt,
      documentManifestHash: attachmentBindings.documentManifestHash,
      previousBindingId: attachmentBindings.previousBindingId,
      slotId: attachmentBindings.slotId,
    })
    .from(attachmentBindings)
    .leftJoin(blobs, eq(blobs.id, attachmentBindings.blobId))
    .where(
      and(
        eq(attachmentBindings.documentId, documentId),
        isNull(attachmentBindings.detachedAt),
      ),
    );
}

export async function runListDocumentAttachmentsWorkflow(
  executor: DatabaseSession,
  input: ListDocumentAttachmentsWorkflowInput,
): Promise<ListDocumentAttachmentsResponse> {
  try {
    await resolveReadableDocumentAccess({
      documentId: input.documentId,
      executor,
      userId: input.userId,
    });
  } catch (error) {
    throw toListAccessError(error);
  }

  const rows = await loadActiveAttachmentRows(input.documentId, executor);

  const blobIds = uniqueSortedStrings(rows.map((row) => row.blobId));
  const writeHeadersByBlobId = await listBlobContentWriteHeaders(
    blobIds,
    executor,
  );
  const bindingEventsByHash = await getStoredAccessEvents(
    rows.flatMap((row) =>
      row.attachmentEventHash ? [row.attachmentEventHash] : [],
    ),
    executor,
  );
  const prefetch = await prefetchBlobKekTargets(blobIds, executor, true);
  const bundles = await getLatestBlobContentKeyBundles(blobIds, executor);
  const contentKeyBundleEntries = await gatherWithExecutor(
    executor,
    blobIds,
    (blobId) =>
      loadAvailableBlobContentKeyBundleEntry(
        blobId,
        writeHeadersByBlobId.get(blobId),
        executor,
        prefetch,
        bundles.get(blobId),
      ),
  );
  const contentKeyBundleByBlobId = new Map<string, BlobContentKeyBundleEntry>();
  for (const entry of contentKeyBundleEntries) {
    contentKeyBundleByBlobId.set(entry.blobId, entry);
  }

  return {
    attachments: rows.map((row) => {
      const blobKeying = contentKeyBundleByBlobId.get(row.blobId);
      if (!blobKeying) {
        throw new ListDocumentAttachmentsError(
          "Blob content-key bundle missing",
          409,
        );
      }
      if (!row.attachmentEventHash || !row.documentManifestHash) {
        // A partial listing would let the server hide an attachment without the
        // client detecting that its binding evidence was omitted.
        throw new ListDocumentAttachmentsError(
          "Attachment binding verification material missing",
          409,
        );
      }
      const bindingEvent = bindingEventsByHash.get(row.attachmentEventHash);
      if (!bindingEvent) {
        throw new ListDocumentAttachmentsError(
          "Attachment binding event missing",
          409,
        );
      }

      return {
        bindingEvent: projectionVerifiedAccessEventRecord(bindingEvent),
        bindingId: row.bindingId,
        blobId: row.blobId,
        blobKekTargets: toBlobKekTargetsResponse(blobKeying.currentTargets),
        ...(row.bytesMissingAt ? { bytesMissing: true } : {}),
        contentKeyBundle: toContentKeyBundleResponse(
          blobKeying.contentKeyBundle,
        ),
        documentManifestHash: row.documentManifestHash,
        previousBindingId: row.previousBindingId,
        slotId: row.slotId,
        writeHeader: { ...blobKeying.writeHeader.header },
        writeAuthorization: toListedWriteAuthorization(blobKeying),
      };
    }),
  };
}
