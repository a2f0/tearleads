# HTTP slots for background and foreground work

[`SyncHttpSlotConcurrency.tla`](./SyncHttpSlotConcurrency.tla) models which sync
HTTP operations may be in flight together, so that a user's read does not wait
for background sync to finish and a user's change is not starved by it. It sits
below the [lane scheduler](./SyncLaneConcurrency.md): the scheduler picks the
next background pass, and the slot rules decide whether any operation, background
or foreground, may start now.

The rules live in
[`http_slots.rs`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs).
[`WasmSyncDriverState`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_state.rs)
holds the operations in flight and asks the rules before each start, and
[`remote_operations.rs`](../../../packages/core/crates/tearleads-runtime/src/remote/remote_operations.rs)
declares how each remote operation may run.

| Model action or predicate | Production seam |
| --- | --- |
| `StartBackground` / `BoundedHttpSlots` | [`admit_http_slot`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) admits [`HttpSlotClass.Background`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) work one pass at a time, or one [`BackgroundPass.Discovery`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) crawl beside one [`BackgroundPass.IntentReplay`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |
| `StartBackground` demand | [`WasmSyncRuntime.pump_effects`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_background.rs) starts the next background pass whenever one is admitted |
| `StartReader` / `MaxForeground` | `admit_http_slot` admits [`HttpSlotClass.ForegroundConcurrent`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) reads beside background work, up to [`MAX_FOREGROUND_CONCURRENT_HTTP`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |
| `RunLocal` / `LocalWorkNeverWaits` | [`admit_workflow`](../../../packages/core/crates/tearleads-client/src/sync/workflow_policy.rs) lets a [`WorkflowExecutionPolicy.LocalOnly`](../../../packages/core/crates/tearleads-client/src/sync/workflow_policy.rs) workflow go on at once, and a read that has no request; [`WasmSyncRuntime.start_foreground_http`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_http_slots.rs) takes a read's slot only together with its first request |
| `AttemptExclusive` / `ExclusiveMutualExclusion` / `NoTapeOverlapWithBackground` | `admit_http_slot` admits [`HttpSlotClass.ForegroundExclusive`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) (a workflow that replays its requests, whose [`TapeSlot`](../../../packages/core/crates/tearleads-runtime/src/remote/remote_tape.rs) cannot be a read's) only when [`HttpSlotOccupancy.is_idle`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs), and nothing beside it |
| `draining` | [`WasmSyncDriverState.request_workflow`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_state.rs) applies [`drain_after_request`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs), which takes [`ExclusiveDrainState.Draining`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) when work in flight refuses an exclusive attempt and ends it when the attempt succeeds |
| `LeaseExpires` / `RetryRenewsLease` | [`ExclusiveDrainState.holds`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) stops [`EXCLUSIVE_DRAIN_LEASE_MS`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) after the last refusal, and [`WasmSyncRuntime.reconcile_wakeup_timer`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_realtime.rs) wakes the runtime then |
| `PerOrgReadModelExclusivity` | [`HttpSlotOccupancy.count`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) reports a candidate's organization as busy while another pass reconciles its read model, and [`WasmSyncRuntime.start_org_read_model_sync`](../../../packages/core/crates/tearleads-runtime/src/org/commands_remote_org.rs) asks for a slot by that organization |
| `Refused` / `StartRenewal` / `NoNewAuthenticatedWorkWhileRenewing` | `admit_http_slot` refuses authenticated work under [`SessionGate.RenewalPending`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) and starts [`HttpSlotClass.SessionRenewal`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) once nothing is in flight; [`WasmSyncRuntime.note_session_refusal`](../../../packages/core/crates/tearleads-runtime/src/auth/session_renewal.rs) records the first refusal of a session and ignores the rest |
| `Logout` / `GoOffline` / `LogoutCancelsAllWaiters` / `SignOutNeverStalls` | [`WasmSyncRuntime.set_online`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs) and [`WasmSyncRuntime.logout_with_options`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs) drop every operation and report a result for each foreground one; `admit_http_slot` always admits [`HttpSlotClass.Logout`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |

The configuration has two foreground slots, three reads (one of which
reconciles the organization a background pass also reconciles), one exclusive
workflow whose caller may give up, one piece of local work, two refused
responses, one offline period, and one sign-out. Background demand never ends:
every pass but the read-model one may start again as soon as it settles, which
is what starved foreground work when all operations shared one slot. The
read-model pass runs once per hint, so the model does not cover hints that never
stop arriving for one organization.

Liveness assumes weak fairness of starting and settling work, of a waiting
caller's next attempt, and of a lease running out. It checks that every waiting
read and exclusive workflow gets its turn, that background sync resumes after an
exclusive caller gives up, that a refused session is renewed, and that a sign-out
happens once asked for. Local work is stronger than live: it can go on in every
state.

A lease is renewed by each refusal, so it outlasts a pass that runs longer than
one lease but ends within one lease of the caller's last attempt. This assumes
that callers try again more often than once per lease; they retry about every
25 ms against a lease of 2 s. A lease with a fixed end does not give the same
guarantee. It can run out while its caller still waits, and a new background
pass then takes the slot again, which
`http-slot-retry-does-not-renew-lease` demonstrates.

Eleven negative controls each remove one rule: the separate foreground slots, the
drain, the renewal of a lease by a retry, the end of a lease, one read-model pass
per organization, exclusion of background work and of foreground reads from an
exclusive workflow, the hold on new work while a session waits for its renewal,
an answer for every caller whose request was dropped, local work that needs no
slot, and a sign-out that cancels instead of waiting.

The same rules are proved for any pool size, lease, and set of operations in
[`HttpSlotAdmission.lean`](../../lean/Tearleads/Sync/HttpSlotAdmission.lean) and
[`WorkflowPolicy.lean`](../../lean/Tearleads/Sync/WorkflowPolicy.lean), whose
vectors replay against `admit_http_slot`, `drain_after_request`, and
`admit_workflow`.

The model abstracts request contents, clock readings, multi-step workflows
(which keep their slot between steps), failed renewals and their backoff, and a
session that needs the user to sign in.

A read may take several requests. It does not replay them by position: the
[answered-workflow runner](../../../packages/core/crates/tearleads-runtime/src/remote/commands_answered_workflow.rs)
finds each answer by the request it belongs to, so a local change in between
leads to another request instead of a divergence.

Two consequences of overlap are outside the model and covered by runtime tests:

- A local-intent replay repeats its steps against live SQLite, so
  [`WasmSyncDriverState.hold_response`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_state.rs)
  keeps the answer of a read that commits rows until the replay ends. The wait
  lasts at most the replay in flight.
- An answer can be older than a checkpoint that another operation moved after the
  request went out, which would look like a rollback. Such a read starts over,
  and only an answer asked for under the current checkpoint is refused as one
  ([`FetchVerifiedProjectionStep`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection.rs),
  [`verified_read.rs`](../../../packages/core/crates/tearleads-engine/src/sync/transport/verified_read.rs)).
