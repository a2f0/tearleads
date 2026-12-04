# Glossary: Sync And Server State

Part of the [glossary](../glossary.md).

## Checkpoint

A client's durable, monotonic local record of the newest verified signed
[head](#head) it has accepted for an object or principal, used to refuse
rollback. Production keeps a principal policy checkpoint (`principalType`,
`principalId`, `version`, `stateHash`) and an
[access manifest](./access.md#access-manifest) checkpoint (`objectKind`, `organizationId`,
`objectId`, `epoch`, `manifestHash`). A served head below the checkpoint is
rollback, the same version or epoch with a different hash is equivocation, and
a newer head is accepted only when its signed chain extends the checkpoint. An
[identity pin](./principals.md#identity-pin) is separate: it fixes one user's
exact keys rather than tracking advancing signed state, and backup restore
merges both monotonically. The word also names unrelated objects: local document-history
Loro snapshots, transparency tree checkpoints, and, in the error code
`document_sync_checkpoint_coverage_conflict`, a
[rotation baseline](./keys.md#rotation-baseline).

Related docs:

- [keying-design.md](../keying-design/verification.md#transparency-and-checkpointing)
- [security-guarantees.md](../security-guarantees/boundaries.md#rollback-and-split-view)
- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#scope-and-lifecycle)

## Commit LSN

The Postgres WAL log sequence number returned by sync responses after accepted
writes or read-only observations. Clients can use it as a consistency hook for
replica-safe read-after-write behavior.

Related docs:

- [loro-e2ee-sync-protocol.md](../sync/loro-e2ee-sync-protocol.md#protocol-shape)

## Dependency Frontier

One operation a document update depends on, written as its Loro peer and one
past its counter. Each update signs its dependency frontiers in
`dependencyVersionVector`, taken from its payload's Loro start frontiers. The
API refuses an update with one past its peer's committed frontier with 409
`document_sync_dependency_uncommitted`, and a reader voids an update whose
payload depends on other operations than it declares. A
[rotation baseline](./keys.md#rotation-baseline) segment depends only on
operations its group's earlier segments carry.

Related docs:

- [peer-ownership.md](../sync/peer-ownership.md#dependencies)
- [document-link-and-sync-protocol.md](../sync/document-link-and-sync-protocol.md#document-sync-conflict-codes)

## Head

The current signed state of an access-controlled object or a
[managed principal](./principals.md#managed-principal): the newest
[access manifest](./access.md#access-manifest) of a container or a document link
set, or the newest state of a
[principal policy chain](./principals.md#principal-policy-state). The API stores
one current access head per object in `access_manifest_heads`, keyed by object
kind and id and naming its manifest hash and epoch; a principal head is
identified by its `version` and `stateHash`. Container mutations cite the heads
they depend on, and the API refuses a stale or uncited head at commit. Clients
accept a newer head only when it extends their local [checkpoint](#checkpoint).
A transparency log's signed tree head is a different object.

Related docs:

- [access-plane.md](../access-plane.md#authority)
- [keying-design.md](../keying-design/access-manifests.md#container-access-manifests)
- [protocol-specification.md](../protocol-specification/container-access.md#container-access-and-kek-protocol)
- [security-guarantees.md](../security-guarantees/properties.md#held-descendant-re-citation)

## Loro Read Window

A local row naming the unsettled updates of one document pull, committed
before the client first reads them with Loro and deleted by the pull's save.
A process that dies reading them leaves the row, and the next process lifetime
claims it once that lifetime's Web Lock is gone. A window that held one update,
and was its lifetime's only open window, counts a runtime attempt toward it;
any other window makes the document pull
one update a page (`maxPageUpdates: 1`) until it has passed those updates. A
window left by a lifetime that ended while the app was hidden counts nothing.
Each sync pass holds its own window and settles only that one, as do container
metadata pulls, each page of a rotation's raw history, and a founding view. A
rotation page whose updates the live document covers counts a death toward the
device's rotation of the document, never toward an update; three under one
judge leave that document's rotations to other members, unless the third read
one update alone: the next rebuild leaves it out and rotates if the result
still equals the live document. A rotation page reading
an update the device has not accepted counts a death as a sync pass does. A
window the process outlives clears the attempts earlier deaths counted toward
the updates it read. Each page of a
[history verification](../developer/client-sdk/document-history.md#verifying-history)
reads in a `history` window, which is the exception to both: a death in it
counts toward nothing and isolates nothing, and it clears no attempt.

Related docs:

- [advisory-op-spans.md](../sync/advisory-op-spans.md#loro-runtime-failures)
- [rotation-deaths.md](../sync/rotation-deaths.md)
- [VoidUpdateProgress.md](../../formal/document-sync/VoidUpdateProgress.md)

## Peer Owner

The user the server lets extend a Loro peer of one document past its committed
frontier, the highest span end committed on that peer. The API keeps one
`document_peer_owners` row per document and peer. The first committed update
that extends an unowned peer claims it for its writer's user, so every device
of that user may continue the peer. Any writer may re-assert counters below the
frontier, but a sync or unlink that extends another user's peer is refused with
409 `document_sync_peer_owned` and rolls back. A purge deletes the rows, and a
recreation's seed claims every peer it carries for the organization's owner. A
[dependency frontier](#dependency-frontier) past the committed frontier is
refused the same way, with its own code.

Related docs:

- [advisory-op-spans.md](../sync/advisory-op-spans.md#what-the-server-checks)
- [peer-ownership.md](../sync/peer-ownership.md)
- [document-link-and-sync-protocol.md](../sync/document-link-and-sync-protocol.md#document-sync-conflict-codes)

## Processed Cursor

The last update of a document pull a client completed, sent on its next pull as
`processedThroughUpdateId`. Documents and container metadata documents each
keep one. The client has imported or recorded as a
[void update](./content.md#void-update) every update served to it up to there,
so the server starts the next pull after it. The client sends it only while its
frontier still covers the one recorded with it and its decoder is unchanged. It
also keeps the pull's count of updates through that one, which covers a
container listing's metadata update count.

Related docs:

- [advisory-op-spans.md](../sync/advisory-op-spans.md)

## Projection Row

A relational index or cache derived from signed protocol state. Projection rows
help list, lookup, and sync performance, but clients must not treat them as
authorization authority by themselves.

Related docs:

- [access-plane.md](../access-plane.md#authority)
- [security-guarantees.md](../security-guarantees/boundaries.md#projection-rows-are-not-a-security-boundary)

## Realtime Hint

A best-effort, content-free WebSocket notification published after a committed
mutation that asks clients to refresh over HTTP. Hints establish neither
content nor access: the gateway routes each one only to sockets whose declared
`known_containers` interest it has verified, and later HTTP reconciliation
remains authoritative. A publication failure never changes the successful
mutation's result. Because hints are volatile and do not survive process
restart or a dropped socket, the client arms revalidation probes at startup and
after each acknowledged reconnect. The
[organization read model](./principals.md#organization-read-model) uses the same
kind of hint for declared `known_organizations` interest.

Related docs:

- [realtime-hints.md](../developer/api/realtime-hints.md)
- [client-sync-ordering.md](../sync/client-sync-ordering.md#remote-pull-eligibility)
- [organization-read-model-sync.md](../sync/organization-read-model-sync.md#realtime-behavior)

## Sync Lane

A named unit of queued client sync work scheduled by the SDK's sync
coordinator, one per
[`DomainScope`](../../packages/client-sdk/src/data/shared/domainScope.ts). The
structural `container-contents` lane drains before any document lane, and each
[document](./content.md#document) store owns a `documents:${localId}` lane that
also performs its blob attachment work; up to four document lanes run
concurrently. The coordinator is non-preemptive, and a lane exceeding its
watchdog is abandoned, not cancelled, while its run token prevents same-lane
overlap. Container listing requests and the [organization read
model](./principals.md#organization-read-model) also say "lane" for a
per-container listing page or a cursor-stamped read-model section; those are
request and feed units, not coordinator lanes.

Related docs:

- [client-sync-ordering.md](../sync/client-sync-ordering.md)
- [client-sync-ordering.md](../sync/client-sync-ordering.md#document-phase)
- [device-first.md](../developer/client-sdk/device-first.md#layer-b--reconciliationservice)

## Writer Projection

A server response that packages an object's signed access history, wrapped key
material, and [key targets](./keys.md#key-target) so a client can unwrap its
keys and prepare writes. Serving one requires current read access; write
authorization is checked when a write commits.

Related docs:

- [access-plane.md](../access-plane.md#containers)
- [api-architecture.md](../api-architecture.md#http-protocol-surface)
