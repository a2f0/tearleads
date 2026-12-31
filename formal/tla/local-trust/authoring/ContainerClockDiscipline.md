# Container clock discipline

[`ContainerClockDiscipline.tla`](./ContainerClockDiscipline.tla) models one
container row's durable `local_updated_at` and `server_updated_at` clocks under
interleaved local edits, server acknowledgements (share, create settlement,
move settlement, and remote hydration), metadata sync settlement, and conflict
or create-adoption settlement.

The write queue includes a fallback branch (`PENDING_WRITE_SOURCE_SQL`) that
surfaces any container row whose `local_updated_at > server_updated_at` when no
other queued update or intent covers it. The structural sync lane inspects
`local_intents` and `document_history_updates`, never timestamp drift, so any
clean server acknowledgement that stamps client wall clock or stale pre-scan
timestamps leaves a stuck phantom pending write until a later remote listing
re-hydrates the container. Conversely, while real local work survives, a server
acknowledgement must not overwrite a newer local edit clock.

| Model action or predicate | Production seam |
| --- | --- |
| `HasPendingWork` | [`list_queued_history_updates`](../../../../packages/core/crates/tearleads-client/src/repos/history/history.rs) and [`has_unsynced_container_structural_intent`](../../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) |
| `ResolveServerAckClock` | [`upsert_container`](../../../../packages/core/crates/tearleads-client/src/repos/containers.rs) and [`build_hydrated_container_record`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_types.rs) recording server and local container timestamps |
| `CommitShare` / `ResolveShareClockInTx` | [`share_container`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows.rs) committing through [`persist_acknowledged_container_mutations_atomically`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ack_persist.rs) inside one `run_in_savepoint` transaction |
| `CommitCreate` / `SettleCreateBeforeClockCheck` | [`settle_created_container`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) settling via [`settle_container_create_intent_cas`](../../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs) alongside [`persist_acknowledged_container_create_atomically`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ack_persist.rs) |
| `CommitMove` | [`settle_move_outcome`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs) and `persist_acknowledged_container_mutations_atomically` settling the move intent via [`delete_local_intent_cas`](../../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs) |
| `BeginHydrate` / `CommitHydrate` / `ClampStalePreScanInTx` / `ProtectNewEditFromPreScanInTx` | [`apply_parent_lane_items_in_tx`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) checking `has_unsynced_container_structural_intent` atomically inside the savepoint before preserving optimistic placement and clocks on `build_hydrated_container_record` |
| `CommitMetadataSync` | [`settle_push_http_response`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_push.rs) settling outgoing container metadata updates without inventing a server container timestamp |
| `SettleMetadataOnConflict` / `ClampOnConflictSettlement` | [`DocumentSyncStepMachine.enter_push_or_pull_pass`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs) and `settle_push_http_response` settling queued metadata updates after conflict recovery |
| `AdoptListedCreate` | [`try_adopt_existing_container_create`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) settling via `settle_container_create_intent_cas` after adopting a pending create |
| `AbandonMove` | [`revert_structural_move_refusal`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs) calling [`abandon_container_move_intent_cas`](../../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs) after dropping a structurally refused move |
| `NoPhantomPendingWrite` | [`list_pending_writes_core`](../../../../packages/core/crates/tearleads-runtime/src/queries/commands_pending_writes.rs) deriving pending local writes directly from durable `document_history_updates`, `document_pending_attachments`, and `local_intents` rows without false clock-drift entries |

Five registered negative controls each disable one guard:

- `ResolveShareClockInTx = FALSE` stamps the post-response client wall clock on
  a share acknowledgement, violating `NoPhantomPendingWrite`.
- `SettleCreateBeforeClockCheck = FALSE` checks pending structural intents
  before settling the create intent, keeping a faster client clock after a
  clean seeded create and violating `NoPhantomPendingWrite`.
- `ClampStalePreScanInTx = FALSE` trusts a pre-transaction hydration scan after
  pending local work already settled, violating `NoPhantomPendingWrite`.
- `ProtectNewEditFromPreScanInTx = FALSE` trusts a clean pre-transaction
  hydration scan after a concurrent local edit landed, violating
  `PendingWorkPreservesClock`.
- `ClampOnConflictSettlement = FALSE` settles the last pending update, adopted
  create, or abandoned move without clamping `local_updated_at`, violating
  `NoPhantomPendingWrite`.

The bounded configuration (`MaxClock = 3`, `MaxPendingMeta = 2`, `MaxOps = 3`)
explores 10,389 generated states (1,122 distinct states, depth 7). The model
abstracts wall-clock and server timestamps as bounded naturals (`1..MaxClock`)
with unconstrained skew between client and server clocks, assumes local edits
(`LocalRename` and `LocalMove`) observe a monotonic client wall clock
(`w >= localClock`), and omits verified backwards-clock placement overrides
(which replace both clocks together after checking the signed checkpoint) and
multi-container interactions.
