import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { extendsPeerOwnedByOthers } from "../../../documents/documentPeerOwners";
import { readProcessedThroughSequence } from "../../../documents/documentProcessedCursor";
import {
  DocumentUpdateReadError,
  type DocumentVersionFrontier,
  hasDocumentOpsBeyondCommittedFrontier,
  hasDocumentOpsBeyondVersion,
  parseDocumentVersionFrontier,
} from "../../../documents/documentUpdateStore";
import { BlobMutationError } from "./types";

/**
 * Maximum window an uncommitted `bind_document_version` counter may hold a
 * detach while the uploader's non-carried follow-up document sync is still in
 * flight. Normal uploads carry `documentSync` atomically in the bind so no
 * counter remains uncommitted; past this 24-hour grace window, an abandoned,
 * crashed, rebased, or fabricated unsent counter no longer wedges detach
 * permanently.
 */
export const BIND_UNCOMMITTED_VERSION_HOLD_MS = 24 * 60 * 60 * 1_000;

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
    input.version.spans &&
    (await extendsPeerOwnedByOthers(input.executor, {
      documentId: input.documentId,
      spans: input.version.spans,
      userId: input.rejectForeignUncommittedPeersForUserId,
    }))
  ) {
    // Terminal 400 (uncoded per BLOB_MUTATION_ERROR_CODES) rather than a
    // retryable 409 conflict: an honest client never names uncommitted ops on
    // another user's peer outside a permitted post-purge restore window.
    throw new BlobMutationError(
      "Document version names uncommitted operations on another user's peer",
      400,
    );
  }
}

/**
 * Refuses a detach for up to `BIND_UNCOMMITTED_VERSION_HOLD_MS` while the
 * version the binding was bound at names an op past the document's committed
 * frontier. Normal uploads carry `documentSync` in the bind so no counter is
 * uncommitted. When a non-carried bind runs ahead of the committed frontier
 * with its uploader's unsent op (such as a restore whose content update is
 * still on its way), this bounded hold protects the binding during that grace
 * window until the op commits; once it commits,
 * `assertAttachmentDocumentVersionCurrent` makes the detaching client hold it,
 * or have voided it, like any other committed op.
 *
 * Bounding the hold prevents a crashed, rebased, or malicious uploader from
 * permanently wedging detach (and pinning storage) with an unsent counter that
 * will never commit. If an uploader stays offline past the grace window after
 * a non-carried bind and another writer detaches the slot, blob GC still keeps
 * dereferenced bytes through its own grace period before reclaiming them.
 *
 * The frontier counts declared spans, overclaims included, so it stands for
 * the uploader's commits only because no other user can move it on the
 * uploader's peer: peer ownership refuses another user's span past the
 * frontier of a peer the uploader owns, and the peer is secret until the
 * uploader's first commit claims it. The caller holds the document head lock,
 * so no update commits between this read and the detach.
 */
export async function assertBindVersionCommitted(input: {
  readonly bindVersion: DocumentVersionFrontier;
  readonly boundAt: Date;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly observedNow: Date;
}): Promise<void> {
  if (
    input.observedNow.getTime() - input.boundAt.getTime() >=
    BIND_UNCOMMITTED_VERSION_HOLD_MS
  ) {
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
