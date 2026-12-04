# Sync Coordination

This directory owns the shared in-process scheduler for SDK sync work. It does
not own a sync protocol, API request shape, persistence store, or blob store.

[`syncCoordinator.ts`](syncCoordinator.ts) keeps one coordinator per
[`DomainScope`](../shared/domainScope.ts). A domain scope is
the identity token for the active local database/signing runtime, so sync lanes
registered for different scopes do not share pending-work state.

## What It Coordinates

A coordinator manages named lanes. Each lane supplies a `run(pass)` callback,
and callers trigger that callback through `requestSync()`. One pump drain, from
its start until no lane runs or is due, hands every run it starts the same
opaque `pass` token; document and container-contents lanes use it as the
principal-policy operation of their syncs, so a drain discovers the directory
once.

Production lanes are:

- `container-contents`, a `structural` lane registered by the
  explorer/container contents store.
- `documents:${localId}`, `document` lanes registered by document stores.
- `reconciliation:documents`, a `document` lane registered by the device-first
  reconciler for remote document discovery.
- `blob-upload:${blobId}`, observational rows updated by attachment upload
  callbacks for diagnostics. These are not coordinator-pumped lanes.

The coordinator guarantees that a single lane does not run concurrently with
itself. If `requestSync()` is called while that lane is already running, the
request is coalesced into one follow-up pass after the current pass finishes.
The coordinator drains structural lanes serially, then runs up to four
document lanes concurrently. Inside its own pass the `container-contents`
lane syncs up to four containers' metadata documents at once: each is its own
document, so a device with an empty database does not wait two round trips
for each folder in series. One document never has two syncs in flight, and
the pass's later steps start only after every metadata sync has settled. A
failed sync starts no further ones; the pass fails once those in flight
settle. All queued `structural` work runs before queued
`document` work. This keeps container creates, moves, and container metadata
sync ahead of document creation, Loro update sync, and attachment blob binding.

The pump is non-preemptive: a lane pass that has already started is allowed to
finish. New higher-priority requests are selected before the next lower-priority
lane pass starts. A structural request pauses new document starts and waits for
running documents before crossing the phase barrier. Equal-priority work rotates
by last run order; remote hints and fresh document discovery take priority over
ordinary background work. Failure backoff and watchdogs belong to each lane.
Delayed structural requests, such as the container-contents lane's
accepted-move retries, also reserve this barrier until their timer expires.

The coordinator also maintains cached read-only telemetry snapshots. A snapshot
contains lane phase, status, request/run/error counts, last action timestamps,
monotonic run durations (last, max, total, and how many runs were timed), the
last handled error message, and an optional blob storage key for navigation.
It is for diagnostics and UI observation only; callers still trigger sync
through the lane owners. Manual Sync requests only pump-driven structural and
document lanes. It never executes an observational blob row or fabricates a
terminal upload state.

A lane may also supply `reportUnexpectedError`, which the pump calls once for a
failure that survived `shouldIgnoreError`, before the lane's own
`onUnexpectedError`. It is observability only and must not change lane
behavior: it is fire-and-forget, and an identical repeat is suppressed because
a failing lane re-arms on a short backoff for the rest of the session. That
suppression is deliberately not cleared by a later successful run. The pump's
own `console.error` fallback stays separate, because it runs only when the
lane's error handler already threw; routing it through the reporter as well
would reject the run promise from inside its own rejection handler and leave
the lane wedged.

## Reads, Writes, Documents, And Blobs

The coordinator is not specifically read-only or write-only. It can schedule
either because it only calls the lane's `run()` callback.

Document lanes do both sides of document sync:

- pushes local pending document updates through the document sync workflow;
- pulls and applies remote document updates returned by that workflow;
- creates a remote document when local pending work needs one;
- uploads pending attachment blob bytes before regular document-state sync when
  a document has attachment mutations.

Those blob uploads are part of the document store's executable sync lanes. The
visualizer can show separate blob-upload telemetry, but those rows are driven by
the real upload workflow and never own or schedule work. The byte stores, blob
envelopes, and attachment persistence live elsewhere under
[`data/blobs`](../blobs/), `data/blob*`, and document persistence modules. This
coordinator never reads or writes blob bytes directly.

Downloads buffer each document's encrypted attachment set before
decryption. Four ordinary workers can retain such sets concurrently, and
watchdog-abandoned callbacks can outlive those workers. The separate
four-permit transfer pool limits logical byte I/O, not retained bytes or
transport tails that ignore cancellation; memory depends on attachment sizes.
Deadlines start after a transfer acquires a permit. Downloads have a two-minute
idle deadline renewed by received chunks. Upload parts allow two minutes plus
their byte length at an aggregate 8 KiB/s divided among all four transfer
permits, accommodating a saturated slow uplink without upload progress events.
Expiry aborts fetch and stream reads and releases logical permits even if a
native transport ignores abort. Such abandoned transport tails cannot publish
upload progress or hydrated bytes.

Container contents also uses lanes for domain-specific sync work. Container
contents sync creates pending remote containers, applies pending container move
intents, and syncs container metadata documents before document lanes drain.

## What Belongs Here

Keep this directory limited to shared scheduling primitives and neutral sync
runtime helpers:

- lane registration and request coalescing;
- pending-work and idle/settle observation for tests and runtime idle helpers;
- common "sync prerequisites regained" checks such as online/auth/key restore;
- common teardown-error detection for destroyed database clients;
- per-scope ids of documents this client just wrote, which the document
  store records and reconciliation consumes so the server's echo of the
  write is skipped once ([`originatedDocuments.ts`](originatedDocuments.ts));
- per-scope download history, which document and container-metadata sync
  record when a queued pull drains and attachment hydration records on a
  slot's first local copy, kept like coordinator lanes for the scope's
  lifetime ([`downloadHistory.ts`](downloadHistory.ts)).

Do not add domain-specific document, container, blob, or persistence logic
here. Add that to the owning workflow/store lane and register it with the
coordinator.

## Import Boundary

Production workflow modules may import this internal data helper to register
their lanes. Cross-package callers and host tests should use the sync workflow
facade at `@tearleads/client-sdk` when they need to observe pending sync work or
wait for sync to settle.
