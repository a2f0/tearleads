import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { getLatestDocumentContentKeyEpoch } from "../../../access/read/documentContentKeyStore";
import { DocumentMutationError } from "./errors";

/**
 * An honest `document.link` adds a target wrap at the current content-key
 * epoch via ML-KEM-1024 without rotating; only unlinks and stale-bundle heals
 * rotate under Option C1. Forbid advancing `contentKeyEpoch` on `document.link`
 * unconditionally.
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
  throw new DocumentMutationError(
    "Document link cannot rotate the content key",
    409,
  );
}
