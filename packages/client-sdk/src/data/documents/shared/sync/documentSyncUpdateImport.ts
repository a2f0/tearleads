import type { createDocument } from "@tearleads/loro";
import { importUpdates } from "@tearleads/loro";
import type { DecryptedDocumentSyncUpdate } from "./documentSyncTypes";

type SyncDocument = Awaited<ReturnType<typeof createDocument>>;

/**
 * Applies updates in one import. Loro pays for each import against the state it
 * already holds, so a page's updates go in together rather than one at a time.
 */
export function importDecryptedDocumentSyncUpdates(
  document: SyncDocument,
  updates: readonly DecryptedDocumentSyncUpdate[],
): void {
  if (updates.length === 0) return;
  importUpdates(
    document,
    updates.map((update) => update.updateData),
  );
}
