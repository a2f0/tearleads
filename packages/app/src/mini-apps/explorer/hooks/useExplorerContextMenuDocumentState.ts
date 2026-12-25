import { isContainerUnderTrash } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type {
  ContainerDocumentQueries,
  ContainerNode,
  DocumentSummary,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useCallback, useMemo, useRef, useState } from "react";
import { useContainerViewResource } from "../../../document-types/container-views/shared/useContainerViewResource";
import { isFileBackedDocumentKind } from "../../../document-types/registry";
import { loadExplorerPlacementSummary } from "../../../stores/explorer/documentPlacementSummary";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import { useStableOrganizationIds } from "../../../stores/sync-queues/useRecoverySummary";
import { useSettledRevision } from "../../../utils/useSettledRevision";
import type { ExplorerContextMenuState } from "../context-menu/ExplorerContextMenu";
import {
  canWriteDocumentSummary,
  type ExplorerContainerRulesContext,
} from "../model/containerRules";
import { getDocumentByLocalId } from "../model/documentSummaries";
import { getDocumentCopyTargetOptions } from "../model/targetOptions";
import { getSelectedDocumentMutationState } from "./selectedDocumentMutationState";
import { useDocumentTargetOptions } from "./useSelectedDocumentStructuralState";

interface ExplorerContextMenuDocumentState {
  canCopyContextMenuDocument: boolean;
  canDiscardContextMenuDocument: boolean;
  canEditContextMenuContact: boolean;
  canDeleteContextMenuDocument: boolean;
  canDownloadContextMenuDocument: boolean;
  canLinkContextMenuDocument: boolean;
  canMoveContextMenuDocument: boolean;
  canPurgeContextMenuDocument: boolean;
}

type MenuQueries = Pick<
  ContainerDocumentQueries,
  | "loadDocumentSummary"
  | "loadOrphanedDocumentSummary"
  | "loadContainerDocumentSummary"
> &
  Partial<Pick<ContainerDocumentQueries, "loadDocumentSyncState">>;

interface LoadedMenuPlacement {
  readonly isRemotelyPurged: boolean;
  readonly summary: DocumentSummary;
}

function useMenuPlacement(
  queries: MenuQueries,
  target: ExplorerContextMenuState["id"] | undefined,
  currentOrganizationId: string | null,
  accessibleOrganizationIds: ReadonlyArray<string> | undefined,
  revision: number,
): LoadedMenuPlacement | undefined {
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );
  const [isLoading, setIsLoading] = useState(false);
  const activeRunRef = useRef(0);
  const settledRevision = useSettledRevision(revision, isLoading);
  const targetLocalId = target?.kind === "document" ? target.localId : null;
  const targetContainerId =
    target?.kind === "document" ? target.containerId : null;
  const identity = useMemo(
    () => ({}),
    [
      queries,
      targetLocalId,
      targetContainerId,
      currentOrganizationId,
      stableAccessibleIds,
    ],
  );
  const load = useCallback(async (): Promise<LoadedMenuPlacement | null> => {
    void settledRevision;
    if (target?.kind !== "document") return null;
    const run = activeRunRef.current + 1;
    activeRunRef.current = run;
    setIsLoading(true);
    try {
      const summary = await queries.loadDocumentSummary(target.localId, {
        requireHydrated: true,
      });
      if (!summary) return null;
      const placement = await loadExplorerPlacementSummary(
        queries,
        summary,
        target.containerId,
        currentOrganizationId,
        stableAccessibleIds,
      );
      if (!placement) return null;
      const syncState =
        typeof queries.loadDocumentSyncState === "function"
          ? await queries.loadDocumentSyncState(placement.id).catch(() => null)
          : null;
      return {
        isRemotelyPurged: syncState?.refusalCode === "remotely_purged",
        summary: placement,
      };
    } finally {
      if (activeRunRef.current === run) {
        setIsLoading(false);
      }
    }
  }, [
    queries,
    target,
    currentOrganizationId,
    stableAccessibleIds,
    settledRevision,
  ]);
  const resource = useContainerViewResource(load, identity);
  return resource.status === "ready" || resource.status === "refreshing"
    ? (resource.value ?? undefined)
    : undefined;
}

function useHasDocumentCopyTargets(params: {
  documentSummaries: ReadonlyArray<DocumentSummary>;
  nodes: ReadonlyArray<ContainerNode>;
  placement: DocumentSummary | undefined;
  rulesContext: ExplorerContainerRulesContext;
  target: ExplorerContextMenuState["id"] | undefined;
}): boolean {
  const { documentSummaries, nodes, placement, rulesContext, target } = params;
  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );
  const documentSummariesById = useMemo(
    () =>
      new Map(
        [...documentSummaries, ...(placement ? [placement] : [])].map((doc) => [
          doc.id,
          doc,
        ]),
      ),
    [documentSummaries, placement],
  );
  return useMemo(() => {
    if (target?.kind !== "document") return false;
    return (
      getDocumentCopyTargetOptions(
        nodes,
        target.localId,
        { documentSummariesById, nodesById },
        rulesContext,
      ).length > 0
    );
  }, [documentSummariesById, nodes, nodesById, rulesContext, target]);
}

// The detail-pane row context menu opens without selecting (selecting would
// navigate the pane away), so the document menu's enable/disable flags and
// link/move target options are derived from the right-clicked target document
// here rather than from the global selection.
export function useExplorerContextMenuDocumentState(params: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  appData: Parameters<typeof getSelectedDocumentMutationState>[0]["appData"];
  canResolveTrashContainer: boolean;
  documentListRevision: number;
  contextMenu: ExplorerContextMenuState | null;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  documentQueries: MenuQueries;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  nodes: ReadonlyArray<ContainerNode>;
  rulesContext: ExplorerContainerRulesContext;
  trashContainerId: string | null;
  trashSystemSlot: ContainerSystemSlot | null;
}): ExplorerContextMenuDocumentState {
  const {
    accessibleOrganizationIds,
    appData,
    canResolveTrashContainer,
    contextMenu,
    documentSummaries,
    linkedContainerIdsByDocumentId,
    nodes,
    rulesContext,
    trashContainerId,
    trashSystemSlot,
  } = params;
  const target = contextMenu?.id;
  const loadedPlacement = useMenuPlacement(
    params.documentQueries,
    appData.infra.dbStatus === "ready" ? target : undefined,
    rulesContext.currentOrganizationId ?? null,
    accessibleOrganizationIds,
    params.documentListRevision,
  );
  const placement = loadedPlacement?.summary;
  const isOrphanedTarget =
    target?.kind === "document" &&
    isExplorerOrphanedDocumentsId(target.containerId);
  const home =
    placement &&
    (getDocumentByLocalId(documentSummaries, placement.id) ??
      (isOrphanedTarget ? placement : undefined));
  const { linkTargetOptions, linkedContainerIds, moveTargetOptions } =
    useDocumentTargetOptions({
      document: home,
      linkedContainerIdsByDocumentId,
      nodes,
      rulesContext,
    });
  const options = {
    appData,
    canResolveTrashContainer,
    nodes,
    rulesContext,
    selectedDocumentLinkTargetOptions: linkTargetOptions,
    selectedDocumentLinkedContainerIds: linkedContainerIds,
    selectedDocumentMoveTargetOptions: moveTargetOptions,
    trashContainerId,
    trashSystemSlot,
  };
  const homeActions = getSelectedDocumentMutationState({
    ...options,
    selectedDocument: home,
  });
  const placementActions = getSelectedDocumentMutationState({
    ...options,
    selectedDocument: placement,
  });
  const hasCopyTargets = useHasDocumentCopyTargets({
    documentSummaries,
    nodes,
    placement,
    rulesContext,
    target,
  });

  return {
    canCopyContextMenuDocument:
      appData.infra.dbStatus === "ready" && hasCopyTargets,
    canDiscardContextMenuDocument:
      appData.infra.dbStatus === "ready" && isOrphanedTarget,
    canEditContextMenuContact:
      canResolveTrashContainer &&
      placement?.documentKind === "contact" &&
      canWriteDocumentSummary(placement) &&
      !isContainerUnderTrash(nodes, placement.containerId, {
        currentOrganizationId: rulesContext.currentOrganizationId,
        trashSystemSlot,
      }),
    canDeleteContextMenuDocument: placementActions.canDeleteSelectedDocument,
    // Download only needs the file's local bytes, so it is gated on a ready
    // database and a file-backed kind — not on write access or being online.
    canDownloadContextMenuDocument:
      appData.infra.dbStatus === "ready" &&
      isFileBackedDocumentKind(placement?.documentKind ?? null),
    canLinkContextMenuDocument: homeActions.canLinkSelectedDocument,
    canMoveContextMenuDocument:
      !loadedPlacement?.isRemotelyPurged && homeActions.canMoveSelectedDocument,
    canPurgeContextMenuDocument: placementActions.canPurgeSelectedDocument,
  };
}
