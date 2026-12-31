# System slot fold after a root fold

[`SystemSlotFold.tla`](./SystemSlotFold.tla) models a device-first system
container, such as Contacts, made under a pre-auth root with its create
queued. Sign-in or a recovery-key restore either folds that root into the
account root (`RootFold`), or keeps the root in place as the account root so
the pre-auth copy already sits directly under the account root
(`startedUnderAccountRoot = TRUE`, #3954). In either case the account root may
already hold the same slot (#3290). The create must not reach the server while
a listing of the account root could still fold the local copy, a listed twin
must fold any matching local copy (including one directly under a kept account
root), a create the server refuses for a taken slot must not be retried, and
the create must not wait forever when listings never complete.

| Model action or predicate | Production seam |
| --- | --- |
| `startedUnderAccountRoot` / `RootFold` / `HoldOnFold` / `held` | [`build_create_intent`](../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) and [`ensure_system_container`](../../../packages/core/crates/tearleads-engine/src/editing/container_mutations.rs) support a typed `awaiting_parent_listing` hold (`LocalIntentHold.Held`) on queued system-slot create intents, while [`rehome_local_container_intents`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) re-homes local intents onto the verified server root during root fold; for a kept account root, [`promoteLocalSystemContainer`](../../../packages/app/src/providers/system-bootstrap/promoteLocalSystemContainers.ts) holds promotion by draining the account root listing via [`resolveAccountSystemContainer`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.ts) before calling `ensureSystemContainer` |
| `ListParent` / `listedAfterHold` / `FoldUnderAccountRoot` | [`select_create_intent`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) defers an `awaiting_parent_listing` create into `SelectedIntent.WaitParentListing` so [`WasmSyncRuntime.start_local_intents_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) requests its parent listing (`request_container_crawl`); once the parent lane drains, [`touch_container_sync_watermark_checked_at`](../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs) records `checked_at`, [`WasmSyncRuntime.on_parent_lane_completed`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) wakes intent replay, [`select_root_work`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_roots.rs) matches local copies with empty organization id or under the verified account root (including a pre-auth copy directly under a kept root sharing the session root id), and [`reconcile_local_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) (`LocalReconcileTarget.System`) folds the local copy once the remote twin passes [`verify_system_reconciliation_target`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) (deleting its intent; a foreign twin is refused) |
| `Expire` / `HoldBound` / `expired` | `select_create_intent` compares the parent lane's `checked_at` against the hold timestamp (`parse_iso_timestamp_ms`), and [`reconcile_slot_taken_intents_for_parent`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_reconcile.rs) releases transient holds once parent listing completes without a synced twin |
| `MayPost` | `select_create_intent` releases an `awaiting_parent_listing` create intent only when the parent lane's `checked_at` is at or after the hold timestamp |
| `StartPass` / `EndPass` / `seenTaken` | [`select_next_eligible_intent`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_eligible.rs) and [`WasmSyncRuntime.apply_intent_replay_success`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_lanes.rs) advance through eligible local intents one replay at a time and re-enqueue replay while further intents remain eligible |
| `PassMayPost` / `ParkRefused` / `parked` | a final refusal returns `ContainerCreateReplayOutcome.Parked` or `ContainerCreateReplayOutcome.SlotTaken` from [`replay_container_create_intent`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs), and `select_create_intent` skips intents held with `slot_taken` or `path_too_deep` so a later round does not repost them |
| `Post` / `TypedSlotConflict` / `taken` | the API maps `containers_org_system_slot_idx` to [`containerSystemSlotTaken`](../../../packages/api/src/workflows/containers/mutations/errors.ts), a 409 with `systemSlotTaken`; [`handle_create_replay_error`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs) detects `systemSlotTaken`, `CODE_SYSTEM_SLOT_EXISTS`, or `CODE_SYSTEM_SLOT_TAKEN` and records a `slot_taken` hold via [`record_local_intent_hold_cas`](../../../packages/core/crates/tearleads-client/src/repos/intents/intent_ops.rs), after which `select_create_intent` skips it while held and `reconcile_slot_taken_intents_for_parent` parks duplicates as `system_slot_taken` once a synced twin is listed (releasing the hold to replay only if the completed listing shows no synced twin) |

The fold takes a local copy on the account container's slot wherever it
sits: under a pre-auth root that a root fold has yet to re-home, under a root
that no longer exists, or directly under the account's root. The last is a
first launch that registered: its root became the account's in place, so the
copy it made before sign-in has no organization yet although it already sits
beside the account's container (`startedUnderAccountRoot = TRUE`). Leaving that
copy out (`FoldUnderAccountRoot = FALSE`) left a refused create with nothing to
fold it, and both containers in the tree for good.

In the model, listings get no fairness, so `CreateSettles` holds only through
the `Expire` step and its hold bound: in that specification, a device whose
listings never complete still posts once, and then either commits the slot or
learns it is taken. A taken slot settles when a later listing folds the copy,
which the model leaves to `ListParent`.

The model covers the queued pass, not a system container made while signed
in. That create is posted at once; if the slot is taken, the queued pass
posts it once more before it records the refusal, so that rare race posts
twice. Production also differs from the model's `Expire` step in two ways: (1)
`select_create_intent` lacks a wall-clock timeout fallback and waits until the
parent lane's `checked_at` reaches the hold timestamp (never posting if
listings never complete), while `rehome_local_container_intents` clears
transient holds when re-homing onto a folded server root; and (2) for a
pre-auth copy sitting directly under a kept account root,
`promoteLocalSystemContainer` waits on `resolveAccountSystemContainer`
(retrying failed listings with bounded backoff and no fixed timeout fallback).

The configuration explores an account with and without the slot, and a local
copy that arrives through `RootFold` as well as one that starts directly under
a kept account root. Negative controls drop the hold
(`NoPostBeforeFoldingListing`), skip folding a copy that started under the
account root (`AccountTwinFoldsOnListing`), treat the refusal as stale or keep
a refused create in its pass (`AtMostOnePost`), and remove the bound
(`CreateSettles`). `EndPass` waits until the pass has nothing left to try,
which stands in for a sibling settling and rerunning the rest.
