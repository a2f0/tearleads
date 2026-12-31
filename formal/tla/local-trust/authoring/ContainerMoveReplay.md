# Container move replay

[`ContainerMoveReplay.tla`](./ContainerMoveReplay.tla) models one folder's
queued move whose accepted result is lost. The server can accept a move while
the device loses the result, so the intent stays queued and a purge of its
subtree waits on it; a replay that ignored the server's
[head](../../../../docs/glossary/sync.md#head) would sign a second rotation to the
same parent. The model checks that a replay settles a move the server already
holds without posting, that settling needs evidence from the server, and that a
lost
result schedules its own replay, kept going through a failed replay, instead of
waiting for a reload.

| Model action or predicate | Production seam |
| --- | --- |
| `LocalMove` | [`move_container`](../../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) queues a move intent (a new revision) and schedules the local-intents lane |
| `RemoteMove` | another writer's signed move, seen only through [`fetch_and_verify_container_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_trust.rs) |
| `UnrelatedPass` | any other lane request, such as a local write, a server event, or [`enqueue_durable_pending_syncs`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) after a reload |
| `Replay`, `AdoptAppliedMove` | [`replay_container_move_intent`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs) and [`move_container`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_move_recite.rs) verify both writer projections; [`build_container_move_plan`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_move_recite.rs) returns [`MovePlanOutcome.AlreadyApplied`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_move_recite.rs) when the verified source head's parent is the destination, and [`settle_move_outcome`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs) settles the intent with no request |
| `Replay` (post) | `move_container` signs the move and submits it through [`finish_rotation_workflow`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows.rs) |
| `Settle` | `settle_move_outcome` persists the head and settles the intent revision it read via [`delete_local_intent_cas`](../../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs) |
| `LoseResult`, `RearmLostResult`, `accepted` | [`advance_intent_replay`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) leaves an unpersisted or failed move intent queued in `local_intents` and schedules retry via [`fail_live_lane`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_lanes.rs) |
| `SettleOnLocalClaim` | a rejected design that settles on the local placement; `build_container_move_plan` instead compares the destination with the verified head |
| `NoRedundantRotation` | `build_container_move_plan` returns `AlreadyApplied` before signing when the verified head already sits under the destination |
| `SettleHasEvidence` | `settle_move_outcome` runs only on [`MovedContainerOutcome.Moved`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_move_recite.rs) or [`AppliedContainerMove`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_move_recite.rs) |
| `ReplayFails`, `ResumeAcceptedRetry` | a replay that fails before reaching the server leaves the intent queued or parked via [`park_or_propagate_move_error`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/move_intent_replay.rs), and [`start_local_intents_lane`](../../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) retries pending intents on backoff |
| `AcceptedMovesSettle` | `advance_intent_replay` re-arms pending move intents through `fail_live_lane` retry, so no other pass is assumed |

Bounds are three parents, two local moves, one remote move, and one failed
replay. The four negative controls remove adoption, re-arming, resuming after a
failed replay, and the evidence rule; each must violate its named property.
A move the server never accepted waits for another pass after a failed
replay, so the liveness property covers accepted moves only. Production re-arms
one intent at most three times (`createAcceptedMoveRetry`, after 1, 5, and 30
seconds); the model's replay settles on the first re-armed pass unless the one
remote move intervenes, so the cap is not modelled. A failure that repeats past
the cap reports each time and then waits for an unrelated pass.

Cryptography is abstracted: a verified head is the server's placement, and the
SDK refuses a head that fails verification before either branch. A remote
move between acceptance and the result is allowed, so a settled intent can
briefly disagree with the server until hydration reconciles it, as production
does. The model does not cover a refusal for depth or a circle found on the
device (`revert_structural_move_refusal` and `revert_circular_move` in
[`reverted_moves.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/reverted_moves.rs)),
carried descendant rekeys, or recitation; adoption skips the recitation an
accepted move schedules, which is best-effort and carries no correctness
dependency.
