import { EXPLORER_ITEM_LABELS } from "./itemLabelCatalog";

export const EXPLORER_LABELS = {
  addToFavoritesAction: "Add to Favorites",
  columnsMenuButton: "Columns",
  columnsMenuStateOff: "Off",
  columnsMenuStateOn: "On",
  compactSectionsTabsLabel: "Explorer sections",
  containerEmptyTrashAction: "Empty Trash",
  containerMoveToTrashAction: "Move to Trash",
  createChildFolderAction: "Create Child Folder",
  // A create or move that would pass the readable folder depth.
  folderNestedTooDeeply: "This folder would be nested too deeply.",
  // Trash sits under the root, so a very deep subtree cannot move into it.
  trashNestedTooDeeply:
    "This folder is nested too deeply to move to Trash. Use Delete Forever instead.",
  // Suffixes for the compact sort selector's accessible state.
  columnSortedAscending: "sorted ascending",
  columnSortedDescending: "sorted descending",
  dateCreatedColumn: "Date created",
  dateModifiedColumn: "Date modified",
  // Phone-tier header: the narrow column can only fit one word on a line.
  dateModifiedColumnCompact: "Modified",
  documentDeleteAction: "Move to Trash",
  documentDiscardLocalCopyAction: "Discard local copy",
  documentDownloadAction: "Download",
  documentLinkAction: "Link",
  documentMoveAction: "Move",
  documentMoveToFolderAction: "Move to folder…",
  documentOpenAction: "Open",
  documentPurgeAction: "Delete Forever",
  documentPurgeBusy: "Deleting document...",
  documentPurgeBusyDescription: "Permanently deleting it from the Trash.",
  documentRestoreAction: "Restore…",
  documentSaveCopyAction: "Save a copy to…",
  emptyTrashConfirmBody:
    "This permanently deletes everything in the Trash, including all trashed folders and their contents. This cannot be undone.",
  emptyTrashProgressTitle: "Emptying Trash",
  ...EXPLORER_ITEM_LABELS,
  // The folder header's inline search box, and its results.
  folderSearchInputLabel: "Search this folder",
  folderSearchInputPlaceholder: "Search…",
  folderSearchNoMatchesDescription:
    "Try fewer words, or search from a folder higher up.",
  folderSearchOpenAction: "Open",
  folderSearchSearchingTitle: "Searching…",
  infoContainerGoToAction: "Go to container",
  itemTypeColumn: "Type",
  newContactAction: "New Contact",
  newStructuredDocumentAction: "New Document",
  newStructuredDocumentDocumentTypeHeading: "Document Type",
  newStructuredDocumentNoMatches: "No document types match your search.",
  newStructuredDocumentRouteLabel: "New document",
  newStructuredDocumentSearchLabel: "Search document types",
  purgeProgressCloseAction: "Close",
  purgeProgressDoneStatus: "Done.",
  // Delete Forever soon after Move to Trash waits for the move to sync first.
  purgeProgressFinishingMoveStatus: "Finishing move to Trash…",
  purgeProgressMoveUnsettledError:
    "Couldn't finish moving to Trash, so nothing was deleted. Try again in a moment.",
  purgeProgressOfflineError: "You must be online to permanently delete.",
  purgeProgressPartialFailure: "Some items could not be permanently deleted.",
  purgeProgressPreparingStatus: "Preparing…",
  purgeProgressStopAction: "Stop",
  purgeProgressStoppedStatus: "Stopped. Some items may have been deleted.",
  // The engine goes on with a run that the page has stopped waiting for.
  purgeProgressUnansweredError:
    "This is taking too long. Some items may still be deleted in the background. Look again in a minute.",
  recoveryDetachedOrganizationsDescription:
    "Items kept on this device from organizations you no longer have access to.",
  recoveryDetachedOrganizationsHeading: "Detached organizations",
  recoveryDismissNoticeAction: "Dismiss",
  recoveryNoticesHeading: "Sync notices",
  recoverySectionLabel: "Recovery",
  removeFromFavoritesAction: "Remove from Favorites",
  retry: "Retry",
  searchFolderAction: "Search in this folder",
  sharedWithMeSection: "Shared with me",
  unknownDate: "Unknown",
} as const;
