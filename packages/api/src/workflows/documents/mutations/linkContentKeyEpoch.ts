import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { getLatestDocumentContentKeyEpoch } from "../../../access/read/documentContentKeyStore";
import { hasCommittedDocumentUpdate } from "./committedDocumentUpdates";
import { DocumentMutationError } from "./errors";

/**
 * An honest `document.link` adds a target wrap at the current content-key
 * epoch via ML-KEM-1024 without rotating; only unlinks and stale-bundle heals
 * rotate under Option C1. A link carries no rotation baseline, so it may not
 * advance the content-key epoch of a document with committed updates (#2365
 * finding 28).
 */
export async function assertLinkKeepsCommittedContentKeyEpoch(input: {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
}): Promise<void> {
  const latestEpoch = await getLatestDocumentContentKeyEpoch(
    input.documentId,
    input.executor,
  );
  if (latestEpoch === null || input.contentKeyEpoch <= latestEpoch) return;
  if (await hasCommittedDocumentUpdate(input.executor, input.documentId)) {
    throw new DocumentMutationError(
      "Document link cannot rotate the content key; committed updates need a rotation baseline",
      409,
    );
  }
}
