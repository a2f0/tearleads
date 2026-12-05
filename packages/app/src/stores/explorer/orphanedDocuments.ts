import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";

export const EXPLORER_ORPHANED_DOCUMENTS_ID = "explorer:orphaned-documents";

export function isExplorerOrphanedDocumentsId(
  containerId: string | null | undefined,
): boolean {
  return containerId === EXPLORER_ORPHANED_DOCUMENTS_ID;
}

export function explorerDocumentQueryContainerId(
  containerId: string | null,
): string | null {
  return isExplorerOrphanedDocumentsId(containerId) ? null : containerId;
}

export function explorerDocumentRouteContainerId(
  containerId: string | null,
): string {
  return containerId ?? EXPLORER_ORPHANED_DOCUMENTS_ID;
}

export function isExplorerDocumentContainerSelection(
  routeContainerId: string,
  documentContainerId: string | null,
): boolean {
  return (
    routeContainerId === explorerDocumentRouteContainerId(documentContainerId)
  );
}

export function createExplorerOrphanedDocumentsNode(
  organizationId: string | null,
  name: string,
): ContainerNode {
  return {
    effectiveAccessLevel: "read",
    id: EXPLORER_ORPHANED_DOCUMENTS_ID,
    kind: "container",
    name,
    organizationId: organizationId ?? "",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  };
}

export function collectExplorerAccessibleOrganizationIds(input: {
  readonly currentOrganizationId: string | null | undefined;
  readonly defaultOrganizationId?: string | null | undefined;
  readonly nodes: ReadonlyArray<Pick<ContainerNode, "id" | "organizationId">>;
}): ReadonlyArray<string> | undefined {
  const ids = new Set<string>();
  if (input.currentOrganizationId) ids.add(input.currentOrganizationId);
  if (input.defaultOrganizationId) ids.add(input.defaultOrganizationId);
  for (const node of input.nodes) {
    if (node.organizationId && !isExplorerOrphanedDocumentsId(node.id)) {
      ids.add(node.organizationId);
    }
  }
  return ids.size > 0 ? Array.from(ids).sort() : undefined;
}

export function isDetachedOrganizationId(
  organizationId: string | null | undefined,
  accessibleOrganizationIds: ReadonlyArray<string> | undefined,
): boolean {
  if (!organizationId || !accessibleOrganizationIds?.length) {
    return false;
  }
  return !accessibleOrganizationIds.includes(organizationId);
}

export function listLocalOrphanFolders(
  nodes: readonly ContainerNode[],
  organizationId: string | null,
  pendingMoveIds: ReadonlySet<string>,
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined,
): ContainerNode[] {
  const ids = new Set(nodes.map((node) => node.id));
  return nodes.filter(
    (node) =>
      (node.organizationId === organizationId ||
        isDetachedOrganizationId(
          node.organizationId,
          accessibleOrganizationIds,
        )) &&
      (!node.metadataDocumentId ||
        node.syncState.status === "local-only" ||
        pendingMoveIds.has(node.id)) &&
      node.parentId !== null &&
      !ids.has(node.parentId),
  );
}

export function containerTopologyKey(nodes: readonly ContainerNode[]): string {
  return nodes.map((node) => `${node.id}:${node.parentId}`).join("\u0000");
}
