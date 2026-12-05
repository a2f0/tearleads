import type {
  ContainerNode,
  ContainerShareAccessLevel,
  DocumentSummary,
} from "@tearleads/client-sdk";
import type { Dispatch, FormEvent, RefObject, SetStateAction } from "react";
import type { ExplorerContainerRulesContext } from "../model/containerRules";
import type { MoveTargetOption } from "../model/targetOptions";

export type ExplorerModalState =
  | { mode: "copy-document"; documentLocalId: string }
  | { mode: "create-child"; nodeId: string }
  | {
      mode: "discard-local-document";
      documentLocalId: string;
      discardKind: "local-edits" | "local-copy";
    }
  | { mode: "empty-trash"; nodeId: string }
  | { mode: "link-document"; documentLocalId: string }
  | { mode: "move"; nodeId: string }
  | {
      mode: "move-document";
      documentLocalId: string;
      excludeTrash?: boolean | undefined;
    }
  | { mode: "purge"; nodeId: string }
  | { mode: "rename"; nodeId: string }
  | { mode: "share-peer"; nodeId: string };

// Mutation actions and connectivity state shared by the modal controller and
// the submit dispatcher (actions.ts), so the two param types cannot drift.
export interface ExplorerModalMutationParams {
  // Reports a thrown mutation off the device; the modal's own labels are
  // fixed literals, so nothing user-typed reaches diagnostics.
  logError: (message: string | Error, cause?: unknown) => void;
  copyDocument?:
    | ((
        documentId: string,
        targetContainerId: string,
      ) => Promise<{
        skippedAttachmentNames: ReadonlyArray<string>;
        summary: DocumentSummary;
      } | null>)
    | undefined;
  createChild: (
    parentId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  discardLocalDocument?:
    | ((
        documentId: string,
        expectedKind?: "local-edits" | "local-copy",
      ) => Promise<boolean>)
    | undefined;
  expandNode: (nodeId: string) => void;
  linkDocument: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  moveContainer: (
    containerId: string,
    parentId: string,
  ) => Promise<ContainerNode | null>;
  moveDocument: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  canShareWithPeer: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  // Whether the client currently has connectivity. Permanent deletion (purge) is
  // online-only — it has no offline outbox — so the purge submit uses this to
  // surface a clear "must be online" message instead of a generic failure.
  online: boolean;
  peerUserId: string | null;
  // Kick off the long-running "Delete Forever" purge run (which owns the progress
  // + cancel modal). Fire-and-forget from the confirm modal's perspective — the
  // run reports its own progress; the confirm modal just closes.
  startContainerPurge: (containerId: string) => void;
  startEmptyTrash: (trashContainerId: string) => void;
  renameContainer: (
    containerId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  setSelectedId: (id: string | null) => void;
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerShareAccessLevel,
  ) => Promise<boolean>;
}

export interface ExplorerModalControllerParams
  extends ExplorerModalMutationParams {
  documentSummaries: ReadonlyArray<DocumentSummary>;
  rulesContext: ExplorerContainerRulesContext;
  // Linked containers per document id, so link targets are computed for whatever
  // document a modal operates on (selection or right-clicked row) rather than a
  // single pre-selected document.
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface ExplorerModalController {
  backgroundActionError: string | null;
  closeModal: () => void;
  draftName: string;
  draftTargetContainerId: string;
  handleModalSubmit: (event: FormEvent<HTMLFormElement>) => void;
  isSubmittingModal: boolean;
  modalError: string | null;
  modalState: ExplorerModalState | null;
  moveTargetOptions: ReadonlyArray<MoveTargetOption>;
  nameInputRef: RefObject<HTMLInputElement | null>;
  openCopyDocumentModal: (documentLocalId: string) => void;
  openCreateChildModal: (nodeId: string) => void;
  openDiscardLocalDocumentModal: (
    documentLocalId: string,
    discardKind?: "local-edits" | "local-copy",
  ) => void;
  openEmptyTrashModal: (nodeId: string) => void;
  openLinkDocumentModal: (documentLocalId: string) => void;
  openMoveDocumentModal: (documentLocalId: string) => void;
  openRestoreDocumentModal: (documentLocalId: string) => void;
  openMoveModal: (nodeId: string) => void;
  openPurgeModal: (nodeId: string) => void;
  openRenameModal: (nodeId: string) => void;
  openSharePeerModal: (nodeId: string) => void;
  /** The explorer banner for refusals outside a modal (e.g. Move to Trash). */
  setBackgroundActionError: (error: string | null) => void;
  setDraftName: Dispatch<SetStateAction<string>>;
  setDraftTargetContainerId: Dispatch<SetStateAction<string>>;
  setModalError: Dispatch<SetStateAction<string | null>>;
  targetSelectRef: RefObject<HTMLButtonElement | null>;
}
