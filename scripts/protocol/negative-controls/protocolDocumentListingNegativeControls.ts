import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DOCUMENT_LISTING_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/document-sync/DocumentLanePolling",
    `
    document-lane-write-without-folder-touch | TouchFolderOnWrite=FALSE | LaneEvidenceRetained | A catch-up lists only the document lanes whose container row a tree listing was served. A write that changes a lane without republishing its container, as a purge once did, leaves nothing to point at the lane when its hint is lost.
    document-lane-watermark-before-request | OweBeforeParentWatermark=FALSE | LaneEvidenceRetained | A tree listing that saves its lane's watermark past a container's row before owing that container's document lane a listing loses the only evidence the lane moved when the process stops in between.
    document-lane-settled-by-older-listing | SettleOnlyIfUnchanged=FALSE | LaneEvidenceRetained | A listing already in flight when a tree listing was served the container's row may have been answered before the write behind that row. It must not settle the request the row caused.
    document-lane-forgets-durable-request | ListDurableDebts=FALSE | liveness:Converges | A request written before a crash names a lane whose container row the next tree listing is not served again, because the watermark already passed it. A catch-up that lists only what its own crawl owed never lists that lane.
    document-lane-settles-failed-listing | SettleOnFailedListing=TRUE | LaneEvidenceRetained | A failed or incomplete document-lane listing does not advance the lane watermark. Settling its durable debt anyway loses the only evidence of the change once the parent lane watermark has passed.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/SharedDatabaseListing",
    `
    shared-database-listing-reads-debts-only | PullWhenSavedElsewhere=FALSE | OpenCopyEvidenceRetained | Two tabs on one database share the lane watermark and the listing debt. A tab that reconnects after the other one listed the row, read the edit and settled the debt finds nothing owed, and its open copy stays the older one unless the catch-up also compares it with the saved record.
    shared-database-listing-drops-failed-catchup | AskWhenListingFails=FALSE | OpenCopyEvidenceRetained | A runtime whose catch-up listing fails must leave the lane uncovered and still run the catch-up ask; dropping the failed catch-up leaves a stale open copy with nothing obliging a read.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/DocumentListingConvergence",
    `
    document-listing-watermark-before-debt | OweBeforeWatermark=FALSE | EvidenceRetained | A listing that advances the lane watermark past a document's row before owing its read loses the only evidence of a lost hint when the process stops in between: no store probes the document on its own.
    document-listing-settles-lagging-read | SettleOnlyIfCovered=FALSE | EvidenceRetained | A pull served by a replica that lags the listing can complete without the edit; settling the debt on it leaves an unread update that nothing will list again.
    document-listing-applies-before-debt | OweBeforeApply=FALSE | AccessHeadEvidenceRetained | Applying a listed row whose access head is newer drops the key bundle the record held. A debt checked only afterwards finds no head to compare, so an open store keeps the access context of the older head and nothing lists the row again.
    # Without head moves, hint-forced listings, or lagging replicas so the hinted edit is the only thing the stale read loses.
    document-listing-settles-stale-read | HintListsLane=FALSE, MaxHeadMoves=0, MaxLaggingReads=0, SettleOnlyIfUnchanged=FALSE | liveness:Converges | A read that started before a peer's hinted edit must not clear that hint with its older snapshot.
    # Without head moves so the hinted edit answered by a lagging replica is isolated from head-move recovery.
    document-listing-hint-without-lane-listing | HintListsLane=FALSE, MaxHeadMoves=0 | liveness:Converges | A hinted read answered by a lagging replica carries no durable debt on its own; without the hint also forcing a lane listing, the client stays behind until the next acknowledged connection.
    # Without lagging replicas, so the read in flight is the only stale one, and without the head guard, which refuses that read on its own.
    document-listing-settles-debt-with-older-read | MaxLaggingReads=0, SettleOnlyIfHeadRead=FALSE, SettleOnlyIfUnchanged=FALSE | AccessHeadEvidenceRetained | A read that started before the access head moved must not settle the debt a later listing owed for that move: its snapshot predates the head, and the watermark already passed the row. The revision it saw refuses it, and so does the head its bundle carries; with neither, the move is lost.
    document-listing-settles-lagging-head | SettleOnlyIfHeadRead=FALSE | AccessHeadEvidenceRetained | A replica that lags the listing can answer a pull begun after the debt with the access head from before the move. Its revision is current and its cursor may cover the count, so only the head its bundle carries shows the move was not read.
    # Isolate a host that does not route hints to lane listings.
    document-listing-drops-closed-store-hint | HintListsLane=FALSE, MaxLaggingReads=0, RememberClosedStoreHint=FALSE | liveness:Converges | A hint that names a document with no loaded store reaches nothing, and a covered store arms no probe when it loads, so the edit waits for the next connection's listing.
    document-listing-forgets-durable-debt | RestoreOnOpen=FALSE | liveness:Converges | A debt written before a crash, or before the document's store opened, is never read if a loading store does not look for it, because the lane watermark already passed the row.
    document-listing-no-relist-after-ack | RelistOnAcknowledge=FALSE | liveness:Converges | An edit whose hint was lost while disconnected or closed is found only by the listing that follows an acknowledged connection.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/DocumentListingConvergence",
    `
    document-listing-probe-debt-unasked | ProbeAsksOpenStore=FALSE | liveness:DebtsSettle | The launch probe owes a read for a head that moved while the client stayed connected. Its store is already open and no re-list follows, so a debt it does not also ask that store to read waits for the next connection or restart.
    document-listing-lagging-listing-lowers-debt | KeepHigherDebt=FALSE | AccessHeadEvidenceRetained | A lagging listing that overwrites a stronger durable debt with an older advertised head lets a lagging pull settle the debt while the head move remains unread past the watermark.
    document-listing-skips-probe-without-bundle | ProbeWithoutBundle=FALSE | AccessHeadEvidenceRetained | An unpulled record that holds no key bundle is not covered by listings; skipping its startup probe on open leaves it without an access context.
    # Isolate withheld-cursor probing on open from head moves, lagging reads, failed listings, and launch probes.
    document-listing-skips-withheld-cursor | LaunchProbe=FALSE, MaxHeadMoves=0, MaxLaggingReads=0, MaxListFailures=0, ProbeWithheldCursor=FALSE, StartWithoutBundle=FALSE | liveness:WithheldCursorSettles | A record whose processed cursor became withheld between sessions sits behind the lane watermark; if opening its store does not probe, the withheld cursor is never replaced.
    document-listing-advances-watermark-on-failed-listing | AdvanceOnFailedListing=TRUE | EvidenceRetained | A listing that fails or is paused before owing its reads must never advance the lane watermark; advancing it anyway drops unread edits behind the watermark.
    `,
    "formal/tla/document-sync/listing/DocumentListingConvergenceProbe.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/CatchUpCoordination",
    `
    catch-up-vouch-across-ack | CheckAckOnListed=FALSE | VouchIsFresh | A listing started before a second acknowledgement that the wait shares may have missed writes made while the socket was down; counting it for fallback vouching skips a stale lane.
    catch-up-vouch-stale-pending-gen | CheckPendingGenOnListed=FALSE | VouchIsFresh | An older concurrent listing batch started before pendingDiscovery must not re-add the lane to listedSinceContainerIds and let the incomplete-crawl fallback swallow its pending retry.
    catch-up-overdue-still-defers | OverdueEndsDeferral=FALSE | liveness:DeferralEnds | If a sweep ahead in line never releases its turn, failing to end deferral on turnOverdue leaves known lanes deferred forever.
    catch-up-stale-turn-ends-new-wait | CheckWaitOnTurnTaken=FALSE | ActiveWaitSurvivesStaleTurn | A superseded catch-up's late turnTaken must be ignored so it never resets a newer acknowledgement's active catch-up wait to idle.
    `,
  ),
];
