# Document move placement during background sync

[`DocumentMovePlacement.tla`](./DocumentMovePlacement.tla) models the local
placement of one document through two move intents, signed link/unlink replay,
delayed discovery, and delayed local reads. A pending intent owns local
placement; intermediate server membership must not make an optimistically
trashed item reappear in its source folder.

| Model action or predicate | Production seam |
| --- | --- |
| `QueueMove` | [`relink_document`](../../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) updates local projections (`write_relink_projections`) and atomically enqueues or coalesces the placement intent and link targets (`persist_relink_intent`, `coalesce_placement_targets`) inside one savepoint |
| `Link`, `Unlink`, `ProtectPending` | [`replay_document_placement_intent`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) replays `DocumentLinkSetOp.Link` targets before `DocumentLinkSetOp.Unlink` targets via [`mutate_document_link_set`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs); [`hold_listed_tombstones`](../../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_listing.rs) and [`settle_document_by_verified_head`](../../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_settle.rs) leave a document with a queued `LocalIntentLane.DocumentPlacement` intent in `local_intents` where it is |
| `Settle`, `CheckRevision` | `replay_document_placement_intent` checks the exact intent revision via [`delete_local_intent_cas`](../../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs) inside its settlement savepoint and recomputes access (`recompute_documents_effective_access_for_server_ids`) |
| `LoseResponse`, `CaptureSettledEpoch` | [`check_idempotent_link_set`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs) verifies the writer projection via [`fetch_and_verify_document_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_trust.rs) and persists its linked containers, manifest hash, and epoch via [`persist_link_set_local_ack`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) before clearing the intent |
| `ApplyTombstone`, `ProtectPendingTombstones` | `hold_listed_tombstones` hides the document in the listed container inside the page savepoint and keeps its link; a document with a queued `LocalIntentLane.DocumentPlacement` intent in `local_intents` is skipped, and the lane lists it again |
| `ApplyListingTombstone`, `TombstonesRequireSignedEvidence`, `CheckTombstoneEvidenceEpoch` | `hold_listed_tombstones` stores a hold only for a tombstone that is strictly newer than a same-page live item (`iso_timestamp_is_strictly_newer`). [`HeldPlacementStep`](../../../../packages/core/crates/tearleads-engine/src/sync/placements/step_held_placements.rs) reads the head, and `settle_document_by_verified_head` drops the link only if a head that is no older than the checkpoint ([`document_manifest_is_current`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection_checkpoints.rs)) omits the container; [`next_placement_evidence`](../../../../packages/core/crates/tearleads-client/src/sync/placement_evidence.rs) is the transition of a hold |
| `PeerPurge` | A different authorized client purges the document; [`verify_and_commit_document_purge_proof`](../../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge.rs) verifies its terminal signed proof and pins [`record_document_purge_checkpoint`](../../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs), which [`apply_document_lane_page`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) checks through [`get_document_purge_checkpoint`](../../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs) |
| `CapturePage`, `CheckPageSignature` | [`verify_document_writer_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) verifies the signed link set of each head that a listing makes the device read; the listing's own links and level are never stored |
| `ApplyPage`, `CheckEpoch` | `apply_document_lane_page` makes a document owe a read if its row names another head than the verified one (`shows_listed_head`), and `settle_document_by_verified_head` stores the folders, epoch, hash and access level of a verified head, unless `document_manifest_is_current` finds a newer one |
| `StartRead`, `FinishRead`, `CheckReadPlacement` | [`createEngineLocalProjectionView`](../../../../packages/app/src/stores/device-first/engineLocalProjectionView.ts) reads in one pass at a time, and a change during a pass asks for one more ([`transitionDocumentSummaryDirectory`](../../../../packages/app/src/stores/documents/documentSummaryDirectoryMachine.ts)), so a read from before a move never replaces one from after it |
| `RefreshReadSummary`, `CheckReadMembership` | [`list_all_documents_core`](../../../../packages/core/crates/tearleads-runtime/src/queries/commands_queries.rs) selects the documents of a folder, by their own place and by their links ([`in_container_sql`](../../../../packages/core/crates/tearleads-runtime/src/documents/document_placements.rs)), inside one [`ReadTransaction`](../../../../packages/core/crates/tearleads-runtime/src/read_transaction.rs). The links leave out those that a tombstone hides ([`shown_links_sql`](../../../../packages/core/crates/tearleads-client/src/repos/tombstone_holds.rs)) |
| `StablePlacement`, `StableView` | `list_all_documents_core` and [`digest_document_folders`](../../../../packages/core/crates/tearleads-runtime/src/documents/commands_document_digests.rs) read the place that `write_relink_projections` stored, which a replay leaves as it is |

Served evidence is not honest by construction. `signed` holds every link-set
[head](../../../../docs/glossary/sync.md#head) the document's signers committed.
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
[checkpoint](../../../../docs/glossary/sync.md#checkpoint) first: provisioning pins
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
