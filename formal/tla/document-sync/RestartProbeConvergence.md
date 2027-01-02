# Restart Probe Convergence Mapping

[`RestartProbeConvergence.tla`](./RestartProbeConvergence.tla) models catch-up
for an opened, persisted remote document across process restart and an iOS
server-events disconnect. Remote and local body versions and attachment-slot
metadata versions represent encrypted Loro state. Attachment bindings, blob
bytes, and hydration are outside this model.

The document here is one no container listing covers: its scope installs no
listing authority, its lane was not listed, or its record has not completed a
pull. A covered document arms neither probe; the listing that follows each
acknowledgement owes it a read if it moved, as
[DocumentListingConvergence](./listing/DocumentListingConvergence.md) models.

Restart destroys queued and in-flight process-local work; reopening the row arms
a startup HTTP probe. A retained disconnect preserves work already accepted by
the document store, while peer hints emitted during the disconnected interval
may be missed.

A socket opens with no server-side container interest, so raw socket open does
not establish readiness. The model waits for a ready container tree, sends an
authoritative `known_containers` declaration covering the document, and accepts
only its matching acknowledgement. That acknowledgement proves the server
installed the interest before the SDK increments its connection generation and
queues a reconnect probe. Peer writes may occur while stopped, before the tree
or acknowledgement, or while a probe is in flight. The acknowledgement captures
the body and slot targets that gap recovery must cover.

A probe has separate begin and finish actions. Begin consumes the coalesced
queued bit and captures one server snapshot. A delivered peer hint or matching
acknowledgement arriving in flight queues newer work. Finish applies only the
captured versions and cannot clear that newer request; a fair follow-up probe
must cover its target. This abstracts the runtime remote-update signal sequence.

| Model action | Production seam |
| --- | --- |
| `RemoteBodyAdvance` | peer `document_update_created` commit, whether or not its websocket hint arrives |
| `RemoteSlotAdvance` | peer Loro update changing attachment-slot metadata and emitting the ordinary lossy invalidation (`document_update_created`) |
| `Restart` | in-memory session and sync-runtime teardown across process restart ([`WasmSyncRuntime.logout_with_options`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs)), re-entered through [`WasmSyncRuntime.enqueue_durable_discovery_syncs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) and [`DocumentSessionManager.open_session`](../../../packages/core/crates/tearleads-engine/src/editing/session_manager.rs) on the next load |
| `InitializeOpenedPersistedDocument` | [`WasmSyncRuntime.request_document_sync_if_needed`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_durable_recovery.rs) arming [`SyncEngine.request_document_sync`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs) for an uncovered persisted remote document, or deferring discovery behind an in-flight connect attempt ([`RealtimeController.pending_connect_attempt`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) and [`WasmSyncRuntime.pending_ack_discovery_recovery`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs)) |
| `DisconnectEvents` | server-events disconnect ([`RealtimeController.on_socket_close`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) / [`WasmSyncRuntime.on_ws_close`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs)) dropping the acknowledged state while retaining accepted document work |
| `OpenEventsSocket` | the socket `open` event entering [`RealtimeController.on_socket_open`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) without marking realtime acknowledged; the server installs no interest for it |
| `MarkContainerTreeReady` | [`SyncEngine.on_local_tree_hydrated`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs) marking the SQLite container tree ready for interest declarations via [`RealtimeController.sync_interest`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) |
| `DeclareKnownContainers` | authoritative current set sent by [`RealtimeController.send_container_decl`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) with a fresh declaration id |
| `AcknowledgeKnownContainers` | matching `known_containers_ack` accepted by [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs), proving coverage and queueing reconnect catch-up |
| `AbandonEventsConnect` | a connect attempt ending without an acknowledgement (`RealtimeController.on_socket_close` or `WasmSyncRuntime.on_ws_close`), after which [`WasmSyncRuntime.on_realtime_connect_attempt_failed`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_unacknowledged_catch_up.rs) releases deferred startup recovery through `WasmSyncRuntime.enqueue_durable_discovery_syncs` |
| `ResumeEventsConnect` | [`RealtimeController.connect_if_due`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs) starting a later attempt; nothing obliges it to |
| `BeginProbe` | [`WasmSyncRuntime.start_live_document_sync`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_lanes.rs) admitting [`DocumentSyncStepMachine`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) and [`DrainPullPagesStep`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull.rs) for the document lane |
| `FinishProbe` | captured updates applied and persisted by [`commit_pulled_page_to_storage`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs); [`SyncLaneScheduler.settle_success`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs) and [`transition_sync_lane_request`](../../../packages/core/crates/tearleads-client/src/sync/lane.rs) preserve a newer queued request |

Weak fairness requires initialization, tree readiness, socket open,
declaration, acknowledgement, and continuously enabled probe actions to run.
TLC checks that socket open cannot arm reconnect, declaration requires a ready
tree, ack proves coverage before the reconnect request, begin captures one
body-plus-slot snapshot, and finish preserves newer work. Every accepted
request eventually covers its recorded target, and restart/reconnect recovery
covers the versions observed at its acknowledgement barrier.

A document that loads while a connect attempt is in flight defers its startup
probe to that attempt: the acknowledgement hands it to the reconnect probe it
arms, which covers strictly more, and an attempt that ends without one releases
it at once. `DeferredStartupProbeAwaitsAttempt` keeps a deferral tied to an
attempt in flight, and gap recovery may stay open only while interest is
unavailable, where the startup probe alone covers the restart.

Four guards are parameters with registered negative controls, so each
carries a property rather than holding by construction:

- `KeepQueuedRequestAcrossFlight = FALSE` lets a finishing probe clear a
  request queued while it was in flight, violating `RequestEventuallyApplied`.
- `DeclareFromReadyTree = FALSE` sends a declaration before the container tree
  holds the document, violating `OutstandingDeclarationCoversDocument`.
- `ArmProbeOnAck = FALSE` lets the acknowledgement record a recovery target
  without queuing a probe, violating `InterestRecoveryEventuallyCoversBaseline`.
- `ReleaseDeferredProbeOnAbandon = FALSE` leaves a deferred startup probe
  waiting after its attempt ends without an acknowledgement, violating
  `RequestEventuallyApplied`.

The bounded configuration uses versions zero and one, at most one restart, and
at most one retained-process disconnect and one abandoned connect attempt. TLC
explores 19,065 generated states, 4,955 distinct states, and depth 17. The
document is assumed to remain opened, persisted, authorized, and present in the
authoritative tree; a matching ack and an armed probe eventually succeed. A
dropped hint after acknowledged readiness may remain stale until a later
recovery trigger. Unopened-document policy,
HTTP failure/backoff, encrypted payload integrity, attachment binding/blob
hydration, SQLite transactionality, and Loro merge correctness are out of scope.

## Implementation trace projection

`bun run check:protocol-projection` (part of `check:fast`) replays recorded
implementation runs through this model. The scenario test drives the real Rust
`tearleads-engine` / `tearleads-engine-wasm` seams with fault injection and
records the run as a sequence of the model's actions:

- [`packages/app/src/providers/engine/restartProbeProjection.test.ts`](../../../packages/app/src/providers/engine/restartProbeProjection.test.ts)
  drives the Rust `tearleads-engine` interest-barrier and hint-routing seams
  ([`RealtimeController.on_socket_open`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs),
  [`RealtimeController.send_container_decl`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs),
  [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs),
  [`RealtimeController.on_socket_close`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs),
  and [`apply_server_hint_message`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs)
  hosted via [`WasmSyncRuntime`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs))
  through a disconnect, reconnect socket open, authoritative declaration, a
  stale-acknowledgement refusal, the matching acknowledgement, and a delivered
  `document_update_created` hint, recording the observed frame ordering.
- [`packages/app/src/providers/engine/restartProbeKernelsProjection.test.ts`](../../../packages/app/src/providers/engine/restartProbeKernelsProjection.test.ts)
  drives the Rust `tearleads-client` lane kernels (`transition_sync_lane_run`
  and `transition_sync_lane_request`) alongside live `WasmSyncRuntime`
  durable-discovery deferral and uncovered-document open joins across
  `probe-signal-kernels`, `startup-probe-deferral`, and `startup-probe-join`.

The check generates a TLC module per trace whose next-state relation conjoins
the model's own action (and any recorded observation bits) for each step; a
sequence or projected bit the model rejects deadlocks TLC and fails the check.
Negative controls run every time — including a dropped declaration — so the
oracle cannot silently go vacuous. Boundaries: each trace validates one
recorded interleaving against the `tearleads-engine` seams, not the full state
space — the registered bounded model run remains the exhaustive exploration.
