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
[DocumentListingConvergence](./DocumentListingConvergence.md) models.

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
| `Restart` | document-store and in-memory event teardown across process restart, re-entered through [`initializeDocumentStore`](../../../packages/client-sdk/src/stores/documents/documentStore/initialization/index.ts) on the next load |
| `InitializeOpenedPersistedDocument` | `initializeDocumentStore` arming `remoteUpdatePending` for a loaded remote record, or, with its `defer` parameter, [`loadDocumentStoreStartupProbe`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/startupProbeDeferral.ts) recording the connect attempt in flight (`serverEventsPendingConnectAttempt`) instead, as the `deferred` state of [`transitionStartupProbe`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/startupProbeMachine.ts). A store first opened on demand reaches this action when a later default-mode open joins it ([`joinDocumentStoreStartupProbe`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/startupProbeDeferral.ts)), at its initialization or at once if it already loaded |
| `DisconnectEvents` | server-events disconnect (`setConnected` drops the connected flag) while retaining accepted document work |
| `OpenEventsSocket` | the socket `open` event entering [`RealtimeController.on_socket_open`](../../../packages/core/crates/tearleads-engine/src/sync/realtime.rs) without marking realtime acknowledged; the server installs no interest for it |
| `MarkContainerTreeReady` | the `containerStore` / SQLite container tree becoming ready for interest declarations |
| `DeclareKnownContainers` | authoritative current set sent by [`RealtimeController.send_container_decl`](../../../packages/core/crates/tearleads-engine/src/sync/realtime_hints.rs) with a fresh declaration id |
| `AcknowledgeKnownContainers` | matching `known_containers_ack` accepted by [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/realtime_hints.rs), proving coverage and queueing reconnect catch-up |
| `AbandonEventsConnect` | a connect attempt ending without an acknowledgement ([`RealtimeController.on_socket_close`](../../../packages/core/crates/tearleads-engine/src/sync/realtime.rs) or [`WasmSyncRuntime.on_ws_close`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_runtime_events.rs)), after which [`settleDeferredStartupProbe`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/startupProbeDeferral.ts) arms the deferred startup probe |
| `ResumeEventsConnect` | [`RealtimeController.connect_if_due`](../../../packages/core/crates/tearleads-engine/src/sync/realtime.rs) starting a later attempt; nothing obliges it to |
| `BeginProbe` | document lane captures `remoteUpdateSignalSeq` and starts [`requestRemoteDocumentSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncRequest.ts) |
| `FinishProbe` | captured updates are applied and persisted; [`canClearRemoteUpdateSignalAfterSync`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncRemoteSignals.ts) preserves a newer sequence |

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
implementation runs through this model. Two scenario tests drive the real
seams with fault injection and record each run as a sequence of the model's
actions:

- [`packages/client-sdk/src/stores/documents/documentStore/sync/restartProbeProjection.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/restartProbeProjection.test.ts)
  drives the probe-signal kernels
  ([`handleDocumentRemoteEvents`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncRemoteSignals.ts),
  [`clearConsumedRemoteUpdateSignal`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncRemoteSignals.ts),
  the arming helpers) through delivered and echoed hints, a mid-flight hint, a
  restart, and the post-ack revalidation, recording the implementation-projected
  `probeRequested` bit after each step. A second scenario drives the deferral
  kernels (`loadDocumentStoreStartupProbe`, `settleDeferredStartupProbe`)
  through a restart during a connect attempt that ends without an
  acknowledgement. A third drives the join (`joinDocumentStoreStartupProbe`): a
  startup open that joins a store a listing opened on demand arms the probe the
  listing skipped.
- [`packages/app/src/providers/engine/restartProbeProjection.test.ts`](../../../packages/app/src/providers/engine/restartProbeProjection.test.ts)
  drives the Rust engine interest-barrier seams
  ([`RealtimeController.on_socket_open`](../../../packages/core/crates/tearleads-engine/src/sync/realtime.rs),
  [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/realtime_hints.rs))
  through a disconnect, reconnect socket open, authoritative declaration, a
  stale-acknowledgement refusal, and the matching acknowledgement, recording
  the observed frame ordering.

The check generates a TLC module per trace whose next-state relation conjoins
the model's own action (and the recorded observation bits) for each step; a
sequence or projected bit the model rejects deadlocks TLC and fails the check.
Two negative controls run every time — a dropped declaration and a flipped
settled-probe observation — so the oracle cannot silently go vacuous.
Boundaries: the probe scenario scripts the interest-side transitions (the app
scenario records them from its own seams), the restart re-initialization and
post-acknowledgement revalidation arming calls are scripted to mirror
`initializeDocumentStore` and the reconnect wiring (the kernels then own the
armed signal), and each trace validates one recorded interleaving, not the
full state space — the registered bounded model run remains the exploration.
