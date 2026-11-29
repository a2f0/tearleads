import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { loadExplorerPlacementSummary } from "../../../stores/explorer/documentPlacementSummary";
import {
  documentSummaryToFavoriteRow,
  type FavoriteDocumentRow,
  isHiddenFavoriteDocumentKind,
} from "../model/favoritesItemModel";

async function resolvePlacedDocument(params: {
  readonly currentOrganizationId: string | null;
  readonly documentQueries: ContainerDocumentQueries;
  readonly summary: DocumentSummary;
  readonly visibleContainerIds: ReadonlySet<string>;
}): Promise<{
  readonly containerId: string;
  readonly summary: DocumentSummary;
} | null> {
  const {
    currentOrganizationId,
    documentQueries,
    summary,
    visibleContainerIds,
  } = params;
  if (summary.containerId === null) {
    return null;
  }

  if (visibleContainerIds.has(summary.containerId)) {
    const placed = await loadExplorerPlacementSummary(
      documentQueries,
      summary,
      summary.containerId,
      currentOrganizationId,
    );
    if (placed) {
      return { containerId: summary.containerId, summary: placed };
    }
  }

  if (summary.documentId === null) {
    return null;
  }

  const linkedByDoc = await documentQueries.listLinkedContainerIdsByDocumentIds(
    [summary.documentId],
  );
  const linkedIds = linkedByDoc.get(summary.documentId) ?? [];
  for (const candidateId of linkedIds) {
    if (
      candidateId === summary.containerId ||
      !visibleContainerIds.has(candidateId)
    ) {
      continue;
    }
    const placed = await loadExplorerPlacementSummary(
      documentQueries,
      summary,
      candidateId,
      currentOrganizationId,
    );
    if (placed) {
      return { containerId: candidateId, summary: placed };
    }
  }

  return null;
}

async function resolveVisibleFavoriteDocument(params: {
  readonly currentOrganizationId: string | null;
  readonly documentQueries: ContainerDocumentQueries;
  readonly localId: string;
  readonly visibleContainerIds: ReadonlySet<string>;
}): Promise<FavoriteDocumentRow | null> {
  const {
    currentOrganizationId,
    documentQueries,
    localId,
    visibleContainerIds,
  } = params;
  const summary = await documentQueries.loadDocumentSummary(localId, {
    requireHydrated: true,
  });
  if (!summary || isHiddenFavoriteDocumentKind(summary.documentKind)) {
    return null;
  }

  const placed = await resolvePlacedDocument({
    currentOrganizationId,
    documentQueries,
    summary,
    visibleContainerIds,
  });
  if (placed) {
    const syncState = await documentQueries.loadDocumentSyncState(localId);
    return documentSummaryToFavoriteRow({
      containerId: placed.containerId,
      summary: placed.summary,
      syncState,
    });
  }

  // A document without a visible non-held placement is only surfaced when it
  // belongs to the active organization's verified Recovery (orphan) collection,
  // matching Explorer's route boundary (`loadExplorerRouteSummary`).
  const orphaned = await documentQueries.loadOrphanedDocumentSummary({
    currentOrganizationId,
    localId,
    requireHydrated: true,
  });
  if (!orphaned || isHiddenFavoriteDocumentKind(orphaned.documentKind)) {
    return null;
  }

  const syncState = await documentQueries.loadDocumentSyncState(localId);
  return documentSummaryToFavoriteRow({
    containerId: null,
    summary: orphaned,
    syncState,
  });
}

export async function loadVisibleFavoriteDocumentRows(params: {
  readonly currentOrganizationId: string | null;
  readonly documentQueries: ContainerDocumentQueries;
  readonly localIds: ReadonlyArray<string>;
  readonly visibleContainerIds: ReadonlySet<string>;
}): Promise<ReadonlyMap<string, FavoriteDocumentRow>> {
  const {
    currentOrganizationId,
    documentQueries,
    localIds,
    visibleContainerIds,
  } = params;
  const resolved = await Promise.all(
    localIds.map((localId) =>
      resolveVisibleFavoriteDocument({
        currentOrganizationId,
        documentQueries,
        localId,
        visibleContainerIds,
      }),
    ),
  );

  const result = new Map<string, FavoriteDocumentRow>();
  for (const row of resolved) {
    if (row) {
      result.set(row.localId, row);
    }
  }
  return result;
}
