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
  const alignedWithLinks = summaries.length === links.length;
  const pendingSummaries: DocumentSummary[] = [];
  for (const [index, summary] of summaries.entries()) {
    if (summary.documentId !== null) continue;
    pendingSummaries.push(summary);
    deferredIds.add(summary.id);
    if (alignedWithLinks) {
      const link = links[index];
      if (link) deferredIds.add(link.documentId);
    }
  }
  const stableIds = await Promise.all(
    pendingSummaries.map((summary) => deriveStableDocumentId(summary.id)),
  );
  for (const stableId of stableIds) {
    deferredIds.add(stableId);
  }
  return links.filter((link) => !deferredIds.has(link.documentId));
}
