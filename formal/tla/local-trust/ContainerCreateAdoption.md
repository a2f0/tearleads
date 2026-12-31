# Pending container create adoption

[`ContainerCreateAdoption.tla`](./ContainerCreateAdoption.tla) models a
container create that committed while its response was lost, followed by a
listing or retry after another writer moved or permanently deleted the folder.
The pending intent must be adopted only through its signed epoch-1 create
lineage. While it was pending, the user may have moved the folder locally or
made extra offline metadata edits, and another writer may have moved or
permanently deleted it remotely. A foreign create under the same id must not
stop the rest of the lane's pass, and a peer permanent delete must settle
cleanly without dropping extra offline edits or stranding an unedited birth
metadata seed.

| Model action or predicate | Production seam |
| --- | --- |
| `Hydrate` / `hydrated` | [`prepare_create_replay`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) and [`handle_create_replay_error`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) route hydrated and conflicted creates to [`try_adopt_existing_container_create`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) |
| `listedScope` / `DiscoverContainer` / `VerifyContainerAdoption` | a hydrated or conflicting remote container reaches `try_adopt_existing_container_create` instead of settling from an unsigned listing |
| `AdoptContainerCreate` | [`verify_adoptable_self_authored_create`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs), [`verify_adoptable_container_identity`](../../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs), and [`trace_create_manifest_bundle`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) walk verified `containerManifestHistory` to the epoch-1 create manifest and check signer, organization, and system slot |
| `LocalMove` / `desired` / `queuedTo` / `queuedFrom` | [`persist_container_move_savepoint`](../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) updates the pending create intent before remote settlement, or queues a move intent preserving its original source parent once the folder is remote |
| `RemoteMove` / `remoteParent` | `verify_adoptable_container_identity` reads the verified head's `parentContainerId` while proving birth lineage from the epoch-1 create |
| `OwedMove` / `CiteVerifiedHead` / `PreviousParent` | [`settle_container_create_intent_cas`](../../../packages/core/crates/tearleads-client/src/repos/intents/intent_create_ops.rs) and [`reconcile_adopted_create_placement`](../../../packages/core/crates/tearleads-client/src/repos/intents/intent_create_ops.rs) settle the create intent, update `containers.parent_id` when untouched, or queue/rebase an owed move against the verified head parent |
| `SettledMove` / `KeepQueuedMove` | [`apply_parent_lane_items_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) preserves optimistic placement and updates the queued move source via [`update_unsynced_container_move_source`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) |
| `RemoteDelete` / `NotFoundOnAdoption` / `CrawlOnNotFound` / `unavailable` / `crawlRequested` | [`park_deleted_create_for_parent_crawl`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) parks HTTP 404 `container_not_found` as `unavailable` (`destination_deleted`) without erasing local state and returns [`ContainerCreateReplayOutcome.ParentCrawlNeeded`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) for the target and recorded source parents, widening once per parked revision to remaining cached synced organization parents via [`collect_widened_org_parents_for_deleted_creates`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_reconcile.rs) if those initial lanes finish without resolving the folder |
| `TombstoneArrives` / `CleanBirthSeedOnTombstone` / `tombstoned` / `extraEdit` / `dormantRetained` | inside the atomic [`apply_parent_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) savepoint, pre-deletion container ancestry and organization ids are snapshotted before [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs), then [`reconcile_quarantined_creates_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) plus [`settle_quarantined_container_create_cas`](../../../packages/core/crates/tearleads-client/src/repos/intents/intent_create_ops.rs) settle every unsynced create intent under a `deleted` tombstone (clearing an unedited birth seed for explicitly deleted folders, retaining `dormant_container_metadata` for extra offline edits, foreign creates, and offline subfolders under a deleted ancestor, and preserving `access_revoked` work with dormant retention for unreachable creates) |
| `RefuseForeignCreate` / `ParkForeignCreates` / `parked` | `try_adopt_existing_container_create` records foreign-create refusals via [`record_local_intent_error_cas`](../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs), returning [`ContainerCreateReplayOutcome.Parked`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) |
| `SiblingSync` / `LaneHalted` | [`select_create_intent`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) skips parked intents so [`replay_container_create_intent`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) continues with the next pending intent |
| `seedQueued` / `seedCommitted` | [`build_optional_metadata_seed`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_create.rs) and [`build_initial_seed_update_for_local_doc`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs) pick the first queued metadata update for [`create_container`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_create.rs) to send as `initialSync` |
| `KeepMetadataSeedOnAdoption` / `SyncMetadataSeed` | `try_adopt_existing_container_create` settles only the create intent without calling [`settle_committed_initial_seed_update`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs), leaving the queued seed for the container metadata sync pass; [`dispatch_intent_replay_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_select.rs) schedules metadata sync when queued updates remain |
| `WriteIntoFolder` / `HoldPendingWrites` / `wroteUnadopted` | [`has_unsynced_container_create_intent`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs), `select_create_intent`, [`admit_metadata_document_sync`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_setup.rs), [`prepare_move_replay`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs), and [`select_local_document_create`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) defer child creates, container moves, document creates, and metadata sync while the folder's create is still unsynced |

The configuration has three parents and two scopes: the device's own create
and a foreign one. The create committed under the first parent. TLC explores
hydration at any point, local moves before and after it, remote moves and
remote permanent deletes while the intent is pending, extra offline metadata
edits, and both listings.

It checks eight properties:

- adoption preserves the verified intended scope;
- the settled move cites the parent the folder sits under now;
- settlement places the folder where the user last put it, or keeps a remote
  move when the user never moved it;
- no folder move, document move, child or document create, or metadata
  edit is written into the folder while its create is pending;
- a later intent in the same pass eventually syncs, under fairness for
  adoption, refusal, and that intent;
- the folder's metadata seed leaves the queue only once the server holds it
  or a deletion tombstone settles an unedited birth seed;
- extra offline metadata edits survive peer permanent deletion via dormant
  retention (`dormant_container_metadata`);
- a remotely deleted folder create eventually settles out of `pending` and
  `unavailable` (clearing an unedited birth seed or retaining extra edits).

Eight negative controls remove signed-create verification, current-parent
citation, keeping a queued move, parking, holding writes into a pending
folder, keeping the metadata seed on adoption, crawling the parent lane on
`404 container_not_found`, and cleaning an unedited birth metadata seed on
tombstone arrival. Without the queued-move rule, the owed move both cites a
parent that never committed and takes over the queued destination; TLC reports
the stale citation first.

A foreign create under the device's own id no longer follows from an
organization billing purge: the purge reserves each id it frees for the purged
organization's owner, and the server refuses it to every other user
([reserved ids](../../../docs/developer/billing/billing-purge-recovery.md#reserved-ids)).
Such a create can now come only from a dishonest server, and
`RefuseForeignCreate` with `ParkForeignCreates` remain the defense against it.

Settlement compares the desired parent with the created one, so a local move
away and back while another writer moved the folder keeps the remote move. The
model does not prove cryptography or the move replay itself. It also leaves out
settlement's compare-and-set against a revision re-queued mid-pass, which
persistence tests cover. A transient read failure that is neither a foreign
create nor `404 container_not_found` is modeled as taking no step: it is
recorded and retried on a later pass. It starts from a lost response, so it
leaves out the acknowledged seeded create, which settles the seed and skips the
folder's first metadata read; a peer's hint arriving before that response is
the step [QueuedDocumentCreate](./authoring/QueuedDocumentCreate.md) models with
`PeerEditIsPulled`.
