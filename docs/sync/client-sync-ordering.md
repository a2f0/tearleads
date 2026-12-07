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

The structural lane is `container-contents`; each document store has a
`documents:${localId}` lane. Queued structural work drains before queued
document work, and a structural follow-up requested during a structural pass
runs before any queued document pass.

![The container-contents lane replays creates, moves, metadata, and placements from local_intents; after the phase barrier, up to four document lanes run at once and share one pool of four byte-transfer permits.](../diagrams/client-sync-phases.svg)

Diagnostics also expose `blob-upload:${blobId}` rows with a `blob` phase. These
are observational upload telemetry, not a third pump phase: the owning document
lane performs the work, and upload callbacks update progress and terminal state.
Manual Sync requests the structural and document owners, never the observational
rows themselves.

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
A queued structural retry retains the phase barrier during its backoff.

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
