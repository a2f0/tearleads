import type {
  ContainerDocumentLinks,
  ContainerNode,
  DocumentSummary,
  MergeDocumentSummary,
  SetLinkedContainerIdsForDocument,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import { selfContactIdentityAdmission } from "../../../stores/contacts/currentSelfContactIdentityState";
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

/**
 * Finds the document an action names. One reached through a folder has to be in
 * that folder still; any other may come from the summaries already on screen.
 */
type FindActionDocument = (
  documentId: string,
  sourceContainerId?: string | null,
) => Promise<DocumentSummary | null>;

function useFindActionDocument(
  documentSummaries: ReadonlyArray<DocumentSummary>,
  loadDocumentSummary: LoadExplorerDocumentSummary,
): FindActionDocument {
  return useCallback(
    async (documentId, sourceContainerId) => {
      if (sourceContainerId != null) {
        const placed = await loadDocumentSummary(documentId, sourceContainerId);
        return placed?.containerId ===
          explorerDocumentQueryContainerId(sourceContainerId)
          ? placed
          : null;
      }
      return (
        getDocumentByLocalId(documentSummaries, documentId) ??
        (await loadDocumentSummary(documentId))
      );
    },
    [documentSummaries, loadDocumentSummary],
  );
}

/** {@link FindActionDocument}, for what only a document's writers may do. */
async function findWritableDocument(
  findDocument: FindActionDocument,
  ...target: Parameters<FindActionDocument>
): Promise<DocumentSummary | null> {
  const document = await findDocument(...target);
  return document && canWriteDocumentSummary(document) ? document : null;
}

export interface SelectedDocumentActionParams {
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

type DocumentActionParams = SelectedDocumentActionParams & {
  readonly findDocument: FindActionDocument;
};

/** A document that its viewer may move, unless what holds it is in doubt. */
async function findMovableDocument(
  {
    findDocument,
    linkedContainerIdsByDocumentId,
    loadOrphanedDocumentSummary,
  }: Pick<
    DocumentActionParams,
    | "findDocument"
    | "linkedContainerIdsByDocumentId"
    | "loadOrphanedDocumentSummary"
  >,
  ...target: Parameters<FindActionDocument>
): Promise<DocumentSummary | null> {
  const document = await findWritableDocument(findDocument, ...target);
  if (!document) return null;
  if (document.containerId === null) {
    const scopedOrphan = await loadOrphanedDocumentSummary(document.id);
    if (!scopedOrphan || scopedOrphan.documentId !== document.documentId) {
      return null;
    }
  }
  return canRecoverNullContainerDocument(
    document,
    linkedContainerIdsByDocumentId,
  )
    ? document
    : null;
}

function useMoveDocumentAction(params: DocumentActionParams) {
  const {
    appData,
    expandNode,
    findDocument,
    linkedContainerIdsByDocumentId,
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
      const document = await findMovableDocument(
        {
          findDocument,
          linkedContainerIdsByDocumentId,
          loadOrphanedDocumentSummary,
        },
        documentId,
        options?.sourceContainerId,
      );
      const admission = selfContactIdentityAdmission(
        rulesContext.selfContactIdentity,
      );
      if (!document || !admission) {
        return null;
      }
      return admission.runWhenCurrent(async () => {
        if (
          !canMoveExplorerActionDocument({
            appData,
            document,
            nodes,
            rulesContext,
            targetContainerId,
          })
        ) {
          return null;
        }

        const moveResult = await appData.moveDocumentToContainer({
          expandNode,
          mergeDocumentSummary,
          note: document,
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
              document.containerId,
              options?.sourceContainerId,
            ].filter((id): id is string => typeof id === "string"),
          );
        }

        return moveResult.note;
      });
    },
    [
      appData,
      expandNode,
      findDocument,
      linkedContainerIdsByDocumentId,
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
    ? appData.canMutateUnsyncedDocumentLinks
    : appData.canMutateDocumentLinks;
}

function usePurgeDocumentAction(params: DocumentActionParams) {
  const { appData, findDocument, nodes, rulesContext } = params;

  return useCallback(
    async (
      documentId: string,
      sourceContainerId?: string,
      expectedTrashId?: string,
    ) => {
      const document = await findWritableDocument(
        findDocument,
        documentId,
        sourceContainerId,
      );
      if (!document) return null;
      const admission = selfContactIdentityAdmission(
        rulesContext.selfContactIdentity,
      );
      if (!admission) return null;
      return admission.runWhenCurrent(() =>
        canPurgeResolvedDocument({ appData, document, nodes, rulesContext })
          ? appData.purgeDocument({
              expectedContainerId: sourceContainerId ?? document.containerId,
              expectedTrashId,
              note: document,
            })
          : null,
      );
    },
    [appData, findDocument, nodes, rulesContext],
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

/**
 * A document's folders, one added or removed at a time. Either way the document
 * comes back with the folders it then has, and the folder that changed is told.
 */
function useDocumentLinkActions(params: DocumentActionParams) {
  const {
    appData,
    findDocument,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    rulesContext,
    setLinkedContainerIdsForDocument,
  } = params;

  const changeLink = useCallback(
    async (
      containerId: string,
      change: (stores: {
        mergeDocumentSummary: MergeDocumentSummary;
        setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
      }) => Promise<DocumentSummary | null>,
    ) => {
      const document = await change({
        mergeDocumentSummary,
        setLinkedContainerIdsForDocument,
      });
      if (document) onDocumentLinksChanged([containerId]);
      return document;
    },
    [
      mergeDocumentSummary,
      onDocumentLinksChanged,
      setLinkedContainerIdsForDocument,
    ],
  );

  const linkDocument = useCallback(
    async (documentId: string, targetContainerId: string) => {
      if (!appData.canMutateUnsyncedDocumentLinks) return null;
      const note = await findWritableDocument(findDocument, documentId);
      if (!note || !canLinkOutOfCurrentContainer(note, nodes, rulesContext)) {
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
          note,
        )
      ) {
        return null;
      }
      return changeLink(targetContainerId, (stores) =>
        appData.linkDocumentToContainer({ ...stores, note, targetContainerId }),
      );
    },
    [appData, changeLink, findDocument, nodes, rulesContext],
  );

  const unlinkDocument = useCallback(
    async (documentId: string, removedContainerId: string) => {
      if (!appData.canMutateDocumentLinks) return null;
      const note = await findWritableDocument(findDocument, documentId);
      if (
        !note ||
        !canWriteContainerNode(
          nodes.find((node) => node.id === removedContainerId),
        )
      ) {
        return null;
      }
      return changeLink(removedContainerId, (stores) =>
        appData.unlinkDocumentFromContainer({
          ...stores,
          note,
          removedContainerId,
        }),
      );
    },
    [appData, changeLink, findDocument, nodes],
  );

  return { linkDocument, unlinkDocument };
}

function useActivateLinkedDocumentAction(params: DocumentActionParams) {
  const { appData, findDocument, mergeDocumentSummary } = params;

  return useCallback(
    async (documentId: string, targetContainerId: string) => {
      if (appData.infra.dbStatus !== "ready") return null;
      const note = await findDocument(documentId);
      return (
        note &&
        appData.setActiveDocumentContainer({
          mergeDocumentSummary,
          note,
          targetContainerId,
        })
      );
    },
    [appData, findDocument, mergeDocumentSummary],
  );
}

export function useSelectedDocumentActions(
  params: SelectedDocumentActionParams,
) {
  const findDocument = useFindActionDocument(
    params.documentSummaries,
    params.loadDocumentSummary,
  );
  const actionParams = { ...params, findDocument };
  return {
    ...useDocumentLinkActions(actionParams),
    activateLinkedDocument: useActivateLinkedDocumentAction(actionParams),
    moveDocument: useMoveDocumentAction(actionParams),
    purgeDocument: usePurgeDocumentAction(actionParams),
  };
}
