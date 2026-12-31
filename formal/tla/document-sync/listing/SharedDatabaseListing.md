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
the shared watermark nor the debt moves; production backs off the failed lane
([`WasmSyncRuntime.fail_single_document_lane`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_doc_lane.rs))
and still runs durable discovery recovery
([`WasmSyncRuntime.enqueue_durable_discovery_syncs`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs)).

| Model action | Production seam |
| --- | --- |
| `PeerEdit` | a peer's accepted write; [`apply_server_hint_message`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) and [`SyncEngine.apply_realtime_effects`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_step.rs) queue a lane crawl or document pull in each runtime whose socket received the hint |
| `Disconnect` / `Acknowledge` | the runtime's own realtime connection ([`RealtimeController.on_socket_close`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) and [`RealtimeController.handle_containers_ack`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs)); [`ReconcileSignalState.flush_pending`](../../../../packages/core/crates/tearleads-engine/src/editing/reconcile_signals.rs) raises `LocalProjectionReconcileReason.ConnectionAcknowledged` |
| `HintListing` / `CatchUpListing` | [`apply_document_lane_page`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs): [`owe_listed_document_read`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs) and [`request_document_listing_revalidations`](../../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs) against the saved cursor, then [`save_container_sync_watermark`](../../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs), both on the shared database |
| `FailCatchUpListing` | [`WasmSyncRuntime.fail_single_document_lane`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_doc_lane.rs) leaving the shared watermark and debt intact while backing off for retry and keeping durable recovery ([`WasmSyncRuntime.enqueue_durable_discovery_syncs`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs)) active |
| `CatchUpAsk` | [`list_owed_document_listing_revalidations`](../../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs), [`WasmSyncRuntime.request_document_sync_if_needed`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs), and [`DocumentSessionManager.sync_refresh_all`](../../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) / [`refresh_session_from_storage`](../../../../packages/core/crates/tearleads-engine/src/editing/session_refresh.rs) reconciling each open session's frontier against disk |
| `BeginRead` | [`find_document_listing_revalidation`](../../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs) and [`build_current_frontier`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_purge.rs); [`read_sendable_processed_cursor`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) withholds a cursor recorded with a version the session's frontier does not cover |
| `FinishRead` | [`commit_pulled_page_to_storage`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) saving the record, `DocumentSessionManager.sync_refresh_all` merging durable history into open sessions, and [`settle_listed_document_read`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs) calling [`settle_document_listing_revalidation`](../../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs) |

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
([`merge_version_vectors`](../../../../packages/core/crates/tearleads-engine/src/crdt/version_vectors.rs)).
A runtime that starts reads the saved record, so a restart is not modeled.
Outside the model: a local edit one runtime has saved and not yet submitted,
which the other runtime's pull cannot fetch; it arrives with the hint for its
accepted write, or when that store next saves.
