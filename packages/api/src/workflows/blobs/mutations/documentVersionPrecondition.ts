import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { readProcessedThroughSequence } from "../../../documents/documentProcessedCursor";
import {
  DocumentUpdateReadError,
  type DocumentVersionFrontier,
  hasDocumentOpsBeyondCommittedFrontier,
  hasDocumentOpsBeyondVersion,
  hasDocumentUncommittedOpsOnForeignPeer,
  parseDocumentVersionFrontier,
} from "../../../documents/documentUpdateStore";
import { BlobMutationError } from "./types";

/**
 * Maximum window an uncommitted `bind_document_version` counter may hold a
 * detach while the uploader's follow-up document sync is in flight. Past this
 * grace period, an abandoned, crashed, rebased, or fabricated unsent counter
 * no longer blocks detaching a slot whose committed document version removed it.
 */
export const BIND_UNCOMMITTED_VERSION_HOLD_MS = 15 * 60 * 1_000;

/**
 * Decodes the version a bind or detach checked its slot against before the
 * transaction locks anything, so a malformed vector never holds a lock.
 */
export function parseAttachmentDocumentVersion(
  versionVector: string,
): DocumentVersionFrontier {
  try {
    return parseDocumentVersionFrontier(versionVector);
  } catch (error) {
    if (error instanceof DocumentUpdateReadError) {
      throw new BlobMutationError("Invalid document version vector", 400);
    }
    throw error;
  }
}

function documentChanged(): BlobMutationError {
  return new BlobMutationError(
    "Document changed after the attachment slot was checked",
    409,
    BLOB_MUTATION_ERROR_CODES.attachmentDocumentChanged,
  );
}

/**
 * Refuses a bind or detach while the document holds a committed op that the
 * version its client checked the slot against lacks: another device may have
 * added, removed, or changed that slot since. The caller already holds the
 * document head lock, and every update insert takes that head `FOR UPDATE`
 * first, so no update can commit between this read and the binding write.
 * The client recovers on its own: it pulls, checks the slot again, and
 * retries against the newer version.
 *
 * Only updates committed after the client's processed cursor are weighed.
 * The client sends the cursor only with a version holding every update its
 * pull imported up to there, and the rest it voided, so an update whose
 * declared span no version can hold stops refusing once the client judged
 * it. A cursor this document does not hold weighs every update.
 */
export async function assertAttachmentDocumentVersionCurrent(input: {
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly processedThroughUpdateId: string | undefined;
  readonly rejectForeignUncommittedPeersForUserId?: string | undefined;
  readonly version: DocumentVersionFrontier;
}): Promise<void> {
  if (
    await hasDocumentOpsBeyondVersion(input.executor, {
      afterSequence: await readProcessedThroughSequence(input.executor, {
        documentId: input.documentId,
        processedThroughUpdateId: input.processedThroughUpdateId,
      }),
      documentId: input.documentId,
      version: input.version,
    })
  ) {
    throw documentChanged();
  }
  if (
    input.rejectForeignUncommittedPeersForUserId &&
    (await hasDocumentUncommittedOpsOnForeignPeer(input.executor, {
      documentId: input.documentId,
      userId: input.rejectForeignUncommittedPeersForUserId,
      version: input.version,
    }))
  ) {
    throw new BlobMutationError(
      "Document version names uncommitted operations on another user's peer",
      409,
    );
  }
}

/**
 * Refuses a detach while the version the binding was bound at names an op
 * past the document's committed frontier. A bind version runs ahead of that
 * frontier only by its uploader's unsent ops, such as a restore whose content
 * update is still on its way: until that op commits, a slot that looks
 * removed may yet ask for these bytes again. Once it commits,
 * `assertAttachmentDocumentVersionCurrent` makes the detaching client hold
 * it, or have voided it, like any other committed op, so the detach version
 * itself need not cover the bind version. A bind version naming an op every
 * reader voided, or one its uploader made up within the frontier, therefore
 * never holds the binding.
 *
 * The frontier counts declared spans, overclaims included, so it stands for
 * the uploader's commits only because no other user can move it on the
 * uploader's peer: peer ownership refuses another user's span past the
 * frontier of a peer the uploader owns, and the peer is secret until the
 * uploader's first commit claims it. The caller holds the document head
 * lock, so no update commits between this read and the detach.
 *
 * The uploader can still overclaim its own peer, and once readers void that
 * update and a detach lands, re-assert those counters with the real re-add.
 * That unbinds only bytes its own content names, which any writer can do by
 * recording a slot that names bytes it never bound.
 */
export async function assertBindVersionCommitted(input: {
  readonly bindVersion: DocumentVersionFrontier;
  readonly boundAt: Date;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly observedNow: Date;
  readonly uncommittedHoldMs?: number | undefined;
}): Promise<void> {
  const holdMs = input.uncommittedHoldMs ?? BIND_UNCOMMITTED_VERSION_HOLD_MS;
  if (input.observedNow.getTime() - input.boundAt.getTime() >= holdMs) {
    return;
  }
  if (
    await hasDocumentOpsBeyondCommittedFrontier(input.executor, {
      documentId: input.documentId,
      version: input.bindVersion,
    })
  ) {
    throw documentChanged();
  }
}
