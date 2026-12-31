# Document Lane Polling Mapping

[`DocumentLanePolling.tla`](./DocumentLanePolling.tla) models how a client
finds a change to a folder's document lane without listing every document lane
it knows after each acknowledged connection.
[DocumentListingConvergence](./listing/DocumentListingConvergence.md) starts
from a listing of the lane and shows that the listing finds a peer's edit. This
model is the step before it: what makes the client list the lane at all.
[CatchUpCoordination](./CatchUpCoordination.md) models the catch-up state
machine's deferral, superseding, overdue turn bound, and fallback-vouching
rules around that crawl.

Every server write that changes what a container's document lane returns also
republishes the container's row: a content write, an attachment bind or
detach, a create, a link, an unlink and a purge each touch the containers the
document is linked into. The row then sits past the watermark of the lane that
serves it, which is the parent's child lane, or the root lane for a container
granted directly. After each acknowledged connection the container store
lists the root lane and every known folder's child lane from their
watermarks. A row it is served owes that container's document lane one
listing, in `document_lane_revalidations`, before the row is applied and
before the serving lane's watermark passes it. Tree listings outside a
catch-up (a hint's tree listing, a start's, or a retried crawl) owe the lane
the same way with no sweep behind them. The catch-up that follows the crawl
lists every lane a durable record says is owed, and nothing else.

A listing reads the request's revision before it is sent and settles only that
revision, and only when it succeeds and applies with no candidate left pending.
A listing already in flight when the row was served may have been answered
before the write behind it, so it leaves the newer request in place. A failed
or refused listing leaves the watermark behind and keeps the durable request
open. A hint reaches the client only while it is up and its interest is
acknowledged, and forces a listing of the lane. A crash loses memory, the
socket and in-flight work; both watermarks and the request survive.

| Model action | Production seam |
| --- | --- |
| `PeerWrite` | a write that changes the document lane and republishes the linked containers: [`touchAcceptedSyncTargets`](../../../packages/api/src/workflows/documents/mutations/syncWriteCommit.ts), [`finalizeAttachmentMutation`](../../../packages/api/src/workflows/blobs/mutations/finalizeAttachmentMutation.ts), [`recordDocumentLinkSetChange`](../../../packages/api/src/workflows/documents/mutations/shared/documentRows.ts), a create's [`touchContainers`](../../../packages/api/src/workflows/documents/mutations/shared/documentRows.ts), and a purge's [`publishDocumentPurge`](../../../packages/api/src/workflows/documents/mutations/purgePublication.ts); its hint reaches [`SyncEngine.apply_realtime_effects`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_step.rs) |
| `OtherTouch` | [`touchContainerStructure`](../../../packages/api/src/workflows/containers/mutations/shared/containerStructure.ts) for a grant or a rekey, or a metadata edit's `touchAcceptedSyncTargets` |
| `Crash` | a reload or process exit; [`WasmSyncRuntime.logout_with_options`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs) and [`RealtimeController.stop`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) drop in-memory state and in-flight work |
| `Start` | process restart reloading durable watermarks and owed requests via [`WasmSyncRuntime.enqueue_durable_discovery_syncs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) and [`list_owed_document_lane_containers`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) |
| `Disconnect` | [`RealtimeController.on_socket_close`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) or [`RealtimeController.suspend_for_offline`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) dropping the acknowledged realtime state |
| `Acknowledge` | [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) and [`transition_reconnect_refresh`](../../../packages/core/crates/tearleads-client/src/subsystems/containers.rs) (`ReconnectRefreshEvent.Acknowledged`) scheduling the reconnect crawl |
| `BeginCrawl` | [`step_container_parent_lanes_batch`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers.rs) and [`query_container_parent_lanes`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_wire.rs) listing the lane that serves the container from [`get_container_sync_watermark`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) |
| `CrawlOwe` | [`apply_parent_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) calling [`request_document_lane_revalidations`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) before advancing the parent watermark |
| `CrawlPass` | `apply_parent_lane_page` saving the serving lane's watermark with [`save_container_sync_watermark`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) or [`touch_container_sync_watermark_checked_at`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) |
| `FinishCrawl` | [`WasmSyncRuntime.complete_parent_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_parent_lane_finish.rs) calling [`RealtimeController.record_reconnect_crawl_finished`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) and [`transition_tree_catch_up`](../../../packages/core/crates/tearleads-client/src/subsystems/containers.rs) to settle the reconnect crawl |
| `OutsideTreeListing` | `apply_parent_lane_page` outside a reconnect crawl (a hint's tree listing, a start's, or a retried crawl) calling `request_document_lane_revalidations` and `save_container_sync_watermark` with no catch-up sweep behind it |
| `SweepListing` | [`WasmSyncRuntime.enqueue_owed_document_lanes`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_parent_lane_finish.rs) planning with `list_owed_document_lane_containers`; [`WasmSyncRuntime.start_document_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_doc_lane.rs) reads [`get_document_lane_revalidation`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) before [`step_container_document_lanes_batch`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) |
| `HintListing` | [`SyncEngine.request_document_lane_crawl`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs) enqueued from `SyncEngine.apply_realtime_effects` and listed by `WasmSyncRuntime.start_document_lane` |
| `FailListing` | [`WasmSyncRuntime.fail_single_document_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_doc_lane.rs) and [`WasmSyncRuntime.fail_document_lanes`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_doc_lane.rs) leaving [`settle_document_lane_revalidation`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) uncalled and retrying on the lane (a refused or superseded lane likewise leaves the request open for the next catch-up or start) |
| `FinishListing` | [`apply_document_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) saving the lane's watermark, then calling `settle_document_lane_revalidation` for the revision read before the listing |

`LaneEvidenceRetained` requires that while the document lane holds a change
the client has not listed, something still obliges a listing: a durable
request, a container row the next crawl will be served, an in-progress crawl
that saw the row and has not yet owed its listing, or, while the process is
up, a pending hint or a listing in flight that captured the change.
`Converges` requires that once writes, crashes and disconnects stop, the
client has listed every change to the lane. `DebtsSettle` requires that every
owed listing settles once an acknowledged connection's catch-up runs for it;
only a request written by an outside tree listing while already connected
waits for the next acknowledged connection. Weak fairness covers only the
client's own steps and the server's delivery of the interest acknowledgement.

Five guards are parameters with registered negative controls:

- `TouchFolderOnWrite = FALSE` lets a write change the document lane without
  republishing the container's row, as a purge did before it touched its
  container. With its hint lost, nothing ever points at the lane, violating
  `LaneEvidenceRetained`.
- `OweBeforeParentWatermark = FALSE` saves the serving lane's watermark past
  the row before owing the listing. A crash in between leaves no evidence,
  violating `LaneEvidenceRetained`.
- `SettleOnlyIfUnchanged = FALSE` lets a listing that began before a write
  settle the request that write caused, violating `LaneEvidenceRetained`.
- `ListDurableDebts = FALSE` lists only the lanes the catch-up's own crawl
  owed. A request written before a crash is then never listed, because the
  serving lane's watermark already passed the row, violating `Converges`.
- `SettleOnFailedListing = TRUE` settles the durable request when a listing
  fails without advancing the lane's watermark, violating
  `LaneEvidenceRetained`.

[`DocumentLanePolling.cfg`](./DocumentLanePolling.cfg) allows three writes to
the lane, one other touch of the container, two crashes, one disconnect, one
failed listing, and one outside tree listing. TLC explores 4,257,295 generated
states, 1,013,488 distinct states, and depth 33.

The model has one container and one lane that serves its row. Warm catch-up
also pairs the watermarked root lane with an unwatermarked `idsOnly: true`
root-membership sweep that saves no cursor and derives policy-driven access
changes below the root (`Roster Profiles` is a member-readable independent
root listed directly like `Organization Metadata`); that sweep is modeled
separately in
[RootAccessPropagation](./sharing/RootAccessPropagation.md). A crawl that
did not complete vouches for nothing: the catch-up then falls back to listing
every known lane except those listed cleanly after the latest acknowledgement
with no candidate left pending (fenced per container by `pending_generations`
against older concurrent batches in `catchup.rs`, and checked in
[CatchUpCoordination](./CatchUpCoordination.md)) and not forced since. A start
whose connection is never acknowledged is outside the model
([DiscoveryLaneResumption](./DiscoveryLaneResumption.tla) covers the lanes
such a start resumes). The serialized publication order that makes "past the
watermark" mean "not yet served" is
[DiscoveryPublication](./listing/DiscoveryPublication.tla)'s subject. Access
gained or lost through a principal policy changes each row's effective access
level without republishing descendant rows, so it remains outside this
single-lane TLA+ model and is checked in
[RootAccessPropagation](./sharing/RootAccessPropagation.md).

The model has one server that answers every listing from its current state.
Two things production does are assumptions here, not checked properties. A
document-lane listing is assumed to see everything the crawl's page saw: it
carries no publication floor, so a listing answered from an older snapshot
than the page that served the container's row would settle the request
without the change. Production reads one primary database with no query
cache. If replicas or a cache arrive, the request row would keep the
checkpoint of the page that served the row, and the listing would send it
as its floor, as a listing sent `afterParentPage` already does. And each
settling listing is assumed to be answered by its own request: every
listing of full rows (`step_container_document_lanes_batch`) carries lane ids
no other request has and never joins an earlier in-flight request. Only a
heads-only listing
([`query_container_document_lanes`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_wire.rs)
with `heads_only: true` on
[`ContainerDocumentLaneRequest`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_types.rs))
repeats its lane ids and may join an identical one in flight; it moves no
watermark and settles no request, and a heads request joins none but another
heads request.

The idle backfill a regain queues waits for the connect attempt in flight and
is raised behind the catch-up an acknowledgement owes, which takes its lanes
over; after an attempt that ends without one it lists them. It only adds
listings and is not modelled.
