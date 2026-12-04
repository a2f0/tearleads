import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import {
  type DocumentLinkAccessEventBody,
  normalizeDocumentAccessEventBody,
} from "@tearleads/crypto";
import { DOCUMENT_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq, isNull } from "drizzle-orm";
import { BlobKekTargetError } from "../../../access/read/blobKekTargets";
import {
  BlobContentKeyBundleError,
  prefetchBlobRewraps,
  rewrapDocumentBlobContentKeyInTransaction,
} from "../../../access/write/blobContentKeyStore";
import { lockBlobMutationRows } from "../../blobs/mutations/blobMutationLocks";
import { DocumentMutationError } from "./errors";

type BlobRewraps = DocumentLinkAccessEventBody["blobRewraps"];

export async function prepareDocumentLinkBlobRewraps(input: {
  readonly body: Parameters<typeof normalizeDocumentAccessEventBody>[0];
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
}): Promise<BlobRewraps> {
  const { blobRewraps } = normalizeDocumentAccessEventBody(input.body);
  await lockDocumentLinkBlobRewraps({
    documentId: input.documentId,
    executor: input.executor,
    rewraps: blobRewraps,
  });
  return blobRewraps;
}

/** The exclusive document head precedes these blob locks, as in attachment bind. */
async function lockDocumentLinkBlobRewraps(input: {
  documentId: string;
  executor: DatabaseTransaction;
  rewraps: BlobRewraps;
}): Promise<void> {
  const bindings = await input.executor
    .select({ blobId: attachmentBindings.blobId })
    .from(attachmentBindings)
    .where(
      and(
        eq(attachmentBindings.documentId, input.documentId),
        isNull(attachmentBindings.detachedAt),
      ),
    );
  const expected = [
    ...new Set(bindings.map((binding) => binding.blobId)),
  ].sort();
  const actual = input.rewraps.map((rewrap) => rewrap.blobId).sort();
  if (
    expected.length !== actual.length ||
    expected.some((blobId, index) => actual[index] !== blobId)
  ) {
    // Coded so a client that cited no listing (its local view held no
    // attachment) or the previous leg's envelopes lists and retries.
    throw new DocumentMutationError(
      "Document attachments changed; retry the link with current blob keys",
      409,
      DOCUMENT_MUTATION_ERROR_CODES.linkAttachmentsChanged,
    );
  }
  await lockBlobMutationRows({ blobIds: expected, executor: input.executor });
}

/**
 * Runs after `lockDocumentLinkBlobRewraps`. The preconditions every rewrap
 * reads are loaded as sets first; each rewrap still validates its own blob, in
 * request order, and only writes that blob's content-key rows.
 */
export async function applyDocumentLinkBlobRewraps(input: {
  documentId: string;
  executor: DatabaseTransaction;
  rewraps: BlobRewraps;
}): Promise<void> {
  const blobIds = input.rewraps.map((rewrap) => rewrap.blobId);
  const prefetch =
    blobIds.length > 1 && new Set(blobIds).size === blobIds.length
      ? await prefetchBlobRewraps(
          input.rewraps,
          input.executor,
          input.documentId,
        )
      : undefined;
  for (const rewrap of input.rewraps) {
    try {
      await rewrapDocumentBlobContentKeyInTransaction(
        { documentId: input.documentId, prefetch, rewrap },
        input.executor,
      );
    } catch (error) {
      if (
        error instanceof BlobContentKeyBundleError ||
        error instanceof BlobKekTargetError
      )
        throw new DocumentMutationError(
          error.message,
          error.status === 404 ? 409 : error.status,
        );
      throw error;
    }
  }
}
