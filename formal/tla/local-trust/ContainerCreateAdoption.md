# Pending container create adoption

[`ContainerCreateAdoption.tla`](./ContainerCreateAdoption.tla) models a
container create that committed while its response was lost, followed by a
listing that carries the container. The pending intent
must be adopted only through the signed epoch-1 create. While it was pending,
the user may have moved the folder locally and another writer may have moved
it remotely. A foreign create under the same id must not stop the rest of the
lane's pass.

| Model action or predicate | Production seam |
| --- | --- |
| `Hydrate` / `hydrated` | [`prepare_create_replay`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) and [`handle_create_replay_error`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) route conflicted creates to [`try_adopt_existing_container_create`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) |
| `listedScope` / `DiscoverContainer` / `VerifyContainerAdoption` | a conflicting or already-created remote container reaches `try_adopt_existing_container_create` |
| `AdoptContainerCreate` | [`verify_adoptable_self_authored_create`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) and [`verify_adoptable_container_identity`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) inspect the verified epoch-1 create manifest and check signer, organization, parent, and system slot |
| `LocalMove` / `desired` / `queuedTo` / `queuedFrom` | [`persist_container_move_savepoint`](../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) updates the pending create intent before remote settlement, or queues a move intent preserving its original source parent once the folder is remote |
| `RemoteMove` / `remoteParent` | `verify_adoptable_container_identity` reads the verified head's `parentContainerId` |
| `OwedMove` / `CiteVerifiedHead` / `PreviousParent` | [`settle_container_create_intent_cas`](../../../packages/core/crates/tearleads-client/src/repos/intent_ops.rs) settles the create intent and unblocks any queued move intent against the verified parent |
| `SettledMove` / `KeepQueuedMove` | [`apply_parent_lane_items_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs) preserves optimistic placement and updates the queued move source via [`update_unsynced_container_move_source`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) |
| `RefuseForeignCreate` / `ParkForeignCreates` / `parked` | `try_adopt_existing_container_create` records foreign-create refusals via [`record_local_intent_error_cas`](../../../packages/core/crates/tearleads-client/src/repos/intent_ops.rs), returning [`ContainerCreateReplayOutcome.Parked`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) |
| `SiblingSync` / `LaneHalted` | [`select_create_intent`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_intent_eligible.rs) skips parked intents so [`replay_container_create_intent`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) continues with the next pending intent |
| `seedQueued` / `seedCommitted` | [`build_optional_metadata_seed`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_create.rs) and [`build_initial_seed_update_for_local_doc`](../../../packages/core/crates/tearleads-engine/src/sync/document_push.rs) pick the first queued metadata update for [`create_container`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_create.rs) to send as `initialSync` |
| `KeepMetadataSeedOnAdoption` / `SyncMetadataSeed` | `try_adopt_existing_container_create` settles only the create intent without calling [`settle_committed_initial_seed_update`](../../../packages/core/crates/tearleads-engine/src/sync/document_push.rs), leaving the queued seed for the container metadata sync pass; [`dispatch_intent_replay_lane`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_intent_select.rs) schedules metadata sync when queued updates remain |
| `WriteIntoFolder` / `HoldPendingWrites` / `wroteUnadopted` | `select_create_intent`, [`prepare_move_replay`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs), and [`select_local_document_create`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_intent_lanes.rs) defer child creates, container moves, and document creates while the target container has no server creation timestamp |

The configuration has three parents and two scopes: the device's own create
and a foreign one. The create committed under the first parent. TLC explores
hydration at any point, local moves before and after it, remote moves while
the intent is pending, and both listings.

It checks six properties:

- adoption preserves the verified intended scope;
- the settled move cites the parent the folder sits under now;
- settlement places the folder where the user last put it, or keeps a remote
  move when the user never moved it;
- no folder move, document move, child or document create, or metadata
  edit is written into the folder while its create is pending;
- a later intent in the same pass eventually syncs, under fairness for
  adoption, refusal and that intent;
- the folder's metadata seed leaves the queue only once the server
  holds it: the lost response may have been the seeded create's or a plain
  fallback's, so adoption keeps the seed queued.

Six negative controls remove signed-create verification, current-parent
citation, keeping a queued move, parking, holding writes into a pending
folder, and keeping the metadata seed on adoption. Without the queued-move rule,
the owed move both cites a parent that never committed and takes over the
queued destination; TLC reports the stale citation first.

A foreign create under the device's own id no longer follows from an
organization billing purge: the purge reserves each id it frees for the purged
organization's owner, and the server refuses it to every other user
([reserved ids](../../../docs/developer/billing/billing-purge-recovery.md#reserved-ids)).
Such a create can now come only from a dishonest server, and
`RefuseForeignCreate` with `ParkForeignCreates` remain the defense against it.

Remote deletes are not held, and the model has no delete action. Settlement
compares the desired parent with the created one, so a local move away and
back while another writer moved the folder keeps the remote move. The model
does not prove cryptography or the move replay itself. It also leaves out
settlement's compare-and-set against a revision re-queued mid-pass, which
persistence tests cover. A failed read that is not a foreign create is modeled
as taking no step: it is recorded and retried on a later pass. It starts from
a lost response, so it leaves out the acknowledged seeded create, which settles
the seed and skips the folder's first metadata read; a peer's hint arriving
before that response is the step
[QueuedDocumentCreate](./QueuedDocumentCreate.md) models with
`PeerEditIsPulled`.
