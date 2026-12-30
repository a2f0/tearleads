# Client Sync Ordering

This document describes the client-side ordering `@tearleads/client-sdk` uses
when a domain has several kinds of queued sync work. It complements the
[wire-protocol documents](../protocol-specification.md) and defines no new HTTP
routes or server transactions.

For one
[`DomainScope`](../../packages/client-sdk/src/data/shared/domainScope.ts), the
SDK uses one in-process sync coordinator.
[Sync lanes](../glossary/sync.md#sync-lane) drain through a phase barrier:

1. Structural lanes.
2. Up to four [document](../glossary/content.md#document) lanes concurrently.

The structural lane is `container-contents`; the document phase holds each
registered document store's `documents:${localId}` lane plus the shared
`reconciliation:documents` lane
([`reconciliation.rs`](../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs)).
Queued structural work drains before queued document work, and a structural
follow-up requested during a structural pass runs before any queued document
pass. Lane admission in
[`coordinator.rs`](../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs)
delegates to the Rust core's `select_coordinator_lane`
([`lane.rs`](../../packages/core/crates/tearleads-client/src/sync/lane.rs)).

![The container-contents lane runs reconcileRestoredAccess and replays creates, moves, metadata, and placements from local_intents; after the phase barrier, up to four document-phase lanes (documents:* and reconciliation:documents) run at once, selected via Rust select_coordinator_lane, and share one pool of four byte-transfer permits.](../diagrams/client-sync-phases.svg)

In `@tearleads/client-sdk`, diagnostics also expose `blob-upload:${blobId}` rows
with a `blob` phase. These are observational upload telemetry, not a third pump
phase: the owning document lane performs the work, and upload callbacks update
progress and terminal state. Manual Sync requests the structural and document
owners, never the observational rows themselves.

> **Rust `SyncEngine` contrast:** The newer pure-Rust sync engine in
> `tearleads-engine`
> ([`coordinator_lanes.rs`](../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs))
> promotes attachment transfers (`blob:{document_id}`) to a third pump-driven
> `Blob` phase (`Structural < Document < Blob`), schedules container document
> crawls (`struct:docs:{container_id}`) in `Structural`, and uses exponential
> lane backoff (`2,000 ms` to `60,000 ms`) instead of the TypeScript
> coordinator's fixed `1,000 ms` cooldown. See
> [Rust sync engine and simulator](rust-sync-engine-and-simulator.md).

The coordinator is non-preemptive. If a document pass has already started, a new
structural request waits for the running document passes to finish and blocks
additional document starts until structural work drains. The ordering guarantee
covers queued work on one client runtime and one domain scope; other devices and
domain scopes synchronize independently and are validated by the server
protocol.

**Watchdog exception.** A lane exceeding its watchdog is abandoned, not
cancelled, so the pump may advance while its tail remains in flight. Its run
token prevents same-lane overlap until that tail settles; later lanes may
overlap it, and the server validates any late writes like concurrent writes
from another device.

Document selection favors remote-revalidation and newly discovered content,
then rotates equally prioritized lanes by their last run, so registration order
does not strand new work behind self-rearming stores. Failed self-rearming
document lanes wait one second independently; healthy document lanes continue.
A structural lane that failed waits alone as well: document lanes run past it
until its next try is due, and then it goes first again.

**Notes that are being moved.** Until the server has a move, it still holds the
note in its old place, under keys that the members of that place have. While a
move of a note, or of a folder above it, is not settled, the note is read but
nothing written in it is sent
([`waiting_moves.rs`](../../packages/core/crates/tearleads-client/src/repos/waiting_moves.rs)).
Its edits and attachments go out once the move is settled or cancelled. A refused
move is not settled: the note is shown in its old folder again, but its edits wait
until the user cancels the move or moves the note elsewhere.

For the same reason nothing is put into a folder while a move of it, or of a
folder above it, is not settled: no note, no folder and no new folder. Each change
waits only for folders above its destination on this device, so waiting changes
cannot wait for each other in a circle, and they go out from the top down.

**Foreground workflows.** These phases order background passes only. A read that
a user waits for runs beside whichever pass is in flight, so opening a panel
does not wait for sync to finish, and the phases do not wait for the read. A change
that must run alone holds new passes back until the pass in flight has settled,
then runs, and the phases go on from where they were. See
[workflow policies](../developer/client-sdk/co-located-engine-worker.md#workflow-policies).

## Contents

- [Structural phase](./client-sync-ordering/structural-phase.md)
  - [Structural Phase](./client-sync-ordering/structural-phase.md#structural-phase)
  - [Discovery watermark order](./client-sync-ordering/structural-phase.md#discovery-watermark-order)
  - [Container metadata under lost hints](./client-sync-ordering/structural-phase.md#container-metadata-under-lost-hints)
  - [Container clock discipline](./client-sync-ordering/structural-phase.md#container-clock-discipline)
- [Document and blob phases](./client-sync-ordering/document-and-blob-phases.md)
  - [Document Phase](./client-sync-ordering/document-and-blob-phases.md#document-phase)
  - [Remote pull eligibility](./client-sync-ordering/document-and-blob-phases.md#remote-pull-eligibility)
  - [Blob Synchronization](./client-sync-ordering/document-and-blob-phases.md#blob-synchronization)
  - [Failure And Retry Semantics](./client-sync-ordering/document-and-blob-phases.md#failure-and-retry-semantics)
  - [Timing Diagnostics](./client-sync-ordering/document-and-blob-phases.md#timing-diagnostics)
  - [Orchestration Boundary](./client-sync-ordering/document-and-blob-phases.md#orchestration-boundary)
