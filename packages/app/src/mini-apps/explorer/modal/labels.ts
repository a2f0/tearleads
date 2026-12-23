import { ContainerPathTooDeepError } from "@tearleads/client-sdk";
import { isFolderKeyNotRenewedError } from "@tearleads/client-sdk/engine-workflows";
import { EXPLORER_LABELS } from "../labels";
import type { ExplorerModalState } from "./types";

// One failure sentence per modal mode; the user-facing error ends with "." and
// the console log ends with ":" (the thrown error follows it).
const EXPLORER_MODAL_FAILURES: Record<ExplorerModalState["mode"], string> = {
  "copy-document": "Failed to save a copy of document",
  "create-child": "Failed to create child container",
  "discard-local-document": "Failed to discard local copy",
  "empty-trash": "Failed to empty the Trash",
  "link-document": "Failed to link document",
  move: "Failed to move container",
  "move-document": "Failed to move document",
  purge: "Failed to delete container forever",
  rename: "Failed to rename container",
  "share-peer": "Failed to share container with peer",
};

// Why confirming a deletion deletes nothing: the folder, or the user's access to
// it, can change while the dialog is open.
export const EXPLORER_DELETION_REFUSALS = {
  cannotEmptyTrash:
    "You can no longer empty this Trash, so nothing was deleted.",
  noPermission: "You no longer have permission to delete this folder.",
  notInTrash: "This folder is no longer in Trash, so nothing was deleted.",
} as const;

export function getExplorerModalError(
  mode: ExplorerModalState["mode"],
  error?: unknown,
): string {
  if (error instanceof ContainerPathTooDeepError)
    return EXPLORER_LABELS.folderNestedTooDeeply;
  if (isFolderKeyNotRenewedError(error))
    return EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey;
  return `${EXPLORER_MODAL_FAILURES[mode]}.`;
}

export function getExplorerModalLog(mode: ExplorerModalState["mode"]): string {
  return `${EXPLORER_MODAL_FAILURES[mode]}:`;
}

export function getExplorerModalTitle(modalState: ExplorerModalState): string {
  switch (modalState.mode) {
    case "copy-document":
      return "Save a Copy";
    case "discard-local-document":
      return modalState.discardKind === "local-edits"
        ? EXPLORER_LABELS.writeQueueDiscardConfirmTitle
        : EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmTitle;
    case "empty-trash":
      return "Empty Trash";
    case "link-document":
      return "Link Document";
    case "move":
      return "Move Container";
    case "move-document":
      return modalState.excludeTrash ? "Restore Document" : "Move Document";
    case "purge":
      return "Delete Container Forever";
    case "share-peer":
      return "Share Container";
    case "rename":
      return "Rename Container";
    case "create-child":
      return EXPLORER_LABELS.createChildFolderAction;
  }
}

export function getExplorerModalSubmitLabel(
  modalState: ExplorerModalState,
  isSubmittingModal: boolean,
): string {
  if (!isSubmittingModal) {
    switch (modalState.mode) {
      case "copy-document":
        return "Save Copy";
      case "discard-local-document":
        return modalState.discardKind === "local-edits"
          ? EXPLORER_LABELS.writeQueueDiscardAction
          : EXPLORER_LABELS.documentDiscardLocalCopyAction;
      case "empty-trash":
        return EXPLORER_LABELS.containerEmptyTrashAction;
      case "link-document":
        return "Link";
      case "move":
        return "Move";
      case "move-document":
        return modalState.excludeTrash ? "Restore" : "Move";
      case "purge":
        return "Delete Forever";
      case "share-peer":
        return "Share";
      case "rename":
        return "Rename";
      case "create-child":
        return "Create";
    }
  }

  switch (modalState.mode) {
    case "copy-document":
      return "Saving...";
    case "discard-local-document":
      return "Discarding...";
    case "empty-trash":
      return "Emptying...";
    case "link-document":
      return "Linking...";
    case "move":
      return "Moving...";
    case "move-document":
      return modalState.excludeTrash ? "Restoring..." : "Moving...";
    case "purge":
      return "Deleting...";
    case "share-peer":
      return "Sharing...";
    case "rename":
      return "Renaming...";
    case "create-child":
      return "Creating...";
  }
}

export function isExplorerModalSubmitDisabled(params: {
  draftName: string;
  draftTargetContainerId: string;
  isSubmittingModal: boolean;
  modalState: ExplorerModalState;
  peerUserId: string | null;
}): boolean {
  const {
    draftName,
    draftTargetContainerId,
    isSubmittingModal,
    modalState,
    peerUserId,
  } = params;
  if (isSubmittingModal) {
    return true;
  }

  const nameIsRequired =
    modalState.mode === "create-child" || modalState.mode === "rename";
  if (nameIsRequired && draftName.trim().length === 0) {
    return true;
  }

  if (
    (modalState.mode === "copy-document" ||
      modalState.mode === "link-document" ||
      modalState.mode === "move" ||
      modalState.mode === "move-document") &&
    draftTargetContainerId.length === 0
  ) {
    return true;
  }

  if (modalState.mode === "share-peer" && !peerUserId) {
    return true;
  }

  return false;
}
