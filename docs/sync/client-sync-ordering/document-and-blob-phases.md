# Client Sync Ordering: Document And Blob Phases

Part of [client sync ordering](../client-sync-ordering.md).

## Document Phase

Each document store has its own `documents:${localId}` lane. Blob attachment
work is part of that lane; there is no independent pump-driven blob sync lane,
and a diagnostics blob row only views the upload that the document lane owns.

### Remote pull eligibility

Scheduling a document lane and probing the remote document
[head](../../glossary/sync.md#head) are separate decisions. A clean ordinary document
skips HTTP unless it has outgoing work or a remote-revalidation signal. The
following signals require a probe:

- initializing an opened store from a persisted record with a remote
  `documentId` arms one startup probe, because
  [websocket hints](../../developer/api/realtime-hints.md) are volatile and do not
  survive process restart. When a server-events connect attempt is in flight,
  the probe waits on that attempt instead: its acknowledgement arms the
  reconnect probe below, which covers strictly more, and an attempt that ends
  without one (no ticket, a failed socket, no acknowledgement within 15
  seconds of socket open, a socket with no interest declaration, or the
  binding stopping) releases the startup probe at once;
- after a server-events disconnect, the client waits for the local container
  tree to be ready, sends its authoritative interest set, and advances a
  monotonic connection generation only after the server acknowledges that it
  installed the declaration. Each already-open remote document that observes a
  newer generation arms one reconnect probe; a boolean edge or raw socket
  `open` can be missed and is too early to close the event-loss window;
- a matching remote event, explicit revalidation, forced reconciliation, or a
  read a listing owes requests a probe through the registered document store.

A store whose document [a listing covers](../document-listing-coverage.md)
arms neither the startup probe nor the reconnect probe.

A clean scheduled pass skips a document that has a stored `lastCommitLsn` and
all three bundle fields. Registration returns the `commitLsn` and
`commitLsnMode` read after its transaction, as a document create's seed does,
and the client stores that position as `lastCommitLsn` for every document the
registration seeded: the root, roster-profile, organization-metadata and system
container metadata documents and the roster and organization profile
documents. Those documents therefore skip their first scheduled pass, and the
first read that does run sends the position as `minLsn`. A position the server
could not read after commit is `null`, and the client then reads each seeded
document once. A new identity has no other device that could edit its seeded
documents before this one subscribes. `POST /organizations` reports no
position: another session of its creator can edit the new organization's
documents before this device subscribes to them, and that hint would be lost,
so the client reads each seeded document once.

Document update hints must carry `containerIds`; an unscoped event is rejected.
A scoped remote event reconciles its known containers for discovery and
membership changes, while content revalidation targets only the named document.
The app filters known ordinary content hints out of discovery; their registered
stores receive them directly. Hints routed to the reconciler still list their
named containers. Hints queued during a listing collapse into one trailing
listing, retaining the union of named documents. Resync-required events force
every registered document, and Rebuild Sync State syncs every document the
device lists; Explorer's Refresh runs a reconnect's catch-up and forces none.
Force is
acknowledged only after successful reconciliation, so the lossy hint cannot be
discarded by discovery suppression, temporary ineligibility, a transient request
failure, or database loss mid-request. A fulfilled discovery that reports an
incompletely listed remote lane also retains the force for the next
reconciliation signal.

[Discovery lists containers in batches](../request-budgets.md#singular-write-sync-batched-pulls-and-listings)
through `POST /containers/documents/query`: a reconciliation lane run lists up
to four queued containers and a sweep up to 32 per request. Each container keeps
its own watermark and page bound, then verifies and applies on its own, in
order; a rejected lane or a failed apply leaves the other containers' results
intact. A listing request that fails or times out rejects only the lanes it
carried, so they take the rejected-discovery retry below rather than settling
as listed. Force generations are captured before the batched request is sent,
so a hint arriving while it is in flight is never acknowledged by that batch.
Rejected forced discovery receives one backoff-delayed automatic retry per force
generation. A second failure settles the coordinator while retaining the force
for a later event, reconnect, hydration, navigation, or manual sync signal;
persistent failures therefore cannot keep synchronization non-idle.

Reconciliation updates local summaries and links without opening stores; the
[discovered-document primer](../../developer/client-sdk/device-first/architecture.md#document-content-pull-policy)
then opens every listed document of an unpaused organization. Forced targeted
reconciliation propagates its force flag into content pull policy, which
revalidates registered ordinary stores and eagerly pulls system-container
documents, whose projections may have no document window to open them.

The server sends `known_containers_ack` immediately after authorizing and
installing the declaration's readable subset in its process-local event router.
The acknowledgment includes the accepted IDs, so a refused ID is not retained as
subscribed. It confirms processing despite denials; a stale local ID must not
block HTTP reconciliation. A refused re-add also removes any older subscription.
For a declaration that names the revision of the membership list its client
holds, the acknowledgement also carries the user's current
[membership list revision](../../developer/api/realtime-hints.md#membership-list-revision),
so the client reads that list only when it changed.
The client retries only refused interests after a [grant](../../glossary/access.md#grant)
notification or tree change, including a change that arrived while authorization
was pending. A socket opens with no interest and the server keeps none for a
later reconnect, so every connect's declaration is authorized through the same
signed read-access workflow. Access-change notifications evict only interests
whose verified paths depend on the changed head. One resync frame carries all
affected IDs per socket, and the client refreshes root and distinct parent lanes
once for that batch. Group policy commits also invalidate subscriptions using
that group, including membership removals that do not change any container
manifest. Until that acknowledgment arrives, the SDK continues to report server
events as disconnected, and a cold `ready=false` tree is never declared.

On every acknowledged reconnect, the client also clears cached writer
projections. After every acknowledged connection the container store re-lists
the tree and the reconciler lists the document lanes that moved, owing a read to
each document whose count or access head moved, which closes the lossy interval
for link changes and [rotations](../../glossary/keys.md#rotate). The native shells
take the engine offline when the app leaves the foreground, once any remote
workflow in flight has finished, and back online when it returns: Android
refuses a background app's requests while still reporting the device online.
Returning, like a network-path change, therefore opens a new socket, because
WKWebView can retain an `OPEN` WebSocket whose underlying connection is no
longer usable ([soft limits](../../limits-soft.md#mobile-and-desktop-shells)).

The coordinator coalesces repeated requests. A successful probe imports and
persists remote Loro updates before hydrating the active attachment bindings and
encrypted blob bytes. A lane reported as complete therefore means only that its
callback returned, not that an HTTP probe was eligible or successful.

A document pass runs in this order:

1. If the document already exists remotely and has pending attachment mutations,
   issue a no-outgoing document sync probe first. This refreshes incoming
   document updates, [commit LSN](../../glossary/sync.md#commit-lsn), and
   [content-key](../../glossary/keys.md#content-key) material before the later writer
   projection fetch and attachment bind. Attachment work proceeds only after a
   successful probe; a coded remote-deletion response takes the normal
   destructive cleanup path before any blob staging begins. Uncoded and
   transient probe failures preserve the queued attachment and park the pass
   until a later sync signal instead of staging against an unvalidated remote.
2. Sync pending attachment uploads. If the document does not exist remotely yet,
   create the remote document first. Then read the local pending bytes, fetch
   the current document writer projection, derive blob
   [key targets](../../glossary/keys.md#key-target) from that projection,
   [stage](../../glossary/content.md#blob-stage) encrypted blob bytes, and bind
   the
   blob with a signed attachment [event](../../glossary/access.md#access-event).
3. Sync encrypted Loro document state. If the document still does not exist
   remotely and has pending Loro updates, create it first. Then send pending
   encrypted updates and import returned updates.
4. Hydrate remote attachment blobs when local bytes are missing or their digest
   differs from the authenticated attachment intent, or when a new remote
   revalidation signal requires a binding check. Settled local passes skip the
   attachment listing. A signal arriving during hydration survives for a trailing
   pass. All downloaded bindings and bytes still undergo signature and digest
   verification.

So a local document can be created remotely before either attachment binds or
Loro diffs are sent, and attachment binds may be sent before pending Loro diffs
from the same local edit pass. This is intentional: server-visible attachment
binding state is authoritative for blob reachability, while the encrypted Loro
payload may reference [attachment slots](../../glossary/content.md#attachment-slot)
only for editor semantics.

If an attachment upload completes, the document lane requests a follow-up pass
and returns before regular Loro sync. This keeps each pass small and ensures
local attachment projection changes are persisted before the next document
state sync.

Multipart retries retain a persisted blob identity, encryption material, part
size, and stage id. A retry resumes only after a definitive stage-status read;
network and server lookup failures preserve the existing stage. If a bind was
committed but
[its response was lost](../interruption-safety.md#a-lost-bind-acknowledgement-cannot-strand-an-upload),
the next document pass recognizes the same blob in the active slot and adopts
that binding locally instead of uploading or binding a duplicate.

If that stage is definitively missing or expired, the document owner freshly
lists bindings before replacing the upload identity. An active matching slot
retains its identity for adoption; a failed listing retains it for retry. If
the binding is absent or replaced, the owner durably replaces the old identity
and schedules a pass with a fresh blob id and encryption material. This also
recovers a committed-but-unacknowledged bind that another device subsequently
detached: the old blob id remains permanently reserved by server history.
Identity and stage changes become visible in memory only after their local
persistence succeeds.

Remote blob encryption uses independently authenticated [5 MiB plaintext
chunks](../../limits-hard.md#blobs), uploaded in multipart parts the length of the
envelope header plus one encrypted chunk
([object format](../../storage-layout.md#object-format)). Browser
`File` input and encrypted OPFS storage remain range-readable, so attachment
sync never needs a whole plaintext or ciphertext buffer. Before encryption, the
client fingerprints the source and persists that fingerprint with a versioned
upload identity. It then makes a bounded-memory encryption pass to compute the
exact remote SHA-256 and reproduces only the missing parts. A changed source
rotates the blob id, content key, nonce seed, and stage before encryption;
per-chunk hashes also detect mutation between passes.

## Blob Synchronization

Blob work remains inside its owning document lane because that lane preserves
its prerequisites: structural work drains first, the remote document exists, the
current writer projection is verified, and only then are encrypted bytes staged
and bound. Byte I/O uses a separate FIFO pool with four permits per API client,
shared by sync hydration downloads and multipart uploads. Relink
key-authentication downloads use their existing path. A permit covers upload
encryption through the part response, or a complete download stream; permits are
released on success and failure. A new stage's first parts are encrypted before
the stage exists, to describe them in its initiation, so each holds its permit
from encryption until its upload ends: the upload awaits one permit and takes
further ones only if they are free, since two uploads each waiting for a second
permit while holding a first would deadlock the pool. Document lanes await their
transfers and retain ownership of binding and persistence.

Unlinking an attachment from a synced document is the mirror case. The local
blob projection row cannot be dropped at unlink time: it is the durable marker
the document lane needs to detach the remote binding, possibly much later while
offline. The row is marked detached instead, and the local blob read models skip
detached rows, so local views reconcile at unlink time. The lane settles each
marker against committed history before and after its detach, so a slot another
pane or device adds back keeps or regains its copy
([edge case 22](../edge-cases/scenarios.md#edge-cases)).

## Failure And Retry Semantics

The ordering is a client scheduling rule, not an atomic multi-object commit.
Every protocol write still carries the signed
[manifests](../../glossary/access.md#access-manifest), key targets, expected hashes,
and [write headers](../../glossary/content.md#signed-write-header) that let the
server reject stale or unauthorized work.

If a structural pass cannot make progress, it records the owning workflow's
error state and returns. The coordinator can then run document lanes; those
document/blob writes still [fail closed](../../glossary/access.md#fail-closed)
if their
projections are stale or unauthorized. The client can later request structural
sync again after remote state, credentials, network, or local input changes.

An upload telemetry row becomes complete only when the actual upload workflow
settles it. Re-running the document owner through Manual Sync cannot directly
clear a blob error or turn partial part counts into a synthetic completion.

System Monitor clipboard reports allowlist only content-free revalidation
telemetry: interest declaration acknowledgements, `startup`/`reconnect`
scheduling reasons, applied incoming-update and attachment-slot counts, and an
`unavailable` outcome. These entries never include document text, structured
fields, attachment names, blob bytes, keys, or decrypted payloads.

## Timing Diagnostics

Each lane snapshot carries `runDurations`: the last, maximum, and total
duration of its settled runs on the monotonic clock, and how many runs were
timed, so the average is the total divided by that count. The Explorer sync
lane list shows the last run, its lane detail adds the average and maximum, and
the System Monitor report carries all of them. A watchdog verdict records no
duration because the run has not finished; the abandoned run is timed with its
real duration when it settles. Observational upload rows are timed from the
start of an upload attempt to its first terminal callback.

The SDK also draws runs on DevTools Performance tracks under a [`Tearleads`](../../../packages/client-sdk/src/Tearleads.ts)
group, through `performance.measure` with numeric timestamps:

- `Sync lanes`: one entry per lane run, named `Sync lane: <label>`, with the
  phase, outcome, and whether the watchdog abandoned it;
- `SQLite mutation queue`: time an outermost serialized mutation waited behind
  another one on the same connection (nested calls on the held lock draw
  nothing);
- `SQLite mutations`: time that mutation held the connection lock.

Entries are cleared from the performance timeline as soon as they are
recorded, so a long session does not accumulate them; a DevTools recording
already captured them. Nothing is sent off the device, and runtimes without
User Timing skip the tracks.

## Orchestration Boundary

There is no domain-specific sync orchestrator. The domain sync coordinator
provides the shared orchestration: phase ordering, bounded concurrency, request
coalescing, pending-work observation, and idle waiting. Container, document,
Loro, and blob logic remains in the workflow that owns that state.
