import {
  ArrowsOutCardinalIcon,
  FilePlusIcon,
  FolderPlusIcon,
  InfoIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  TrashIcon,
  UploadSimpleIcon,
  WarningCircleIcon,
} from "../../../components/icons/themedIcons";
import { NewContactIcon } from "../../shared/newContactIcon";
import { EXPLORER_LABELS } from "../labels";
import {
  type ExplorerActionBindings,
  type ExplorerActionDefinition,
  type ExplorerActionLayoutEntry,
  type ExplorerActionSurface,
  type ResolvedExplorerAction,
  resolveExplorerActions,
} from "./explorerActions";

/** What a folder lets its viewer do, as the rules for that folder allow. */
export type ExplorerContainerCapability =
  | "createChild"
  | "createContact"
  | "createDocument"
  | "emptyTrash"
  | "move"
  | "moveToTrash"
  | "purge"
  | "rename"
  | "upload";

/** Every folder action. Each runs on a folder id. */
export const EXPLORER_CONTAINER_ACTIONS = {
  createChild: {
    diagnosticAction: "create",
    icon: FolderPlusIcon,
    kind: "command",
    label: EXPLORER_LABELS.createChildFolderAction,
    requires: "createChild",
    toolbar: { priority: 200 },
  },
  emptyTrash: {
    diagnosticAction: "empty-trash",
    icon: TrashIcon,
    kind: "command",
    label: EXPLORER_LABELS.containerEmptyTrashAction,
    requires: "emptyTrash",
  },
  favorite: { kind: "favorite" },
  getInfo: {
    icon: InfoIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentInfoGetInfoAction,
    requires: null,
    toolbar: { priority: 100 },
  },
  move: {
    diagnosticAction: "move",
    icon: ArrowsOutCardinalIcon,
    kind: "command",
    label: "Move",
    requires: "move",
  },
  moveToTrash: {
    diagnosticAction: "move-to-trash",
    icon: TrashIcon,
    kind: "command",
    label: EXPLORER_LABELS.containerMoveToTrashAction,
    requires: "moveToTrash",
  },
  newContact: {
    diagnosticAction: "create",
    icon: NewContactIcon,
    kind: "command",
    label: EXPLORER_LABELS.newContactAction,
    requires: "createContact",
    toolbar: { priority: 400 },
  },
  newDocument: {
    diagnosticAction: "create",
    icon: FilePlusIcon,
    kind: "command",
    label: EXPLORER_LABELS.newStructuredDocumentAction,
    requires: "createDocument",
    toolbar: { priority: 400 },
  },
  purge: {
    diagnosticAction: "delete",
    icon: WarningCircleIcon,
    kind: "command",
    label: EXPLORER_LABELS.documentPurgeAction,
    requires: "purge",
  },
  rename: {
    diagnosticAction: "edit",
    icon: PencilSimpleIcon,
    kind: "command",
    label: "Rename",
    requires: "rename",
  },
  search: {
    icon: MagnifyingGlassIcon,
    kind: "command",
    label: EXPLORER_LABELS.searchFolderAction,
    requires: null,
  },
  upload: {
    diagnosticAction: "import",
    icon: UploadSimpleIcon,
    kind: "command",
    label: EXPLORER_LABELS.uploadAction,
    requires: "upload",
    toolbar: { priority: 300 },
  },
} as const satisfies Readonly<
  Record<string, ExplorerActionDefinition<ExplorerContainerCapability>>
>;

type ContainerActions = typeof EXPLORER_CONTAINER_ACTIONS;

/** The Contacts system folder offers its own short list. */
export type ExplorerContainerKind = "contacts" | "standard";

/**
 * Which actions each kind of folder offers, in menu order, and where: the
 * folder's ⋮ and right-click menu, the toolbar while it is open, or both.
 */
export const EXPLORER_CONTAINER_ACTION_LAYOUTS = {
  contacts: [
    { action: "search", placement: "menu" },
    { action: "getInfo", placement: "menu" },
    { action: "favorite", placement: "menu" },
    { action: "newContact", placement: "menu-and-toolbar" },
  ],
  standard: [
    { action: "newDocument", placement: "menu-and-toolbar" },
    { action: "createChild", placement: "menu-and-toolbar" },
    { action: "upload", placement: "menu-and-toolbar" },
    { action: "rename", placement: "menu" },
    { action: "move", placement: "menu" },
    { action: "search", placement: "menu" },
    { action: "getInfo", placement: "menu" },
    { action: "favorite", placement: "menu" },
    { action: "emptyTrash", placement: "menu" },
    { action: "moveToTrash", placement: "menu" },
    { action: "purge", placement: "menu" },
  ],
} as const satisfies Readonly<
  Record<
    ExplorerContainerKind,
    ReadonlyArray<ExplorerActionLayoutEntry<ContainerActions>>
  >
>;

export type ExplorerContainerActionBindings<
  Surface extends ExplorerActionSurface,
> = ExplorerActionBindings<
  ContainerActions,
  typeof EXPLORER_CONTAINER_ACTION_LAYOUTS,
  Surface,
  string
>;

/** A folder kind's actions on one surface, bound to that surface's runners. */
export function getExplorerContainerActions<
  Surface extends ExplorerActionSurface,
>(
  kind: ExplorerContainerKind,
  surface: Surface,
  bindings: ExplorerContainerActionBindings<Surface>,
): ResolvedExplorerAction<string>[] {
  return resolveExplorerActions({
    bindings,
    definitions: EXPLORER_CONTAINER_ACTIONS,
    layout: EXPLORER_CONTAINER_ACTION_LAYOUTS[kind],
    surface,
  });
}
