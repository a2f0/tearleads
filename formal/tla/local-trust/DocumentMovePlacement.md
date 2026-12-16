# Document move placement during background sync

[`DocumentMovePlacement.tla`](./DocumentMovePlacement.tla) models the local
placement of one document through two move intents, signed link/unlink replay,
delayed discovery, and delayed local reads. A pending intent owns local
placement; intermediate server membership must not make an optimistically
trashed item reappear in its source folder.

| Model action or predicate | Production seam |
| --- | --- |
| `QueueMove` | [`relink_document`](../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) updates local projections (`write_relink_projections`) and atomically enqueues or coalesces the placement intent and link targets (`persist_relink_intent`, `coalesce_placement_targets`) inside one savepoint |
| `Link`, `Unlink`, `ProtectPending` | [`replay_document_placement_intent`](../../../packages/core/crates/tearleads-engine/src/sync/document_link_set_helpers.rs) replays `DocumentLinkSetOp.Link` targets before `DocumentLinkSetOp.Unlink` targets via [`mutate_document_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/document_link_set.rs); [`hold_container_document_tombstones`](../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs) skips documents with a pending `LocalIntentLane.DocumentPlacement` intent in `local_intents` |
| `Settle`, `CheckRevision` | `replay_document_placement_intent` checks the exact intent revision via [`delete_local_intent_cas`](../../../packages/core/crates/tearleads-client/src/repos/intent_ops.rs) inside its settlement savepoint and recomputes access (`recompute_documents_effective_access_for_server_ids`) |
| `LoseResponse`, `CaptureSettledEpoch` | [`check_idempotent_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/document_link_set.rs) verifies the writer projection via [`fetch_and_verify_document_projection`](../../../packages/core/crates/tearleads-engine/src/sync/executor_trust.rs) and persists its linked containers, manifest hash, and epoch via [`persist_link_set_local_ack`](../../../packages/core/crates/tearleads-engine/src/sync/document_link_set_helpers.rs) before clearing the intent |
| `ApplyTombstone`, `ProtectPendingTombstones` | [`apply_document_lane_tombstones`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs) removes unlinked containers inside the page savepoint; `hold_container_document_tombstones` protects documents with pending `LocalIntentLane.DocumentPlacement` intents in `local_intents` |
| `ApplyListingTombstone`, `TombstonesRequireSignedEvidence`, `CheckTombstoneEvidenceEpoch` | `apply_document_lane_tombstones` applies listing tombstones only when strictly newer than a same-page live item (`iso_timestamp_is_strictly_newer`); `hold_container_document_tombstones` persists deferred or attempted holds (`TombstoneHoldMode.Deferred`, `TombstoneHoldMode.Attempted`), and [`save_document_discovery_head`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs) rejects epoch regression or same-epoch equivocation on verified heads before [`replace_document_container_links`](../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) |
| `PeerPurge` | A different authorized client purges the document; [`verify_and_commit_document_purge_proof`](../../../packages/core/crates/tearleads-engine/src/sync/purge.rs) verifies its terminal signed proof and pins [`record_document_purge_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs), which [`apply_document_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs) checks through [`get_document_purge_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs) |
| `CapturePage`, `CheckPageSignature` | [`verify_document_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) verifies each discovered head's signed link set, and `save_document_discovery_head` caches verified heads under [`is_discovery_generation_current`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery.rs) |
| `ApplyPage`, `CheckEpoch` | [`step_container_document_lanes_batch`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs) and `apply_document_lane_page` apply single and batched-lane discovery pages atomically, while [`resolve_discovered_doc_record`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) checks that the served access epoch is not below the stored local epoch before refreshing links and access state |
| `StartRead`, `FinishRead`, `CheckReadPlacement` | [`LocalProjectionCoordinator.refresh_persisted_document`](../../../packages/core/crates/tearleads-engine/src/editing/local_projection.rs) advances `document_revision` on local writes, and `LocalProjectionCoordinator.apply_reconciled` discards stale reads captured at an older revision (`load_container_delta`) |
| `RefreshReadSummary`, `CheckReadMembership` | [`query_container_document_summaries`](../../../packages/core/crates/tearleads-engine/src/editing/local_projection_queries.rs) loads container summaries and populates linked container maps only for the returned summaries via [`list_document_container_links`](../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) |
| `StablePlacement`, `StableView` | `query_container_document_summaries` and [`LocalProjectionCoordinator.load_container_delta`](../../../packages/core/crates/tearleads-engine/src/editing/local_projection.rs) expose the chosen local placement throughout replay |

Served evidence is not honest by construction. `signed` holds every link-set
[head](../../../docs/glossary/sync.md#head) the document's signers committed.
`CapturePage` may serve any head, current, older, or made up, and the device
keeps it only when its signature verifies. A listing tombstone carries a head as
evidence instead of reading the server's live state: the gate requires a signed
head that no longer links the container and is no older than the device's own
head.

The bounded model checks safety, with ten negative controls disabling
ownership, epoch, revision, read, response-recovery, page-signature, and
tombstone-evidence guards independently.
`CheckPageSignature = FALSE` applies a made-up page, and
`CheckTombstoneEvidenceEpoch = FALSE` lets an older signed head remove a link a
later move restored; both violate `StablePlacement`. Regression tests cover a refresh
between real signed link/unlink operations, sequential trash moves during
discovery, superseded replay rollback,
first-hydration reads, and a listing tombstone that the verified head still
links being refused while an unverifiable one is held and hidden rather than
applied. A listing tombstone is an environment input, so
`ApplyListingTombstone` can examine any local link. `PeerPurge` permits an
initial purge by another client, so the passing model exercises a successful
signed removal as well as refusal while the head still links the container.
`StablePlacement` and `StableView` allow an empty placement only when the
signed remote link set is empty, which represents terminal purge evidence.
This model excludes new local moves after `PeerPurge`; local writes racing an
unseen purge remain outside its scope. The negative control
still catches an unsigned removal while the remote head links the original
container.

The model abstracts cryptography, content, network failures, and SQL internals.
Its verified evidence also covers the exact-head cache that organization
provisioning and document creation seed for documents the client signed and
the server acknowledged. Each such head is pinned as a verification
[checkpoint](../../../docs/glossary/sync.md#checkpoint) first: provisioning pins
it in the same transaction, and a create's acknowledgement pins it before the
head is seeded. The cache serves a head only while its checkpoint still names
that hash and epoch, so the seeding adds no model action. The local relink
transaction includes intent enqueue or settlement and link writes. The server
still performs link and unlink
separately; waiting in the unlink phase models a failed request awaiting retry.
The two destinations are distinct, and each replay completes before another
begins. Read sets abstract membership while `readSummary` models a separately
loaded preferred placement. Production emits explicit placement metadata for
creates, identity changes, and structural relinks, including those that keep the
same preferred container. Reconciliation reads capture a local write revision in
`load_container_delta`; `apply_reconciled` refuses a delta if a write or runtime
reset intervened and schedules a fresh local read. This model does not claim
liveness without network recovery or authority, or model arbitrary later moves
by other devices.
