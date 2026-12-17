# HTTP slots for background and foreground work

[`SyncHttpSlotConcurrency.tla`](./SyncHttpSlotConcurrency.tla) models which sync
HTTP operations may be in flight together, so that a user's read does not wait
for background sync to finish and a user's change is not starved by it. It sits
below the [lane scheduler](./SyncLaneConcurrency.md): the scheduler picks the
next background pass, and the slot rules decide whether any operation, background
or foreground, may start now.

| Model action or predicate | Production seam |
| --- | --- |
| `StartBackground` / `BoundedHttpSlots` | [`admit_http_slot`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) admits [`HttpSlotClass.Background`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) work one pass at a time, or one [`BackgroundPass.Discovery`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) crawl beside one [`BackgroundPass.IntentReplay`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |
| `StartReader` / `MaxForeground` | `admit_http_slot` admits [`HttpSlotClass.ForegroundConcurrent`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) reads beside background work, up to [`MAX_FOREGROUND_CONCURRENT_HTTP`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |
| `AttemptExclusive` / `ExclusiveMutualExclusion` / `NoTapeOverlapWithBackground` | `admit_http_slot` admits [`HttpSlotClass.ForegroundExclusive`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) only when [`HttpSlotOccupancy.is_idle`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs), and nothing beside it |
| `draining` | [`drain_after_request`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) takes [`ExclusiveDrainState.Draining`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) when work in flight refuses an exclusive attempt, and ends it when the attempt succeeds |
| `LeaseExpires` / `RetryRenewsLease` | [`ExclusiveDrainState.holds`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) stops [`EXCLUSIVE_DRAIN_LEASE_MS`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) after the last refusal |
| `PerOrgReadModelExclusivity` | [`HttpSlotOccupancy.count`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) reports a candidate's organization as busy while another pass reconciles its read model |
| `Refused` / `StartRenewal` / `NoNewAuthenticatedWorkWhileRenewing` | `admit_http_slot` refuses authenticated work under [`SessionGate.RenewalPending`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) and starts [`HttpSlotClass.SessionRenewal`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) once nothing is in flight |
| `Logout` | `admit_http_slot` always admits [`HttpSlotClass.Logout`](../../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |

The configuration has two foreground slots, three reads (one of which
reconciles the organization a background pass also reconciles), one exclusive
workflow whose caller may give up, two refused responses, one offline period,
and one sign-out. Background demand never ends: every pass but the read-model
one may start again as soon as it settles, which is what starved foreground work
when all operations shared one slot. The read-model pass runs once per hint, so
the model does not cover hints that never stop arriving for one organization.

Liveness assumes weak fairness of starting and settling work, of a waiting
caller's next attempt, and of a lease running out. It checks that every waiting
read and exclusive workflow gets its turn, that background sync resumes after an
exclusive caller gives up, and that a refused session is renewed.

A lease is renewed by each refusal, so it outlasts a pass that runs longer than
one lease but ends within one lease of the caller's last attempt. This assumes
that callers try again more often than once per lease; they retry about every
25 ms against a lease of 2 s. A lease with a fixed end does not give the same
guarantee. It can run out while its caller still waits, and a new background
pass then takes the slot again, which
`http-slot-retry-does-not-renew-lease` demonstrates.

Nine negative controls each remove one rule: the separate foreground slots, the
drain, the renewal of a lease by a retry, the end of a lease, one read-model pass
per organization, exclusion of background work and of foreground reads from an
exclusive workflow, the hold on new work while a session waits for its renewal,
and an answer for every caller whose request was dropped.

The same rules are proved for any pool size, lease, and set of operations in
[`HttpSlotAdmission.lean`](../../lean/Tearleads/Sync/HttpSlotAdmission.lean),
whose vectors replay against `admit_http_slot` and `drain_after_request`.

The model abstracts request contents, clock readings, multi-step workflows
(which keep their slot between steps), failed renewals and their backoff, and a
session that needs the user to sign in. `LogoutCancelsAllWaiters` states what the
runtime owes its callers when it drops their requests; the slot rules do not
deliver those answers.
