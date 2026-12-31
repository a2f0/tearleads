# Metadata Listing Convergence Mapping

[`MetadataListingConvergence.tla`](./MetadataListingConvergence.tla) models how
a client recovers a peer's container metadata edit whose realtime hint it never
received. A clean metadata document skips its read. A hint is lost while the
client is closed, offline, or not yet subscribed, for instance when another
device of the same identity edits a folder this device has just created or
registered.

The listing reports each container's metadata update count: how many updates
the server holds for the metadata document. Updates are deleted only with their
whole document, so the count only grows. A write to that document, or any other
write that touches the container (`OtherTouch`, such as a write into the folder
or a move), leaves the row past its lane watermark, so the next delta listing
returns it. Each acknowledged connection owes a re-list of the client's lanes
from their watermarks.

A completed pull records a processed cursor with the count of updates through
its bound, as the server counted them. That count includes every update the
client voided (`PeerVoidEdit`), which it judged but whose content it never
holds. The client stops sending the cursor (`WithholdCursor`) after a judge
change, or once its frontier no longer covers the cursor's version. A listing
whose count that cursor does not cover owes the document one read, in memory
and in `container_metadata_revalidations` at the listed count, before the
watermark advances past the row. A read settles the debt only once
the cursor its pull left covers the owed count. A crash loses memory, the
socket and in-flight work. The watermark, the durable debt, the cursor and the
local copy survive, and the store's first pass requeues the debt.

| Model action | Production seam |
| --- | --- |
| `Init` | registration or a create that commits the metadata seed, saving the cursor through it ([`record_committed_seed_progress`](../../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs) called from [`persist_seeded_doc_row`](../../../../packages/core/crates/tearleads-engine/src/auth/register_persist.rs) and [`settle_committed_initial_seed_update`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push_seed.rs)) |
| `PeerEdit` | a peer's accepted metadata write, which stores one update row ([`documentUpdateCountExpression`](../../../../packages/api/src/documents/documentUpdateCount.ts) reads the count the document row keeps of them) and touches the container through [`touchAcceptedSyncTargets`](../../../../packages/api/src/workflows/documents/mutations/syncWriteCommit.ts), publishing a hint that reaches only connected, subscribed clients |
| `PeerVoidEdit` | the same write, of an update this client voids when its pull judges it ([`judge_pulled_updates_on_scratch`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs) and [`record_document_sync_verdicts`](../../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)) |
| `OtherTouch` | [`touchContainers`](../../../../packages/api/src/workflows/documents/mutations/shared/documentRows.ts) for a write into the folder, or [`touchContainerStructure`](../../../../packages/api/src/workflows/containers/mutations/shared/containerStructure.ts) for a move |
| `WithholdCursor` | [`read_sendable_processed_cursor`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs) finding no cursor this client may send |
| `Acknowledge` | [`RealtimeController.handle_containers_ack`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) and [`transition_reconnect_refresh`](../../../../packages/core/crates/tearleads-client/src/subsystems/containers.rs) (`ReconnectRefreshEvent.Acknowledged`) after the interest acknowledgement |
| `BeginListing` | [`step_container_parent_lanes_batch`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers.rs) and [`WasmSyncRuntime.refresh_root_lane`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) listing the root lane and every held parent lane from their watermarks |
| `OweListedRead` | [`owe_listed_metadata_read`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs) in [`apply_parent_lane_items_in_tx`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs), [`WasmSyncRuntime.enqueue_hydrated_container_followups`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) (skipping already-hydrated empty metadata documents whose `snapshot_end_version` is non-empty), [`request_container_metadata_revalidation`](../../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs), and [`SyncEngine.request_metadata_document_sync`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs) |
| `AdvanceWatermark` | [`apply_parent_lane_page`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) saving the page watermark with [`save_container_sync_watermark`](../../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) after its rows are applied |
| `BeginRead` | [`WasmSyncRuntime.admit_metadata_document_sync`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_setup.rs) and [`WasmSyncRuntime.start_live_document_sync`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_lanes.rs) running [`DocumentSyncStepMachine`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) on the container-metadata lane |
| `ResumeRead` | [`DrainPullPagesStep`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull.rs) and [`pull_and_apply_verified_doc_pages`](../../../../packages/core/crates/tearleads-engine/src/seed/container_metadata_pull.rs) continuing multi-page metadata pulls up to an earlier pull's bound |
| `FinishRead` | [`compute_cursor_transition`](../../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs) advancing the cursor via `record_document_sync_verdicts` inside [`commit_pulled_page_to_storage`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs), followed by [`settle_listed_document_read`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs) calling [`settle_container_metadata_revalidation`](../../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs) |
| `Start` | [`WasmSyncRuntime.enqueue_durable_discovery_syncs`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) (`enqueue_unhydrated_container_metadata`) and [`enqueue_owed_document_reads`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs), which reads [`list_container_metadata_revalidations`](../../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs) restoring owed metadata reads on startup |

`EvidenceRetained` requires that while the client is behind, something still
obliges a read: a durable debt, a row the next delta listing will return, or,
while the process is up, a queued read, a fresh read that covers the latest
version, or a re-list that has seen the row behind and not yet owed its read.
`Converges` requires that once edits stop, the client has processed every
update the server holds. `DebtsSettle` requires that every owed read is
eventually settled. `CursorWithinProcessed` checks that the cursor never counts
an update the client has not processed, so covering a listing by the cursor's
count never hides an edit. `CleanEmptySkipsRead` checks that a listing returning
an already-hydrated empty metadata document (`remoteVer = 0`) never owes a
redundant metadata read. Weak fairness covers only the client's own steps
(startup, the listing steps and the read) and the server's delivery of the
interest acknowledgement; no step of another device is needed for the client to
settle, and withholding the cursor is never forced.

Seven guards are parameters with registered negative controls:

- `OweBeforeWatermark = FALSE` advances the watermark past the row before owing
  the read. A crash in between leaves no evidence, violating
  `EvidenceRetained`.
- `CoverByProcessedCount = FALSE` covers a listed count by the updates whose
  content the local copy holds. A void update is never among them, so the read
  a listing owes never settles, violating `DebtsSettle`. The client still
  converges: each read finds nothing new.
- `SettleOnlyIfUnchanged = FALSE` lets a read that began before a peer's hinted
  edit clear that hint with its older snapshot. The owed count still keeps a
  durable debt open, but the watermark may already have passed the row, so
  nothing re-lists it until the next connection, violating `Converges`.
- `SettleResumedPull = TRUE` lets a pass that resumed an earlier pull clear a
  hint for an edit past that pull's bound, violating `Converges` for the same
  reason.
- `RestoreOnStart = FALSE` keeps the durable debt but never requeues it. The
  watermark already passed the row, violating `Converges`.
- `RelistOnAcknowledge = FALSE` drops the re-list after an acknowledged
  connection, so an edit whose hint was lost is never found, violating
  `Converges`.
- `SkipCleanEmptyMetadata = FALSE` marks an already-hydrated empty metadata
  document (`remoteVer = 0`, where `committed_version` stays `None` while
  `snapshot_end_version` is populated) as behind on every listing touch,
  violating `CleanEmptySkipsRead`.

[`MetadataListingConvergence.cfg`](./MetadataListingConvergence.cfg) allows two
peer edits, one other touch, one crash, one disconnect, one resumed pull and one
withheld cursor. TLC explores 647,377 generated states, 154,634 distinct states,
and depth 27.
[`MetadataListingConvergenceVoids.cfg`](./MetadataListingConvergenceVoids.cfg)
trades one peer edit for a void one and carries the `CoverByProcessedCount`
control: 1,294,561 generated states, 309,200 distinct states, and depth 27.

The model has one container, with the client holding every update the server
does at the start, as after registration or a create. `OtherTouch` changes only
the row, never the metadata count, so it owes no read; the comparison is
clock-free. `remoteVer + touches` is this row's publication order. A page saves
the position it captured, so a later commit remains above the watermark.
[DiscoveryPublication.tla](./DiscoveryPublication.tla) checks the underlying
ordering with two concurrent writers and a page size of one. A writer takes
the publication lock when allocating its position and releases it on commit
or abort. The registered negative control releases the serialization rule,
allowing an older position to commit behind an applied page. Outside the model:
minimum commit positions and replica lag (the forced read uses the stored
commit position as its floor, as a hint-forced read does, and a read served by
a lagging replica leaves a cursor below the owed count, so the debt stays),
several containers per lane, lane paging, access changes, and the read that a
folder listed outside its signed parent owes. That debt is a row like any other,
but
[`settle_listed_document_read`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs)
settles it only once `container_listed_places` no longer names the folder: the
verified head names the listed parent, or a later listing agrees with that head.
Until then every start asks for the folder again, even if a read of another folder
with the same name document has settled the debt.
