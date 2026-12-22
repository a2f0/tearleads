import { isContainerUnderTrash } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { isIgnorableDatabaseWorkerError } from "../../../stores/explorer/documentRuntime";
import {
  canEmptyTrashContainerByRules,
  canPurgeContainerByRules,
} from "../model/containerRules";
import {
  EXPLORER_DELETION_REFUSALS,
  getExplorerModalError,
  getExplorerModalLog,
} from "./labels";
import type { ExplorerModalMutationParams, ExplorerModalState } from "./types";

export interface ExplorerModalSubmitParams extends ExplorerModalMutationParams {
  clearModal: () => void;
  draftName: string;
  draftTargetContainerId: string;
  modalState: ExplorerModalState | null;
  setBackgroundActionError: (error: string | null) => void;
  setModalError: (error: string | null) => void;
}

/** Why "Delete Forever" may not start now, or null if it may. */
function explorerPurgeRefusal(
  { nodes, online, rulesContext }: ExplorerModalSubmitParams,
  container: ContainerNode | undefined,
): string | null {
  // Permanent deletion is online-only (there is no offline delete outbox — moves
  // to Trash are the reversible, offline-capable path). Fail fast with a clear
  // message rather than opening the progress modal only to have it fail.
  if (!online) return "You must be online to permanently delete this folder.";
  // The folder can have been restored while the dialog was open, also on another
  // device. The engine deletes a folder wherever it is, so apply the rule by
  // which the menu offers this once more.
  if (canPurgeContainerByRules(rulesContext, nodes, container)) return null;
  return isContainerUnderTrash(nodes, container?.id, rulesContext)
    ? EXPLORER_DELETION_REFUSALS.noPermission
    : EXPLORER_DELETION_REFUSALS.notInTrash;
}

function submitExplorerPurgeModal(
  params: ExplorerModalSubmitParams,
  containerId: string,
) {
  const container = params.nodes.find((node) => node.id === containerId);
  const refusal = explorerPurgeRefusal(params, container);
  if (refusal !== null) {
    params.setBackgroundActionError(refusal);
  } else {
    // Re-select the folder's parent so the detail pane doesn't linger on the
    // subtree being torn down, then hand off to the long-running purge run
    // (which owns the progress + cancel modal) and close this confirm modal.
    params.setSelectedId(container?.parentId ?? null);
    params.startContainerPurge(containerId);
  }
  params.clearModal();
}

function submitExplorerEmptyTrashModal(
  params: ExplorerModalSubmitParams,
  trashContainerId: string,
) {
  const trash = params.nodes.find((node) => node.id === trashContainerId);
  if (!params.online) {
    params.setBackgroundActionError("You must be online to empty the Trash.");
  } else if (canEmptyTrashContainerByRules(params.rulesContext, trash)) {
    params.startEmptyTrash(trashContainerId);
  } else {
    // The organization or its Trash changed while the dialog was open.
    params.setBackgroundActionError(
      EXPLORER_DELETION_REFUSALS.cannotEmptyTrash,
    );
  }
  params.clearModal();
}

async function submitExplorerMoveModal(params: {
  clearModal: () => void;
  modalState: { mode: "move"; nodeId: string };
  moveContainer: (
    containerId: string,
    parentId: string,
  ) => Promise<ContainerNode | null>;
  setModalError: (error: string | null) => void;
  setSelectedId: (id: string | null) => void;
  targetContainerId: string;
}) {
  const {
    clearModal,
    modalState,
    moveContainer,
    setModalError,
    setSelectedId,
    targetContainerId,
  } = params;

  if (!targetContainerId) {
    setModalError("Choose a destination container.");
    return;
  }

  const movedNode = await moveContainer(modalState.nodeId, targetContainerId);
  if (!movedNode) {
    setModalError("Failed to move container.");
    return;
  }

  setSelectedId(movedNode.id);
  clearModal();
}

async function submitExplorerShareModal(params: {
  canShareWithPeer: boolean;
  clearModal: () => void;
  modalState: { mode: "share-peer"; nodeId: string };
  peerUserId: string | null;
  setModalError: (error: string | null) => void;
  shareWithUser: ExplorerModalMutationParams["shareWithUser"];
}) {
  const {
    canShareWithPeer,
    clearModal,
    modalState,
    peerUserId,
    setModalError,
    shareWithUser,
  } = params;
  if (!canShareWithPeer) {
    setModalError("Peer sharing is not available.");
    return;
  }

  if (!peerUserId) {
    setModalError("No peer user is available.");
    return;
  }

  // The peer prompt names no permission, so it grants the default write.
  const shared = await shareWithUser(modalState.nodeId, peerUserId, "write");
  if (!shared) {
    setModalError("Failed to share container with peer.");
    return;
  }

  clearModal();
}

async function submitExplorerNameModal(params: {
  clearModal: () => void;
  createChild: (
    parentId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  draftName: string;
  expandNode: (nodeId: string) => void;
  modalState:
    | { mode: "create-child"; nodeId: string }
    | { mode: "rename"; nodeId: string };
  renameContainer: (
    containerId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  setModalError: (error: string | null) => void;
  setSelectedId: (id: string | null) => void;
}) {
  const {
    clearModal,
    createChild,
    draftName,
    expandNode,
    modalState,
    renameContainer,
    setModalError,
    setSelectedId,
  } = params;
  const trimmedName = draftName.trim();
  const nextNode =
    modalState.mode === "create-child"
      ? await createChild(modalState.nodeId, trimmedName)
      : await renameContainer(modalState.nodeId, trimmedName);
  if (!nextNode) {
    setModalError(getExplorerModalError(modalState.mode));
    return;
  }

  setSelectedId(nextNode.id);
  if (modalState.mode === "create-child") {
    expandNode(modalState.nodeId);
  }
  clearModal();
}

function submitExplorerMoveDocumentModal(params: {
  clearModal: () => void;
  linkDocument: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  logError: (message: string | Error, cause?: unknown) => void;
  modalState:
    | { mode: "link-document"; documentLocalId: string }
    | { mode: "move-document"; documentLocalId: string };
  moveDocument: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  setBackgroundActionError: (error: string | null) => void;
  setModalError: (error: string | null) => void;
  setSelectedId: (id: string | null) => void;
  targetContainerId: string;
}) {
  const {
    clearModal,
    linkDocument,
    logError,
    modalState,
    moveDocument,
    setBackgroundActionError,
    setModalError,
    setSelectedId,
    targetContainerId,
  } = params;

  if (!targetContainerId) {
    setModalError("Choose a destination container.");
    return;
  }

  const movedDocumentPromise =
    modalState.mode === "link-document"
      ? linkDocument(modalState.documentLocalId, targetContainerId)
      : moveDocument(modalState.documentLocalId, targetContainerId);
  setSelectedId(modalState.documentLocalId);
  void movedDocumentPromise
    .then((movedDocument) => {
      if (movedDocument) {
        if (movedDocument.id !== modalState.documentLocalId) {
          setSelectedId(movedDocument.id);
        }
        return;
      }

      // A resolved null is the mutation's own "refused" answer, not a throw:
      // the banner already says so, and the local log keeps the trail.
      const message = getExplorerModalError(modalState.mode);
      setBackgroundActionError(message);
      logError(message);
    })
    .catch((error: unknown) => {
      setBackgroundActionError(getExplorerModalError(modalState.mode));
      if (!isIgnorableDatabaseWorkerError(error)) {
        logError(getExplorerModalLog(modalState.mode), error);
      }
    });
  clearModal();
}

async function submitExplorerCopyDocumentModal(params: {
  clearModal: () => void;
  copyDocument: ExplorerModalMutationParams["copyDocument"];
  modalState: { mode: "copy-document"; documentLocalId: string };
  setBackgroundActionError: (error: string | null) => void;
  setModalError: (error: string | null) => void;
  targetContainerId: string;
}) {
  if (!params.targetContainerId) {
    params.setModalError("Choose a destination container.");
    return;
  }
  if (!params.copyDocument) {
    params.setModalError(getExplorerModalError("copy-document"));
    return;
  }
  const copied = await params.copyDocument(
    params.modalState.documentLocalId,
    params.targetContainerId,
  );
  if (!copied) {
    params.setModalError(getExplorerModalError("copy-document"));
    return;
  }
  if (copied.skippedAttachmentNames.length > 0) {
    params.setBackgroundActionError(
      `Saved a copy, but ${copied.skippedAttachmentNames.length} attachment${copied.skippedAttachmentNames.length === 1 ? "" : "s"} could not be copied: ${copied.skippedAttachmentNames.join(", ")}.`,
    );
  }
  params.clearModal();
}

async function submitExplorerDiscardLocalDocumentModal(params: {
  clearModal: () => void;
  discardLocalDocument: ExplorerModalMutationParams["discardLocalDocument"];
  modalState: {
    discardKind: "local-edits" | "local-copy";
    mode: "discard-local-document";
    documentLocalId: string;
  };
  setModalError: (error: string | null) => void;
}) {
  if (!params.discardLocalDocument) {
    params.setModalError(getExplorerModalError("discard-local-document"));
    return;
  }
  const discarded = await params.discardLocalDocument(
    params.modalState.documentLocalId,
    params.modalState.discardKind,
  );
  if (!discarded) {
    params.setModalError(getExplorerModalError("discard-local-document"));
    return;
  }
  params.clearModal();
}

async function submitExplorerDocumentModalAction(
  params: ExplorerModalSubmitParams,
  modalState: Extract<
    NonNullable<ExplorerModalSubmitParams["modalState"]>,
    {
      mode:
        | "copy-document"
        | "discard-local-document"
        | "link-document"
        | "move-document";
    }
  >,
) {
  switch (modalState.mode) {
    case "copy-document":
      await submitExplorerCopyDocumentModal({
        clearModal: params.clearModal,
        copyDocument: params.copyDocument,
        modalState,
        setBackgroundActionError: params.setBackgroundActionError,
        setModalError: params.setModalError,
        targetContainerId: params.draftTargetContainerId,
      });
      return;
    case "discard-local-document":
      await submitExplorerDiscardLocalDocumentModal({
        clearModal: params.clearModal,
        discardLocalDocument: params.discardLocalDocument,
        modalState,
        setModalError: params.setModalError,
      });
      return;
    case "link-document":
    case "move-document":
      submitExplorerMoveDocumentModal({
        clearModal: params.clearModal,
        linkDocument: params.linkDocument,
        logError: params.logError,
        modalState,
        moveDocument: params.moveDocument,
        setBackgroundActionError: params.setBackgroundActionError,
        setModalError: params.setModalError,
        setSelectedId: params.setSelectedId,
        targetContainerId: params.draftTargetContainerId,
      });
      return;
  }
}

export async function submitExplorerModalAction(
  params: ExplorerModalSubmitParams,
) {
  const { modalState } = params;
  if (!modalState) return;

  switch (modalState.mode) {
    case "copy-document":
    case "discard-local-document":
    case "link-document":
    case "move-document":
      await submitExplorerDocumentModalAction(params, modalState);
      return;
    case "create-child":
    case "rename":
      await submitExplorerNameModal({
        clearModal: params.clearModal,
        createChild: params.createChild,
        draftName: params.draftName,
        expandNode: params.expandNode,
        modalState,
        renameContainer: params.renameContainer,
        setModalError: params.setModalError,
        setSelectedId: params.setSelectedId,
      });
      return;
    case "purge":
      submitExplorerPurgeModal(params, modalState.nodeId);
      return;
    case "empty-trash":
      submitExplorerEmptyTrashModal(params, modalState.nodeId);
      return;
    case "move":
      await submitExplorerMoveModal({
        clearModal: params.clearModal,
        modalState,
        moveContainer: params.moveContainer,
        setModalError: params.setModalError,
        setSelectedId: params.setSelectedId,
        targetContainerId: params.draftTargetContainerId,
      });
      return;
    case "share-peer":
      await submitExplorerShareModal({
        canShareWithPeer: params.canShareWithPeer,
        clearModal: params.clearModal,
        modalState,
        peerUserId: params.peerUserId,
        setModalError: params.setModalError,
        shareWithUser: params.shareWithUser,
      });
      return;
  }
}
