import type {
  ContainerDocumentLinks,
  ContainerNode,
  DocumentSummary,
  MergeDocumentSummary,
  SetLinkedContainerIdsForDocument,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import { selfContactIdentityAdmission } from "../../../stores/contacts/currentSelfContactIdentityState";
import {
  activateExplorerLinkedNote,
  canMutateSelectedDocument,
  canMutateUnsyncedSelectedDocument,
  linkExplorerNote,
  moveExplorerNote,
  purgeExplorerNote,
  unlinkExplorerLinkedNote,
} from "../../../stores/explorer/documentLinks";
import { explorerDocumentQueryContainerId } from "../../../stores/explorer/orphanedDocuments";
import {
  canLinkDocumentIntoContainerByRules,
  canLinkDocumentOutByRules,
  canMutateDocumentByIdentity,
  canPurgeDocumentFromContainerNode,
  canWriteContainerNode,
  canWriteDocumentSummary,
  type ExplorerContainerRulesContext,
} from "../model/containerRules";
import { getDocumentByLocalId } from "../model/documentSummaries";
import type { ExplorerDocumentMutationOptions } from "./explorerModelTypes";
import {
  canMoveExplorerActionDocument,
  canRecoverNullContainerDocument,
} from "./selectedDocumentMoveRules";

type LoadExplorerDocumentSummary = (
  localId: string,
  sourceContainerId?: string,
) => Promise<DocumentSummary | null>;

async function resolveExplorerActionDocument(params: {
  documentSummaries: ReadonlyArray<DocumentSummary>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  documentId: string;
  sourceContainerId?: string | null | undefined;
}): Promise<DocumentSummary | null> {
  if (params.sourceContainerId != null) {
    const placed = await params.loadDocumentSummary(
      params.documentId,
      params.sourceContainerId,
    );
    if (
      placed?.containerId !==
      explorerDocumentQueryContainerId(params.sourceContainerId)
    )
      return null;
    return placed;
  }
  return (
    getDocumentByLocalId(params.documentSummaries, params.documentId) ??
    (await params.loadDocumentSummary(params.documentId))
  );
}

interface MoveDocumentActionParams {
  appData: ContainerDocumentLinks;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  expandNode: (nodeId: string) => void;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  loadOrphanedDocumentSummary: LoadExplorerDocumentSummary;
  mergeDocumentSummary: MergeDocumentSummary;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  rulesContext: ExplorerContainerRulesContext;
  setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
}

async function resolveMoveActionDocument(params: {
  sourceContainerId?: string | null | undefined;
  documentId: string;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  loadOrphanedDocumentSummary: LoadExplorerDocumentSummary;
}): Promise<DocumentSummary | null> {
  const document = await resolveExplorerActionDocument(params);
  if (!document || !canWriteDocumentSummary(document)) {
    return null;
  }
  if (document.containerId === null) {
    const scopedOrphan = await params.loadOrphanedDocumentSummary(document.id);
    if (!scopedOrphan || scopedOrphan.documentId !== document.documentId) {
      return null;
    }
  }
  return canRecoverNullContainerDocument(
    document,
    params.linkedContainerIdsByDocumentId,
  )
    ? document
    : null;
}

function useMoveDocumentAction(params: MoveDocumentActionParams) {
  const {
    appData,
    documentSummaries,
    expandNode,
    linkedContainerIdsByDocumentId,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    rulesContext,
    setLinkedContainerIdsForDocument,
  } = params;

  return useCallback(
    async (
      documentId: string,
      targetContainerId: string,
      options?: ExplorerDocumentMutationOptions,
    ) => {
      const existingDocument = await resolveMoveActionDocument({
        sourceContainerId: options?.sourceContainerId,
        documentSummaries,
        loadDocumentSummary,
        loadOrphanedDocumentSummary,
        documentId,
        linkedContainerIdsByDocumentId,
      });
      const admission = selfContactIdentityAdmission(
        rulesContext.selfContactIdentity,
      );
      if (!existingDocument || !admission) {
        return null;
      }
      return admission.runWhenCurrent(async () => {
        if (
          !canMoveExplorerActionDocument({
            appData,
            document: existingDocument,
            nodes,
            rulesContext,
            targetContainerId,
          })
        ) {
          return null;
        }

        const moveResult = await moveExplorerNote({
          appData,
          expandNode,
          mergeDocumentSummary,
          note: existingDocument,
          replaceLinkedContainers: options?.replaceLinkedContainers,
          setLinkedContainerIdsForDocument,
          sourceContainerId: options?.sourceContainerId,
          targetContainerId,
        });
        if (moveResult.linksChanged) {
          // Blank only the containers the move touched: the source(s) it left and
          // the target it joined. Other orgs' expanded containers stay put.
          onDocumentLinksChanged(
            [
              targetContainerId,
              existingDocument.containerId,
              options?.sourceContainerId,
            ].filter((id): id is string => typeof id === "string"),
          );
        }

        return moveResult.note;
      });
    },
    [
      appData,
      documentSummaries,
      expandNode,
      linkedContainerIdsByDocumentId,
      loadDocumentSummary,
      loadOrphanedDocumentSummary,
      mergeDocumentSummary,
      nodes,
      onDocumentLinksChanged,
      rulesContext,
      setLinkedContainerIdsForDocument,
    ],
  );
}

function canPurgeResolvedDocument(params: {
  appData: ContainerDocumentLinks;
  document: DocumentSummary;
  nodes: ReadonlyArray<ContainerNode>;
  rulesContext: ExplorerContainerRulesContext;
}): boolean {
  const { appData, document, nodes, rulesContext } = params;
  // The pinned self contact can never be purged, even if it is already parked
  // under Trash — purge destroys the document server-side by id.
  if (!canMutateDocumentByIdentity(rulesContext, document)) return false;
  if (
    document.containerId !== null &&
    !canPurgeDocumentFromContainerNode(
      document,
      nodes.find((node) => node.id === document.containerId),
    )
  ) {
    return false;
  }
  // A never-synced document purges locally; a synced one needs an
  // authenticated, online session for the server delete — mirror the move
  // action's branching so the action matches the menu-enable gate.
  return document.documentId === null
    ? canMutateUnsyncedSelectedDocument(appData)
    : canMutateSelectedDocument(appData);
}

function usePurgeDocumentAction(params: {
  appData: ContainerDocumentLinks;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  nodes: ReadonlyArray<ContainerNode>;
  rulesContext: ExplorerContainerRulesContext;
}) {
  const {
    appData,
    documentSummaries,
    loadDocumentSummary,
    nodes,
    rulesContext,
  } = params;

  return useCallback(
    async (
      documentId: string,
      sourceContainerId?: string,
      expectedTrashId?: string,
    ) => {
      const existingDocument = await resolveExplorerActionDocument({
        sourceContainerId,
        documentSummaries,
        loadDocumentSummary,
        documentId,
      });
      if (!existingDocument || !canWriteDocumentSummary(existingDocument)) {
        return null;
      }
      const admission = selfContactIdentityAdmission(
        rulesContext.selfContactIdentity,
      );
      if (!admission) return null;
      return admission.runWhenCurrent(() => {
        if (
          !canPurgeResolvedDocument({
            appData,
            document: existingDocument,
            nodes,
            rulesContext,
          })
        ) {
          return null;
        }
        return purgeExplorerNote({
          appData,
          expectedContainerId:
            sourceContainerId ?? existingDocument.containerId,
          ...(expectedTrashId !== undefined ? { expectedTrashId } : {}),
          note: existingDocument,
        });
      });
    },
    [appData, documentSummaries, loadDocumentSummary, nodes, rulesContext],
  );
}

/** An unfiled document has no current container rule to satisfy. */
function canLinkOutOfCurrentContainer(
  document: Pick<DocumentSummary, "containerId">,
  nodes: ReadonlyArray<ContainerNode>,
  rulesContext: ExplorerContainerRulesContext,
): boolean {
  if (document.containerId === null) return true;
  const currentContainer = nodes.find(
    (node) => node.id === document.containerId,
  );
  return (
    canWriteContainerNode(currentContainer) &&
    canLinkDocumentOutByRules(rulesContext, currentContainer)
  );
}

function useLinkDocumentAction(params: {
  appData: ContainerDocumentLinks;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  mergeDocumentSummary: MergeDocumentSummary;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  rulesContext: ExplorerContainerRulesContext;
  setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
}) {
  const {
    appData,
    documentSummaries,
    loadDocumentSummary,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    rulesContext,
    setLinkedContainerIdsForDocument,
  } = params;

  return useCallback(
    async (documentId: string, targetContainerId: string) => {
      if (!canMutateUnsyncedSelectedDocument(appData)) {
        return null;
      }

      const existingDocument = await resolveExplorerActionDocument({
        documentSummaries,
        loadDocumentSummary,
        documentId,
      });
      if (!existingDocument || !canWriteDocumentSummary(existingDocument)) {
        return null;
      }
      if (
        !canLinkOutOfCurrentContainer(existingDocument, nodes, rulesContext)
      ) {
        return null;
      }
      const targetContainer = nodes.find(
        (node) => node.id === targetContainerId,
      );
      // Enforce the same inbound-link rule the link-target dropdown applies, so a
      // move-only system folder such as Trash can never be linked into even if a
      // stale/forged target id reaches this action.
      if (
        !targetContainer ||
        !canLinkDocumentIntoContainerByRules(
          rulesContext,
          targetContainer,
          existingDocument,
        )
      ) {
        return null;
      }

      const linkedNote = await linkExplorerNote({
        appData,
        mergeDocumentSummary,
        note: existingDocument,
        setLinkedContainerIdsForDocument,
        targetContainerId,
      });
      if (linkedNote) {
        onDocumentLinksChanged([targetContainerId]);
      }

      return linkedNote;
    },
    [
      appData,
      documentSummaries,
      loadDocumentSummary,
      mergeDocumentSummary,
      nodes,
      onDocumentLinksChanged,
      rulesContext,
      setLinkedContainerIdsForDocument,
    ],
  );
}

function useUnlinkDocumentAction(params: {
  appData: ContainerDocumentLinks;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  mergeDocumentSummary: MergeDocumentSummary;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
}) {
  const {
    appData,
    documentSummaries,
    loadDocumentSummary,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    setLinkedContainerIdsForDocument,
  } = params;

  return useCallback(
    async (documentId: string, removedContainerId: string) => {
      if (!canMutateSelectedDocument(appData)) {
        return null;
      }

      const existingDocument = await resolveExplorerActionDocument({
        documentSummaries,
        loadDocumentSummary,
        documentId,
      });
      if (!existingDocument || !canWriteDocumentSummary(existingDocument)) {
        return null;
      }
      if (
        !canWriteContainerNode(
          nodes.find((node) => node.id === removedContainerId),
        )
      ) {
        return null;
      }

      const unlinkedNote = await unlinkExplorerLinkedNote({
        appData,
        mergeDocumentSummary,
        note: existingDocument,
        removedContainerId,
        setLinkedContainerIdsForDocument,
      });
      if (unlinkedNote) {
        onDocumentLinksChanged([removedContainerId]);
      }

      return unlinkedNote;
    },
    [
      appData,
      documentSummaries,
      loadDocumentSummary,
      mergeDocumentSummary,
      nodes,
      onDocumentLinksChanged,
      setLinkedContainerIdsForDocument,
    ],
  );
}

function useActivateLinkedDocumentAction(params: {
  appData: ContainerDocumentLinks;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  loadDocumentSummary: LoadExplorerDocumentSummary;
  mergeDocumentSummary: MergeDocumentSummary;
}) {
  const {
    appData,
    documentSummaries,
    loadDocumentSummary,
    mergeDocumentSummary,
  } = params;

  return useCallback(
    async (documentId: string, targetContainerId: string) => {
      if (appData.infra.dbStatus !== "ready") {
        return null;
      }

      const existingDocument = await resolveExplorerActionDocument({
        documentSummaries,
        loadDocumentSummary,
        documentId,
      });
      if (!existingDocument) {
        return null;
      }

      return activateExplorerLinkedNote({
        appData,
        mergeDocumentSummary,
        note: existingDocument,
        targetContainerId,
      });
    },
    [appData, documentSummaries, loadDocumentSummary, mergeDocumentSummary],
  );
}

// Each sub-hook's params are a structural subset of these, so the one params
// object flows through unchanged.
export function useSelectedDocumentActions(params: MoveDocumentActionParams) {
  return {
    activateLinkedDocument: useActivateLinkedDocumentAction(params),
    linkDocument: useLinkDocumentAction(params),
    moveDocument: useMoveDocumentAction(params),
    purgeDocument: usePurgeDocumentAction(params),
    unlinkDocument: useUnlinkDocumentAction(params),
  };
}
