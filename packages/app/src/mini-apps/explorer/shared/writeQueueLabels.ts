export const EXPLORER_WRITE_QUEUE_LABELS = {
  writeQueueAttachmentCountOne: "blob upload",
  writeQueueAttachmentCountOther: "blob uploads",
  writeQueueBillingPaused: "Billing paused",
  writeQueueBillingPausedMessage: "Billing is pausing sync for",
  writeQueueBlockedStatus: "Blocked",
  writeQueueCancelMoveAction: "Cancel move",
  writeQueueCancelMoveFailedStatus:
    "Could not cancel the queued move. Its state may have changed; try again.",
  writeQueueConfirmPlaceAction: "Send to new location",
  writeQueueConfirmPlaceFailedStatus:
    "Could not confirm the new folder location. Its verified path may have changed; inspect it and try again.",
  writeQueueContainerType: "Folder",
  writeQueueCopyAction: "Copy",
  writeQueueCopyDiagnosticsAction: "Copy diagnostics",
  writeQueueCreateOperation: "remote create",
  writeQueueDeferredUpdateOperation: "deferred Loro update",
  writeQueueRevalidationOperation: "remote refresh refused",
  writeQueueDiscardAction: "Discard local edits",
  writeQueueDiscardBlockedFolderAction: "Discard blocked folder",
  writeQueueDiscardBlockedFolderConfirmBody:
    "This permanently removes this unsynced folder from this device. This cannot be undone.",
  writeQueueDiscardBlockedFolderConfirmTitle: "Discard blocked folder?",
  writeQueueDiscardConfirmBody:
    "The queued local changes for this document are permanently deleted and the server copy is downloaded again. This cannot be undone.",
  writeQueueDiscardConfirmTitle: "Discard local edits?",
  writeQueueDiscardFailedStatus:
    "Discarding local edits failed. The queued changes are unchanged; try again.",
  writeQueueDiscardLocalCopyAction: "Discard local copy",
  writeQueueDiscardLocalCopyConfirmBody:
    "This permanently removes this local copy from this device. This cannot be undone.",
  writeQueueDiscardLocalCopyConfirmTitle: "Discard local copy?",
  writeQueueDiscardRefusedStatus:
    "Local edits were not discarded because the document's state changed. Try again.",
  writeQueueDocumentType: "Document",
  writeQueueEnableTwoFactorAction: "Enable 2FA",
  writeQueueEntryActionsHeading: "Actions",
  writeQueueEntryContainerRow: "Container",
  writeQueueEntryCreatedRow: "First Queued",
  writeQueueEntryDetailTitle: "Write Queue Entry",
  writeQueueEntryGeneralHeading: "Entry Details",
  writeQueueEntryInfoAction: "Entry info",
  writeQueueRetryAction: "Retry sync",
  writeQueueRetryFailedStatus: "Could not retry sync. Try again.",
  writeQueueEntryLastAttemptRow: "Last Attempt",
  writeQueueEntryLastErrorRow: "Last Error",
  writeQueueEntryLocalIdRow: "Local ID",
  writeQueueEntryNameRow: "Name",
  writeQueueEntryNoError: "None",
  writeQueueEntryNotQueued: "This change is no longer in the write queue:",
  writeQueueEntryOperationsHeading: "Pending Writes",
  writeQueueEntryOrganizationRow: "Organization",
  writeQueueEntryBlockedReasonRow: "Hold Reason",
  writeQueueEntryReasonAwaitingParentListing:
    "Waiting for a listing of its parent folder before creating remotely.",
  writeQueueEntryReasonBlocked:
    "Blocked behind an earlier change that hasn't synced yet.",
  writeQueueEntryReasonErrorPrefix: "Last attempt failed:",
  writeQueueEntryReasonHeading: "Why this isn't syncing yet",
  writeQueueEntryReasonPathTooDeep:
    "Folder path exceeds the maximum depth; move it higher to sync.",
  writeQueueEntryReasonContainerCycle:
    "Moving this folder here would create a folder cycle.",
  writeQueueEntryReasonPumpIdle:
    "Sync is idle — no run is currently in progress.",
  writeQueueEntryReasonQueued: "Waiting for its turn in the sync queue.",
  writeQueueEntryReasonSlotTaken:
    "This system folder already exists on the account; waiting for its parent folder listing to merge it.",
  writeQueueEntryRemoteIdRow: "Remote ID",
  writeQueueEntryStatusRow: "Status",
  writeQueueEntryTypeRow: "Type",
  writeQueueEntryUpdatedRow: "Last Updated",
  writeQueueEntryVerifiedPathRow: "Verified Folder Path",
  writeQueueErrorStatus: "Error",
  writeQueueFailedToLoad: "Couldn't load pending writes.",
  writeQueueInspectOutgoingAction: "Inspect in Outgoing",
  writeQueueLoading: "Loading pending writes...",
  writeQueueMetadataUpdateCountOne: "metadata update",
  writeQueueMetadataUpdateCountOther: "metadata updates",
  writeQueueMoveOperation: "move",
  writeQueueObjectColumn: "Object",
  writeQueueObjectCountOne: "object",
  writeQueueObjectCountOther: "objects",
  writeQueueOpenBillingAction: "Open Billing",
  writeQueueOpenInRecoveryAction: "Open in Recovery",
  writeQueueOpenObjectAction: "Open object",
  writeQueueOpenRecoveryAction: "Open Recovery",
  writeQueueOperationsColumn: "Pending Writes",
  writeQueueOrganizationColumn: "Organization",
  writeQueuePendingStatus: "Queued",
  writeQueueQueuedColumn: "Oldest Write",
  writeQueueRecoveryBannerDescription:
    "Unsynced items or sync notices need your review in Recovery.",
  writeQueueRecoveryBannerTitle: "Items in Recovery",
  writeQueueRefusedMoveHint:
    "Text and files that were not sent yet stay on this device until you cancel the move or move this document to another folder.",
  writeQueueRefusalAncestorRepairInaccessible:
    "Sync cannot verify an inaccessible parent folder.",
  writeQueueRefusalAttachmentUploadFailed:
    "An attachment upload was rejected by the server.",
  writeQueueRefusalBillingPaused:
    "Sync is paused until this organization's billing is active.",
  writeQueueRefusalBlobBytesMissing:
    "An attachment's encrypted bytes are missing from server storage.",
  writeQueueRefusalCarriedRekeyLimitReached:
    "This folder reached its limit for folders that contain shared folders. Cancel the move, or move this folder to the top level instead.",
  writeQueueRevertedCarriedRekeyLimitReached:
    "This folder reached its limit for folders that contain shared folders and was returned to its previous location. Move this folder to the top level instead.",
  writeQueueRefusalDestinationDeleted:
    "The target folder was deleted on the server.",
  writeQueueRefusalFolderMoveRefused:
    "This is inside a folder that could not be moved. Cancel that move in Outgoing to sync these changes.",
  writeQueueRefusalFolderPlaceChanged:
    "This folder's verified location changed from where you typed. Review the verified path and confirm before sending.",
  writeQueueRefusalFolderRoleRefuted:
    "The folder turned out not to be your system folder, so nothing was sent there.",
  writeQueueRefusalForeignContainerCreate:
    "This folder's remote identity belongs to another account.",
  writeQueueRefusalForeignDocumentCreate:
    "This document's remote identity belongs to another account, container, or organization.",
  writeQueueRefusalIncomingUpdateQuarantined:
    "An incoming remote update failed verification and was quarantined.",
  writeQueueRefusalKeyEpochLimit:
    "This object reached the maximum key rotation limit.",
  writeQueueRefusalMissingLocalContainer:
    "Waiting for its destination folder to finish hydrating.",
  writeQueueRefusalMoveAccessDenied:
    "You no longer have permission to complete this move.",
  writeQueueRefusalMovePartiallyApplied:
    "This move linked the new folder, but removing the previous link was refused.",
  writeQueueRefusalParentNotSynced:
    "Waiting for its parent folder to sync first.",
  // Covers `document_sync_peer_owned` and `document_sync_dependency_uncommitted`.
  // The advice targets the case users meet: a restore lost another writer's
  // edit, which that writer's device automatically relays on its next sync.
  // If that device is permanently gone, PeerOwnership.tla forbids extending
  // another user's or sibling device's peer, so saving a copy into a new
  // document is the safe path.
  writeQueueRefusalPeerOwnershipTerminal:
    "The server refused this edit because it builds on another writer's changes. It syncs once that writer's device syncs again; if that device is gone, save a copy.",
  writeQueueRefusalRekeyAttemptsExhausted:
    "Sync could not complete key rotation.",
  writeQueueRefusalRemoteNotFoundUncoded:
    "The remote object could not be found.",
  writeQueueRefusalRemotelyPurged:
    "This item was permanently deleted on the server.",
  writeQueueRefusalRequestTooLarge:
    "Pending edits exceed the single-request sync size limit.",
  writeQueueRefusalRevalidationRefused:
    "Remote verification for this item was refused. Restart the app to re-verify.",
  writeQueueRefusalTwoFactorRequired:
    "This organization requires two-factor authentication before syncing.",
  writeQueueRefusalWriteAccessDenied:
    "You no longer have write access to this item.",
  writeQueueRowActionsLabel: "Write queue actions",
  writeQueueSaveCopyAction: "Save a copy to…",
  writeQueueSignedOut: "Sign in to send these writes.",
  writeQueueStatusColumn: "Status",
  writeQueueSummaryLoading: "Counts loading...",
  writeQueueSummaryUnavailable: "Counts unavailable",
  writeQueueTargetPrefix: "to",
  writeQueueUnknownObjectType: "Object",
  writeQueueUpdateCountOne: "Loro update",
  writeQueueUpdateCountOther: "Loro updates",
  writeQueueWaitingForNetwork: "Waiting for network connectivity.",
  writeQueueWriteCountOne: "write",
  writeQueueWriteCountOther: "writes",
} as const;

function keepWaitingQuestion(title: string, body: string) {
  return {
    body,
    // "Cancel" beside "Cancel move" would not say which of the two it is.
    dismiss: "Keep waiting",
    title,
  };
}

/**
 * The question before a move is cancelled. The name of a shared folder is the
 * warning that what waited can be read there. An empty path is not known.
 */
export function getCancelMoveQuestion(returnPath: string) {
  const place = returnPath
    ? `It is then in "${returnPath}" again.`
    : "It then stays in the folder where the server has it.";
  return keepWaitingQuestion(
    "Cancel this move?",
    `${place} Changes that waited for the move are sent there, and everyone with access to that folder can read them. To send them somewhere else, move it to another folder instead.`,
  );
}

/**
 * The question before sending held work to a folder whose signed location
 * differs from where the user typed.
 */
export function getConfirmPlaceQuestion(verifiedPath: string) {
  const place = verifiedPath
    ? `Its verified folder location is "${verifiedPath}".`
    : "Its verified folder location differs from where you typed.";
  return keepWaitingQuestion(
    "Send to new folder location?",
    `${place} Confirming sends your waiting changes there, and everyone with access to that folder can read them. To keep them private, move the item to another folder or discard local changes instead.`,
  );
}
