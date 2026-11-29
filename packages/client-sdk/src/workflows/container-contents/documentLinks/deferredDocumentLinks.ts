/** A deferred create keeps its intended links until its signed adoption verifies. */
export function withoutDeferredDocumentLinks<
  T extends { documentId: string; containerIds: readonly string[] },
>(links: readonly T[], deferredDocumentIds: ReadonlySet<string>): readonly T[] {
  if (deferredDocumentIds.size === 0) return links;
  return links.filter((link) => !deferredDocumentIds.has(link.documentId));
}
