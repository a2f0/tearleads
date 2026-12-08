# Shared Database Listing Mapping

[`SharedDatabaseListing.tla`](./SharedDatabaseListing.tla) models two runtimes
that share one local database, such as two browser tabs, each holding the same
ordinary document open. [DocumentListingConvergence](./DocumentListingConvergence.md)
shows that one runtime finds a peer's edit through its lane's listing. This
model adds what sharing the database changes.

The runtimes share what is durable: the lane's watermark, the read a listing
owes the document (`document_listing_revalidations`), and the saved record with
its processed cursor. Each keeps its own copy of the open document in memory,
its own socket and its own pending work. So a listing by one runtime consumes
the row for both, and that runtime's pull settles the debt for both. The other
runtime's copy is still the older one, and no listing names the document to it
again.

A catch-up after an acknowledged connection therefore ends by asking a store
for one pull in two cases: the shared debt is still unsettled for that store's
record, or the saved record holds content the store's copy lacks. The pull
cites the version of the store's own copy. The shared cursor was recorded with
a version that copy does not cover, so it is not sent, and the server returns
every update the copy lacks. If a runtime's catch-up listing fails, neither
the shared watermark nor the debt moves; production probes open stores in
unlisted lanes
([`probeUnlistedLanes`](../../../packages/client-sdk/src/sync/reconciliation/knownContainerSweep.ts)
via `requestDocumentContentPull`), reports the lane unlisted
(`reportLaneListed`), and still runs the catch-up's owed-read ask.

| Model action | Production seam |
| --- | --- |
| `PeerEdit` | a peer's accepted write; [`enqueueReconciliationForEvents`](../../../packages/client-sdk/src/sync/reconciliation/triggers.ts) forces a listing of the hinted lane and names the document for a pull in each runtime whose socket received the hint |
| `Disconnect` / `Acknowledge` | the runtime's own server-events connection; [`flushPendingReconcileSignals`](../../../packages/client-sdk/src/stores/local-projection/reconcileSignals.ts) raises the acknowledged-connection signal after the interest acknowledgement |
| `HintListing` / `CatchUpListing` | [`applyListedContainerDocuments`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryApply.ts): [`oweListedDocumentReadsBehindListing`](../../../packages/client-sdk/src/workflows/documents/sync/listingRevalidation.ts) against the saved cursor, then [`recordAppliedContainerDocumentListing`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryApply.ts), both on the shared database |
| `FailCatchUpListing` | a failed catch-up listing probing open stores via `probeUnlistedLanes` (`requestDocumentContentPull`) and reporting `reportLaneListed` with false while `requestOwedDocumentReads` still runs |
| `CatchUpAsk` | `requestOwedDocumentReads` at the end of `reconcileAcknowledgedConnection`: [`listOwedDocumentListingReads`](../../../packages/client-sdk/src/workflows/documents/sync/listingRevalidation.ts) and [`requestRemoteSyncsOfOwedRecords`](../../../packages/client-sdk/src/stores/documents/savedElsewhere.ts) for each owed record's loaded store, then [`requestRemoteSyncsOfRecordsSavedElsewhere`](../../../packages/client-sdk/src/stores/documents/savedElsewhere.ts), which compares each registered store's document in memory ([`describeLoadedDocumentRecord`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/loadedRecord.ts)) with the frontier its record has on disk |
| `BeginRead` | [`findOwedListingReadBeforePull`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/listingCoverage.ts), then [`requestRemoteDocumentSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncRequest.ts); [`readProcessedCursorForSync`](../../../packages/client-sdk/src/workflows/documents/sync/processedCursor.ts) withholds a cursor recorded with a version the store's record does not cover |
| `FinishRead` | [`finalizeDocumentSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncFinalize.ts) saving the record, then [`settleCoveredDocumentListingRead`](../../../packages/client-sdk/src/workflows/documents/sync/listingRevalidation.ts) |

`OpenCopyEvidenceRetained` requires that while a connected runtime's copy is
behind the server, something of that runtime's own still obliges a read: a
pending request, a read in flight that captured the server's count, or a
catch-up that has not asked yet. A disconnected runtime owes a catch-up at its
next acknowledgement. `Converges` requires that once edits and disconnects
stop, every runtime's copy holds every update, and `DebtsSettle` that every
owed read is eventually settled. Requiring `flightSawDebt` in `FinishRead`
matches `findOwedListingReadBeforePull` (a pull that began before a debt was
written does not call `settle`), hardening `DebtsSettle` so liveness never
depends on an earlier pull clearing a debt it never saw. Weak fairness covers
each runtime's own steps and the server's acknowledgement.

Two guards are parameters with registered negative controls:

- `PullWhenSavedElsewhere = FALSE` ends a catch-up by reading the debt table
  alone. A runtime that reconnects after the other one listed the row, read
  the edit and settled the debt keeps its older copy with nothing left to
  oblige a read, violating `OpenCopyEvidenceRetained`.
- `AskWhenListingFails = FALSE` drops a failed catch-up listing without
  uncovering the lane or running the catch-up ask, leaving a reconnecting
  runtime behind with nothing obliging a read and violating
  `OpenCopyEvidenceRetained`.

[`SharedDatabaseListing.cfg`](./SharedDatabaseListing.cfg) allows two
runtimes, two peer edits, two disconnects, and one failed catch-up listing.
TLC explores 702,213 generated states, 127,388 distinct states, and depth 22.

A listing owes the read and advances the watermark in one step here; the order
of those two writes, crashes, lagging replicas and access heads are
[DocumentListingConvergence](./DocumentListingConvergence.md)'s subject. A
save never moves the record's frontier back: every save merges its frontier
with the durable one
([`mergeMutationFrontiers`](../../../packages/client-sdk/src/workflows/documents/documentMutationPreparation.ts)).
A runtime that starts reads the saved record, so a restart is not modeled.
Outside the model: a local edit one runtime has saved and not yet submitted,
which the other runtime's pull cannot fetch; it arrives with the hint for its
accepted write, or when that store next saves.
