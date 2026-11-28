import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { deriveStableDocumentId } from "../../../data/documents/shared/stableDocumentId";

/** A deferred create keeps its intended links until its signed adoption verifies. */
export async function withoutDeferredDocumentLinks<
  T extends { documentId: string; containerIds: readonly string[] },
>(
  links: readonly T[],
  summaries: readonly DocumentSummary[],
): Promise<readonly T[]> {
  const deferredIds = new Set<string>();
  const pendingSummaries = summaries.filter(
    (summary) => summary.documentId === null,
  );
  const stableIds = await Promise.all(
    pendingSummaries.map((summary) => deriveStableDocumentId(summary.id)),
  );
  for (const [index, summary] of pendingSummaries.entries()) {
    const stableId = stableIds[index];
    if (stableId) deferredIds.add(stableId);
    deferredIds.add(summary.id);
    if (summary.recoveryDocumentId) {
      deferredIds.add(summary.recoveryDocumentId);
    }
  }
  return links.filter((link) => !deferredIds.has(link.documentId));
}
