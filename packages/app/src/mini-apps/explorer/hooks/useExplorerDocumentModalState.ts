import type { DocumentSummary } from "@tearleads/client-sdk";
import { useExplorerModalController } from "../modal/controller";
import type {
  ExplorerModalController,
  ExplorerModalMutationParams,
} from "../modal/types";
import type { ExplorerContainerRulesContext } from "../model/containerRules";
import type {
  ExplorerDocumentMutationAction,
  ExplorerModelExplorer,
} from "./explorerModelTypes";

export type ExplorerDocumentModalState = ExplorerModalController;

export function useExplorerDocumentModalState(params: {
  copyDocument?: ExplorerModalMutationParams["copyDocument"];
  discardLocalDocument?: ExplorerModalMutationParams["discardLocalDocument"];
  explorer: ExplorerModelExplorer;
  linkDocument: ExplorerDocumentMutationAction;
  logError: (message: string | Error, cause?: unknown) => void;
  moveDocument: ExplorerDocumentMutationAction;
  canShareWithPeer: boolean;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  online: boolean;
  peerUserId: string | null;
  rulesContext: ExplorerContainerRulesContext;
  setSelectedId: (id: string | null) => void;
  selectionExpandNode: (nodeId: string) => void;
  shareWithUser: ExplorerModelExplorer["shareWithUser"];
  startContainerPurge: (containerId: string) => void;
  startEmptyTrash: (trashContainerId: string) => void;
}): ExplorerDocumentModalState {
  const {
    copyDocument,
    discardLocalDocument,
    explorer,
    linkDocument,
    logError,
    moveDocument,
    canShareWithPeer,
    documentSummaries,
    linkedContainerIdsByDocumentId,
    online,
    peerUserId,
    rulesContext,
    setSelectedId,
    selectionExpandNode,
    shareWithUser,
    startContainerPurge,
    startEmptyTrash,
  } = params;

  return useExplorerModalController({
    copyDocument,
    createChild: explorer.createChild,
    discardLocalDocument,
    expandNode: selectionExpandNode,
    linkDocument,
    logError,
    moveContainer: explorer.moveContainer,
    moveDocument,
    nodes: explorer.nodes,
    documentSummaries,
    linkedContainerIdsByDocumentId,
    canShareWithPeer,
    online,
    peerUserId,
    startContainerPurge,
    startEmptyTrash,
    renameContainer: explorer.renameContainer,
    rulesContext,
    setSelectedId,
    shareWithUser,
  });
}
