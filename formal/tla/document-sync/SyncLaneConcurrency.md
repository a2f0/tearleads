# Bounded document scheduling

[`SyncLaneConcurrency.tla`](./SyncLaneConcurrency.tla) models the sync
coordinator's scheduler with three document lanes, one structural lane, and two
workers.
The production pool has four workers; two exposes both overlap and saturation
with a smaller state space. Each lane can receive one additional request,
including during an active or watchdog-abandoned callback. One document
or the structural lane can fail and rearm once. Each callback can time out once
without releasing its token.

| Model action or predicate | Production seam |
| --- | --- |
| `Start` / `BoundedWorkers` | [`select_coordinator_lane`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) and [`SyncLaneScheduler.admit_next`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) admit up to [`DOCUMENT_LANE_CONCURRENCY`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) document callbacks |
| `StructuralBarrier` | `select_coordinator_lane` drains running documents before [`SyncLanePhase.Structural`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) work and blocks new [`SyncLanePhase.Document`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) lanes behind a structural request that may start now |
| `ExclusiveLane` / `Watchdog` | [`transition_sync_lane_run`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) keeps the run's token in [`SyncLaneRun.Abandoned`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) on [`SyncLaneRunEvent.TimeOut`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) ([`owns_live_run`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs)); only [`SyncLaneRunEvent.Settle`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) with the matching token frees the lane |
| `RequestOnce` / `TrailingRequestSurvives` | [`SyncLaneScheduler.request_immediate`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) and [`transition_sync_lane_request`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) coalesce a trailing request without completion clearing it |
| `Fail` / `BackoffIsLocal` | [`SyncLaneScheduler.settle_failure`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) backs a failed lane off with [`DEFAULT_LANE_BACKOFF_MS`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) (`SyncLaneRun.BackingOff`) while `select_coordinator_lane` admits healthy peers, also documents behind a structural lane that failed |
| `BackoffExpires` | [`SyncLaneScheduler.expire_timers`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) at the deadline, or sooner through [`SyncLaneScheduler.retry_failed_lanes_first`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) on reconnect: the model lets a backoff expire at any time, so clearing it early adds no behavior |
| `Finish` / `AllLanesProgress` | [`SyncLaneScheduler.settle_success`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) and [`SyncLaneScheduler.expire_timers`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) release workers and wake due lanes; late callbacks retain exclusive ownership until settlement |

Safety checks cover capacity, the phase barrier at admission, lane exclusivity,
and preservation of a trailing request. Backoff locality is an eligibility
property, so it cannot pass just because a model assumes all timers finish.
Eventual quiescence also requires every trailing or retried request to settle.
Liveness assumes weak fairness of starting eligible work, callback settlement,
and backoff expiry, with the bounded requests/failure above. Watchdog tails may
overlap later phases; the barrier deliberately excludes abandoned callbacks,
matching the watchdog exception in
[client sync ordering](../../../docs/sync/client-sync-ordering.md).
Byte transfers separately enforce download idle and upload size-based deadlines;
aborted results are discarded. Runtime regressions cover the permit lifecycle
outside this model.

Seven negative controls disable the worker cap, phase barrier, exclusive token,
trailing request retention, backoff isolation, timer expiry, or the release of
the barrier during a structural backoff, and require the corresponding property
to fail. Runtime regressions in the coordinator
concurrency and watchdog tests exercise those production seams.

This model covers the scheduler's choice among lanes. Which HTTP operations may
be in flight together, including foreground ones that no lane drives, is
[`SyncHttpSlotConcurrency.tla`](./SyncHttpSlotConcurrency.md).

The model abstracts timestamps, dynamic lane registration, disposal, priority
ranking, byte transfers, and document/SQL/cryptographic behavior. It does not
model pump teardown, wake-up delivery, or the
[`SyncLaneScheduler.has_runnable_work`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs)
restart check; runtime regressions cover those mechanisms. Negative controls
mutate model guards, so they establish property sensitivity within this
abstraction, not automatic detection of arbitrary implementation faults. It is
not a throughput proof or a guarantee of progress through permanent network
failure. The single-document RestartProbeConvergence model and its
implementation trace projection retain their per-document exclusive-probe
contract; concurrent independent document lanes do not change that abstraction.
Attachment hydration continues to honor its intent and generation checks.
