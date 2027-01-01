import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ATTACHMENT_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/blob-attachments/AttachmentBindDocumentVersion",
    `
    bind-skips-document-version | CheckDocumentVersion=FALSE | FixtureBindingWasRequested | A bind checked against an older document must not commit after another device removed its slot.
    bind-refresh-skips-slot-check | RecheckOnRefresh=FALSE | FixtureBindingWasRequested | A refused bind may adopt a newer document version only after checking that the slot still asks for its bytes.
    bind-retries-stale-document-version | PullOnRefusal=FALSE, RecheckOnRefresh=FALSE | liveness:UploadSettles | An uploader that retries a refused bind without pulling never converges once another device has edited.
    bind-ignores-cursor | BindIgnoresCursor=TRUE | liveness:UploadSettles | A bind that weighs updates its uploader already voided is refused forever once a writer overclaims a span.
    bind-cursor-ahead-of-version | CursorAheadOfVersion=TRUE | FixtureBindingWasRequested | A bind may skip only updates its version holds or its uploader voided, never an edit pulled after the slot check.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/blob-attachments/AttachmentRemovedSlotDetach",
    `
    removed-slot-detach-skips-document-version | CheckDocumentVersion=FALSE | DetachOnlyRemovedSlot | A detach read at an older document must not land after another device committed a restore of its slot.
    removed-slot-detach-skips-bind-version | WaitForBindVersion=FALSE | action:RestoreKeepsBinding | A restore bound before its content update commits must keep its binding until that update commits.
    removed-slot-detach-covers-bind-version | CoverBindVersion=TRUE | liveness:RemovedSlotEventuallyUnbound | A detach whose own version must cover the bind version is refused forever once that version names an op every reader voided.
    removed-slot-detach-without-peer-ownership | PeerOwnership=FALSE | action:RestoreKeepsBinding | Without peer ownership, an overclaim on the restorer's peer puts its unsent re-add inside the committed frontier, so a detach lands before that re-add commits.
    removed-slot-detach-from-unsent-removal | DetachFromSyncedView=FALSE | DetachOnlyRemovedSlot | A detach must not cite the remover's own unsent removal, which may never reach the server.
    removed-slot-detach-only-from-held-copies | DetachUnheldSlots=FALSE | liveness:RemovedSlotEventuallyUnbound | A removal that reached its device before the slot's bind must still remove that binding once both settle.
    removed-slot-detach-ignores-cursor | DetachIgnoresCursor=TRUE | liveness:RemovedSlotEventuallyUnbound | A detach that weighs updates its client already voided is refused forever once a writer overclaims a span.
    removed-slot-detach-cursor-ahead-of-version | CursorAheadOfVersion=TRUE | DetachOnlyRemovedSlot | A detach may skip only updates its view holds or its client voided, never a restore committed after the read.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/blob-attachments/PendingAttachmentDetach",
    `
    pending-removal-loses-detach-marker | KeepPendingMarker=FALSE | RemovedBindingHasMarker | A lost bind response must leave a durable detach marker when its pending-only slot is removed.
    pending-removal-unmapped-in-open-store | InstallPendingMarker=FALSE | OpenRemovalIsMapped | The open store must discover a new detach marker without requiring a restart.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/blob-attachments/AttachmentReaddReconcile",
    `
    readd-detaches-foreign-binding | OwnBindingOnly=FALSE | ReaddedSameStaysBound | A detach pass must detach only its own copy's binding: another device binds its re-add before the content update that records it arrives, and detaching that binding leaves the re-add unbound.
    readd-sighted-binding-kept | DetachSighted=FALSE | liveness:RemovalEventuallyCleaned | A binding of another blob still listed after a pull belongs to the removed slot (the copy a replace superseded, or a download the removal overtook) and must be detached, or the removal leaks it.
    readd-restart-revives-unbound | RestartRebinds=FALSE | liveness:ReaddedCopyEventuallyBound | Startup cannot tell whether a detach landed before it stopped, so a same copy committed again must be queued to bind, never revived as held.
    readd-during-detach-dropped | RecheckAfterDetach=FALSE | ReaddedCopyKept | A copy committed again while its old binding was being detached must be rechecked after the detach lands instead of reclaimed.
    readd-settled-on-staged-document | SettleOnCommitted=FALSE | RebindOnlyCommitted | A marker settled on a live document that holds a staged re-add queues an upload for a slot whose re-add can still roll back.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/blobs/BlobEnvelopeAuthority",
    `
    bind-overwrites-foreign-envelopes | ScopeBindingWrites=FALSE | ForeignEnvelopesUnchanged | Reading one document cannot authorize replacing its envelopes while binding a blob to another document.
    relink-wraps-fresh-key-to-retired-epoch | VerifyFreshDestination=FALSE | FreshKeysUseCurrentEpoch | Historical keys used for source authentication must not become fresh envelope destinations selected by unsigned server targets.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/AttachmentKeyReachability",
    `
    move-reuses-stale-attachment-cache | InvalidateAttachmentCache=FALSE | MovePreservesCommittedEnvelopes | A cached pre-link attachment list regenerates a destination envelope already committed by link, so unlink conflicts on a fresh single-device move.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/blobs/AttachmentContentIdentity",
    `
    hydration-overwrites-newer-document-intent | CheckStoredIntent=FALSE | action:HeldCopyNeverRegresses | Reloading a winning slot must not allow an older document view to overwrite the winner on its next hydration attempt.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/AttachmentKeyReachability",
    `
    unlink-requires-unavailable-ciphertext | RetainedTargetsNeedCiphertext=TRUE | liveness:LinkedDocumentCanUnlink | Removing a retained target must remain possible when attachment ciphertext is unavailable.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/blobs/AttachmentContentIdentity",
    `
    hydration-keeps-refused-copy | RefreshRefusedCopy=FALSE | action:RefusedCopyReloaded | After a competing facade wins, a refused hydration must reload its durable slot before the next attempt.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/AttachmentKeyReachability",
    `
    link-rejects-retained-wrap | ReuseRetiredWraps=FALSE | ReenteredTargetsRemainWritable | Returning to a retired destination must reuse its retained envelope instead of conflicting with a freshly randomized wrap.
    link-misses-concurrent-attachment | CheckBindingFrontier=FALSE | CurrentReadersCanOpen | A concurrent binding must be covered before a new destination becomes visible.
    link-drops-prior-blob-wraps | RetainPriorWraps=FALSE | PriorWrapsRetained | Rewrapping and unlinking must retain earlier encrypted key packages.
    blob-requires-current-wrap | UseHistoricalKeys=FALSE | CurrentReadersCanOpen | A container rotation must remain readable through its verified historical keyring.
    attachment-failure-poisons-peers | IsolateHydration=FALSE | IndependentHydrationProgress | One unavailable attachment must not discard independent hydration successes.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/blobs/AttachmentContentIdentity",
    `
    attachment-accepts-old-content | CheckContentDigest=FALSE | InstalledBytesMatchIntent | A valid historical binding can supply bytes different from the current signed document intent.
    attachment-commits-stale-intent | CheckLiveIntent=FALSE | InstalledBytesMatchIntent | The document can replace its attachment while hydration is in flight.
    attachment-overwrites-competing-copy | CompareStoredCopy=FALSE | action:StaleCopyCannotReplaceWinner | Another facade can install newer bytes while an older view is still hydrating.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/sharing/SharedCopyReclaim",
    `
    reclaim-deletes-held-shared-copy | CheckReferences=FALSE | HeldCopyPresent | Deleting one slot's row must not delete a hydrated copy another slot still holds (#2365 finding 18).
    reclaim-races-rehydration | LockReclaim=FALSE | HeldCopyPresent | A slot re-hydrated between the reclaim's reference check and its delete must keep its bytes.
    local-removal-deletes-reset-shared-copy | QueueLocalRemoval=FALSE | HeldCopyPresent | An open store can remove a shared reset upload source in local-only mode while another document still references it (#2485 finding 2).
    reclaim-ignores-pending-shared-copy | CheckPendingReferences=FALSE | HeldCopyPresent | Reset pending uploads retain the same storage key and must prevent reclamation after the held row is removed.
    cold-removal-keeps-reset-upload | ResolvePendingRemoval=FALSE | action:RemovalIsDurable | A store opened after reset must remove a slot held only as a pending upload, or startup recovery restores it (#2485 finding 2).
    dropped-upload-leaks-copy | QueueDroppedPending=FALSE | UnheldCopyQueued | Dropping a pending upload can remove a copy's last reference, so it must queue the copy for reclaim (#2485 finding 2).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/blob-attachments/BlobSourceAuthority",
    `
    blob-bind-without-source-authority | CheckSourceAuthority=FALSE | BoundBytesHaveSourceAuthority | Destination write authority alone cannot authorize reuse of a private existing blob (#2266).
    blob-bind-without-destination-write | CheckDestinationWrite=FALSE | DestinationWriteIsRequired | Binding a blob into a document needs write authority on that destination, whatever the source authority.
    `,
  ),
];
