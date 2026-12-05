import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { isExplorerOrphanedDocumentsId } from "./orphanedDocuments";

/** Resolve the placement represented by an Explorer row against local persistence. */
export async function loadExplorerPlacementSummary(
  queries: Pick<
    ContainerDocumentQueries,
    "loadOrphanedDocumentSummary" | "loadContainerDocumentSummary"
  >,
  summary: DocumentSummary,
  containerId: string,
  currentOrganizationId: string | null,
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined,
): Promise<DocumentSummary | null> {
  if (isExplorerOrphanedDocumentsId(containerId)) {
    return queries.loadOrphanedDocumentSummary({
      localId: summary.id,
      currentOrganizationId,
      ...(accessibleOrganizationIds ? { accessibleOrganizationIds } : {}),
      requireHydrated: true,
    });
  }
  if (summary.documentId === null)
    return summary.containerId === containerId ? summary : null;
  const placed = await queries.loadContainerDocumentSummary({
    containerId,
    documentId: summary.documentId,
  });
  return placed?.id === summary.id ? placed : null;
}
