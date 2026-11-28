import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { deriveStableDocumentId } from "../../../data/documents/shared/stableDocumentId";
import { readDeferredDiscoveryDocumentIds } from "../../../data/persistence/documents/documentsPersistence";

/** A deferred create keeps its intended links until its signed adoption verifies. */
export async function withoutDeferredDocumentLinks<
  T extends { documentId: string; containerIds: readonly string[] },
>(
  links: readonly T[],
  summaries: readonly DocumentSummary[],
): Promise<readonly T[]> {
  const deferredIds = new Set<string>(
    readDeferredDiscoveryDocumentIds(summaries) ?? [],
  );
  const pendingSummaries = summaries.filter(
    (summary) => summary.documentId === null,
  );
  const stableIds = await Promise.all(
    pendingSummaries.map((summary) => deriveStableDocumentId(summary.id)),
  );
  for (const summary of pendingSummaries) {
    deferredIds.add(summary.id);
  }
  for (const stableId of stableIds) {
    deferredIds.add(stableId);
  }
  return links.filter((link) => !deferredIds.has(link.documentId));
}
