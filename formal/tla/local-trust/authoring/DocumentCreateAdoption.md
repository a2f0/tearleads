# Retried document create adoption

[`DocumentCreateAdoption.tla`](./DocumentCreateAdoption.tla) models a document
create that committed while its response was lost. The document's id is
derived from its local id, so the retry is refused as already existing and
adopts the committed document. Between the commit and the retry, honest peers
may move the document, delete it (a move to Trash), link it into another
folder or unlink it, rekey its folder, or move it where its author cannot
read it; and this device's own user may move the still-unsent document to
another readable folder. None of that may leave the retrying device failing
every pass: a device's writes must not wait on what another honest device did,
and its own move must not be lost.

| Model action or predicate | Production seam |
| --- | --- |
| `Init` / `signer` / `birth` | [`derive_stable_document_id`](../../../../packages/core/crates/tearleads-engine/src/auth/mod.rs) gives the retry the id the lost create committed under; the API answers `document_manifest_already_exists`, which [`promote_local_document_in_container`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) routes to [`adopt_conflicted_document_manifest`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) |
| `PeerMove` / `PeerLink` / `PeerUnlink` / `links` | another device's [`mutate_document_link_set`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs) commits `DocumentLinkSetOp.Link` and `DocumentLinkSetOp.Unlink` events, which become the document's head |
| `PeerRekeyFolder` / `stale` | a folder move or revoke rotates the folder key; [`is_content_key_bundle_stale`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_stale_heal.rs) detects the stale content-key bundle on the document's writer projection |
| `PeerDenyMoveTarget` / `targetDenied` / `ReconcileParkedMove` | a peer revokes write access to or deletes the target folder while the document remains readable; [`replay_document_placement_intent`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) reconciles local links from [`fetch_and_verify_document_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_trust.rs) before parking, or when that projection was evicted mid-replay requests durable lane revalidation via [`request_revalidation_for_unreconciled_parked_move`](../../../../packages/core/crates/tearleads-engine/src/editing/document_relink_intent.rs), so refused moves never strand local placement |
| `LocalMove` / `createTargets` / `RecordCreateTargets` | [`record_document_create_target`](../../../../packages/core/crates/tearleads-client/src/repos/document_create_targets.rs) durably appends each document-create target container into `documents.create_target_container_ids` before dispatch ([`record_create_target_if_posting_document`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) and [`promote_local_document_in_container`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs)), so moving the local-only document via [`relink_document`](../../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) preserves the prior target until adoption or promotion calls [`clear_document_create_targets`](../../../../packages/core/crates/tearleads-client/src/repos/document_create_targets.rs) |
| `Retry` / `OwnCreate` / `AdoptByBirth` / `InDesired` | `adopt_conflicted_document_manifest` verifies the served projection via [`fetch_and_verify_document_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_trust.rs), then [`classify_birth_manifest_match`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs) walks the verified manifest history back to its birth entry and compares the current and birth organization and birth container against the pending create's current and recorded prior targets |
| `ReplayMove` / `moveOwed` / `ReplayLocalMove` | when adoption recognizes a prior create target (or an in-flight local move), [`apply_adopted_links_and_optional_move`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_move.rs) keeps `desired` plus any peer-added links locally and queues a non-replace `document.placement` (`document.move` or `document.link`) intent unlinking only still-linked birth containers while keeping/linking `desired`, which [`replay_document_placement_intent`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set_helpers.rs) replays on the server |
| `CheckCreateSigner` / `Genuine` / `adopted` | `classify_birth_manifest_match` refuses a create signed by anyone other than the active author's user id |
| `Adoptable` / `AcceptStaleBundle` | [`verify_document_writer_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) accepts a verified content-key bundle whose link-set manifest hash appears anywhere in the verified document manifest chain, as document sync does |
| `Readable` / `ReportRefusedRead` / `accessLost` / `outcome` | `adopt_conflicted_document_manifest` reads through `fetch_and_verify_document_projection`, records `write_access_denied` via [`set_document_sync_failure`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs) on HTTP 403, and returns `LocalDocumentPromoteOutcome.AccessDenied` without failing the lane |
| `ParkForeignCreate` / `parked` / `LaneHalted` / `SiblingSync` | on `BirthManifestMatch.Foreign`, `adopt_conflicted_document_manifest` calls [`park_foreign_document_create`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_cleanup.rs), which re-checks the live container inside a savepoint (skipping parking if the document moved while the 409 projection check was in flight) before recording `foreign_document_create` via `set_document_sync_failure`, clearing `create_target_container_ids`, and returning `LocalDocumentPromoteOutcome.CreateConflict` so [`apply_intent_replay_success`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) settles `LocalIntents` and [`select_local_document_create`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) skips the parked document while draining sibling local writes; [`request_container_document_crawl_recovery`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_workflow_codec.rs) and `resolve_discovered_doc_record` preserve the refusal, while moving the parked local copy to a different folder in [`relink_document`](../../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) clears `foreign_document_create` and re-enqueues `LocalIntents` so an own create moved into its birth folder can adopt |
| `ListLanes` / `listingOwed` / `placed` | [`apply_document_lane_page`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) resolves each listed document via [`resolve_discovered_doc_record`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs), which binds nothing to a pending create, skipping link and projection overwrites while a `document.placement` intent is pending and otherwise placing it with [`replace_document_container_links`](../../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) and [`update_document_projection_container`](../../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) |
| `deferred` / `KeepDeferredListing` | `resolve_discovered_doc_record` answers `ResolvedDiscoveredDoc.DeferredCreateRetry` while a create is pending, and [`finish_document_lane_page_state`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_move.rs) then keeps the lane's watermark and records a request with [`request_document_lane_revalidations`](../../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs). The model lets the watermark pass and keeps the listing, which comes to the same |
| `Retry` releasing `deferred` | [`persist_promoted_local_document`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_promote.rs) and `adopt_conflicted_document_manifest` assign the remote id and refresh links via [`update_local_document_projection_and_links`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) inside a savepoint, and [`apply_intent_replay_success`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) requests follow-up sync or a container document-lane crawl (`request_document_lane_crawl`) |

The configuration has the folder the create targeted, another readable
folder, one the author cannot read, and two signers. The document under the
derived id starts as any of them made it in any folder, so it is either this
device's own create or a foreign one. Peers make up to three changes and the
local user makes up to two moves before retry; neither gets fairness, only
the retry and placement replay are fair.

It checks five safety properties and two liveness properties:

- `AdoptedCreateIsOwn`: the device adopts only a document this user created,
  in a folder this device targeted for creation (current or previously recorded
  in `documents.create_target_container_ids`);
- `UnreadableCreateIsReported`: a retry or placement replay whose read the
  server refuses leaves the lost access recorded on the queued write;
- `PlacementFollowsHead`: an adopted record with no pending placement move or
  listing owed sits where the verified head links the document, whether or not
  the retry had anything to send;
- `OwnMoveReachesServer`: without peer interference, an own-device move before
  create retry reaches the server once adoption and placement replay finish;
- `OwnCreateSettles`: this device's own create is eventually and for good
  either adopted (with any queued move finished), or waiting for access it lost
  with that recorded. It is never left refused on every pass;
- `SiblingEventuallySyncs`: a later local document create in `LocalIntents`
  eventually syncs even when an earlier create collided with a foreign document.

Nine negative controls restore the current-placement check, refuse a stale
bundle, and forget prior create targets on local move (all three break
`OwnCreateSettles`), adopt any signer's create (`AdoptedCreateIsOwn`), drop the
refused read (`UnreadableCreateIsReported`), acknowledge a pending create's
listing or park a refused move without reconciling from the verified head (both
break `PlacementFollowsHead`), adopt after a local move without replaying
the move (`OwnMoveReachesServer`), and fail the pass instead of parking a
foreign create (`SiblingEventuallySyncs`). The deferred-listing control shows
what placement rests on. Discovery cannot bind a pending create to a listed
document, and the model lets the lane's watermark pass it. The adopted record's
queued row cannot be relied on to have the lanes list the document again: a
create whose seed already committed settles that row by content, and the API
publishes nothing. So the listing stays owed and becomes due when the record
takes its id.

The scenarios are in
[`createRetryAfterPeerChange.test.ts`](../../../../packages/bob-and-alice/src/scenarios/creates/createRetryAfterPeerChange.test.ts),
[`createRetryAfterFolderChange.test.ts`](../../../../packages/bob-and-alice/src/scenarios/creates/createRetryAfterFolderChange.test.ts),
and
[`createRetryForeignCollision.test.ts`](../../../../packages/bob-and-alice/src/scenarios/creates/createRetryForeignCollision.test.ts);
the birth-manifest check and post-adoption move queueing live in
[`adopt_decisions.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs),
[`executor_doc_adopt.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs),
and
[`executor_doc_adopt_move.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_move.rs).

The model leaves four things out. `Retry` sends, classifies, and parks
atomically, so an in-flight `LocalMove` between the `409` and the projection
response (guarded in `park_foreign_document_create` by re-checking the live
container) is covered by Rust unit tests
([`tests_foreign_doc_create.rs`](../../../../packages/core/crates/tearleads-runtime/src/documents/tests_foreign_doc_create.rs))
rather than split steps in TLA+, and `OwnCreateSettles` scopes to `birth = Target`
rather than a misplaced own create that the user moves into its birth folder
later. A record that an earlier client bound to a foreign document from an
unsigned listing is not modelled;
[`leave_foreign_document`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_cleanup.rs)
frees it before its next push
([`tests_foreign_doc_bound.rs`](../../../../packages/core/crates/tearleads-runtime/src/documents/tests_foreign_doc_bound.rs)).
The staged listing's backoff is
abstracted: the model treats a released listing as owed at once, which is what
the release and the reconciler's wake give a device-first host; a host with no
reconciler applies it at its next listing of that folder. Signatures,
checkpoints, the stale bundle's healing and the seed's settlement are
abstracted; the seed's own rules are in
[QueuedDocumentCreate](./QueuedDocumentCreate.md).
