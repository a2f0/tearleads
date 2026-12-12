import {
  ArrowSquareOutIcon,
  ArrowsOutCardinalIcon,
  ClockCounterClockwiseIcon,
  DownloadSimpleIcon,
  FilePlusIcon,
  InfoIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
  TrashIcon,
  WarningCircleIcon,
} from "../../../components/icons/themedIcons";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../labels";
import {
  type ExplorerActionBindings,
  type ExplorerActionDefinition,
  type ExplorerActionLayoutEntry,
  type ExplorerActionSurface,
  type ResolvedExplorerAction,
  resolveExplorerActions,
} from "./explorerActions";

/** What a document lets its viewer do. */
export type ExplorerDocumentCapability =
  | "copy"
  | "delete"
  | "discard"
  | "download"
  | "editContact"
  | "link"
  | "move"
  | "open"
  | "purge";

/** The document an action runs on, and the folder it was reached through. */
export interface ExplorerDocumentActionTarget {
  readonly containerId: string;
  readonly localId: string;
}

/** Every document action. */
export const EXPLORER_DOCUMENT_ACTIONS = {
  copy: {
    diagnosticAction: "create",
    icon: FilePlusIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentSaveCopyAction,
    requires: "copy",
  },
  copyIdentityLink: { kind: "copy-identity-link" },
  delete: {
    diagnosticAction: "move-to-trash",
    icon: TrashIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentDeleteAction,
    requires: "delete",
  },
  discardLocalCopy: {
    diagnosticAction: "delete",
    icon: TrashIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentDiscardLocalCopyAction,
    requires: "discard",
  },
  download: {
    diagnosticAction: "export",
    icon: DownloadSimpleIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentDownloadAction,
    requires: "download",
  },
  editContact: {
    diagnosticAction: "edit",
    icon: PencilSimpleIcon,
    kind: "command",
    label: "Edit",
    requires: "editContact",
  },
  favorite: { kind: "favorite" },
  getInfo: {
    icon: InfoIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentInfoGetInfoAction,
    requires: null,
    toolbar: { penultimate: true, priority: 300 },
  },
  history: {
    icon: ClockCounterClockwiseIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentHistoryAction,
    requires: null,
    // Below the document type's own actions.
    toolbar: { priority: 90 },
  },
  link: {
    diagnosticAction: "share",
    icon: LinkSimpleIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentLinkAction,
    requires: "link",
    toolbar: { priority: 200 },
  },
  move: {
    diagnosticAction: "move",
    icon: ArrowsOutCardinalIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentMoveAction,
    requires: "move",
    toolbar: { priority: 110 },
  },
  moveToFolder: {
    diagnosticAction: "move",
    icon: ArrowsOutCardinalIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentMoveToFolderAction,
    requires: "move",
  },
  open: {
    icon: ArrowSquareOutIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentOpenAction,
    requires: "open",
  },
  purge: {
    diagnosticAction: "delete",
    icon: WarningCircleIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentPurgeAction,
    requires: "purge",
  },
} as const satisfies Readonly<
  Record<string, ExplorerActionDefinition<ExplorerDocumentCapability>>
>;

type DocumentActions = typeof EXPLORER_DOCUMENT_ACTIONS;

/** A document in a folder, or one in the Recovery collection. */
export type ExplorerDocumentKind = "filed" | "orphaned";

/**
 * Which actions each kind of document offers, in menu order, and where: the
 * document's ⋮ and right-click menu, the toolbar while it is selected, or
 * both.
 */
export const EXPLORER_DOCUMENT_ACTION_LAYOUTS = {
  filed: [
    { action: "getInfo", placement: "menu" },
    { action: "favorite", placement: "menu" },
    { action: "editContact", placement: "menu" },
    { action: "copyIdentityLink", placement: "menu" },
    { action: "download", placement: "menu" },
    { action: "link", placement: "menu-and-toolbar" },
    { action: "move", placement: "menu-and-toolbar" },
    { action: "delete", placement: "menu" },
    { action: "purge", placement: "menu" },
    { action: "history", placement: "toolbar" },
  ],
  orphaned: [
    { action: "open", placement: "menu" },
    { action: "moveToFolder", placement: "menu" },
    { action: "copy", placement: "menu" },
    { action: "getInfo", placement: "menu" },
    { action: "discardLocalCopy", placement: "menu" },
    { action: "link", placement: "toolbar" },
    { action: "move", placement: "toolbar" },
    { action: "history", placement: "toolbar" },
  ],
} as const satisfies Readonly<
  Record<
    ExplorerDocumentKind,
    ReadonlyArray<ExplorerActionLayoutEntry<DocumentActions>>
  >
>;

export type ExplorerDocumentActionBindings<
  Surface extends ExplorerActionSurface,
> = ExplorerActionBindings<
  DocumentActions,
  typeof EXPLORER_DOCUMENT_ACTION_LAYOUTS,
  Surface,
  ExplorerDocumentActionTarget
>;

/** The kind of document a menu or toolbar reached through `containerId`. */
export function getExplorerDocumentKind(
  containerId: string | null,
): ExplorerDocumentKind {
  return containerId !== null && isExplorerOrphanedDocumentsId(containerId)
    ? "orphaned"
    : "filed";
}

/** A document kind's actions on one surface, bound to its runners. */
export function getExplorerDocumentActions<
  Surface extends ExplorerActionSurface,
>(
  kind: ExplorerDocumentKind,
  surface: Surface,
  bindings: ExplorerDocumentActionBindings<Surface>,
): ResolvedExplorerAction<ExplorerDocumentActionTarget>[] {
  return resolveExplorerActions({
    bindings,
    definitions: EXPLORER_DOCUMENT_ACTIONS,
    layout: EXPLORER_DOCUMENT_ACTION_LAYOUTS[kind],
    surface,
  });
}
