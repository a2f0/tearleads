# Custom Document Persistence

Hosts that replace the built-in
[`DocumentsPersistence`](../../../packages/client-sdk/src/data/persistence/documents/types.ts)
adapter must implement the whole contract below; the SDK has no fallback for
split create, split commit, void enqueue, or optional identity-probe adapter
shapes.

`createDocumentWithHistoryCheckpoint(...)` atomically creates the canonical
record, standard projections, host projection callback, birth history
checkpoint, and optional initial outgoing update plus matching history tail. A
callback or insertion failure rolls back every one of those effects. It returns
`null` when a concurrent initializer already owns the local id; the store then
restores that winner and its durable history. If another local row already owns
the requested remote id (explicit or derived), it returns
`{ status: "remote-alias", documentId, localId }` without creating anything.
The SDK root exports the full return type as
[`DocumentBirthResult`](../../../packages/client-sdk/src/data/persistence/documents/documentBirthResult.ts).
Check both identities inside the birth transaction, preferring a same-local-id
winner. The alias result refuses a second birth; it does not adopt, merge, or
overwrite the existing row. A host reopening a known profile must resolve its
persisted local id and open it without creation seeds; see [document
identity](public-api.md#document-identity). Expired `stillCurrent` admission
also returns `null` without applying the birth.

Both `createDocumentWithHistoryCheckpoint` and `commitDocumentMutation` can
receive an `attachmentNames` string. Store the supplied value with the document
projection in the same transaction. It replaces the complete filename map,
including when the value is `"{}"`. When the field is omitted, preserve any
existing map. Leave new rows without a supplied value eligible for backfill.
The SDK matches each filename to the attachment's content digest and slot.

`enqueuePendingUpdate(...)` returns a boolean and atomically writes the outgoing
queue entry with the matching local durable-history tail entry. The built-in
SQLite adapter stores both as one `document_history_updates` row: the row's
`update_id` and [version vectors](../../glossary/content.md#version-vector) mark
it queued until settlement clears them, and history compaction never deletes a
queued row, even when a checkpoint already covers its operations. When the
expected write context is present, the adapter compares both
`expectedDocumentId` and `expectedRecoveryGeneration` with the canonical row
inside the same mutation. An absent or different context returns `false` and
writes nothing; this is a normal compare-and-set loss, not an exception.
`documentIdentityMatches(...)` performs the same canonical write-context check
for a no-op update, where there is no queue row to insert but a relink or [raw
history recovery](../../sync/raw-document-history-recovery.md) still must be
observed before the caller reports success.

`replaceQueuedPendingUpdates(...)` merges a run of queued local updates into one
before a send. In one mutation it checks that the canonical row still has
`expectedDocumentId` and `expectedRecoveryGeneration`, and that every id in
`memberUpdateIds` is still queued as a local row (not an outbox row), the
members are contiguous in queue order
(`created_at`, then insertion order) with no other queued row between them,
and the first listed member comes first. If every check holds, it updates the
first member in place, so the row keeps its identity, creation time, and queue
and history-tail position, with a fresh update id, the `merged` data and
version vectors, and `rekeyCount`. It deletes the other members and resolves
to the new update id. If any check fails it resolves `null` and changes
nothing. An update id must never be reused for different content.

`commitDocumentMutation(...).attachmentStaging` compares the complete expected
canonical document record and then writes pending attachment rows, local
attachment projections, the outgoing [CRDT update](../../glossary/content.md#loro-update),
and its durable-history tail in one transaction. A mismatch changes no row. An
insertion failure rolls the whole stage back; adapters must not emulate rollback
with later compensating writes.

Every reference removal queues its storage key in the same commit: attachment
removal in either mode, a dropped or settled pending upload, document deletion
or discard, and replacement during staging or hydration. Refused hydration also
queues the unreferenced candidate copy. Over-queueing is safe because reclaim
rechecks every reference before deleting bytes.
Every adapter supplies a stable `orphanBlobs` object for its lifetime; the SDK
keys maintenance scheduling and retry deferral by that object. `list` reads
bounded queued keys, `isReferenced` checks all held copies and pending uploads
sharing the byte store, `acknowledge` removes a processed key, and `sweep`
queues abandoned side rows in bounded batches. The SDK performs the reference
check and byte deletion under its per-key mutation lock. Failed byte deletion
retains the queue entry. Custom adapters use their own rows for these methods;
they must never reclaim bytes using only the current document's attachments.
Store startup and local removal schedule this maintenance without waiting for
byte storage. An awaited maintenance run includes all requested batches.

An atomic raw-history recovery increments the canonical record's
`recoveryGeneration`. Every enqueue, queued-update merge, and save compares the
generation captured before it waited for the mutation queue; a stale writer
returns a compare-and-set loss and reloads the recovered record rather than
publishing old history.
`supportsAtomicRecoveryHistoryPruning: true` declares that recovery checkpoint
replacement, covered-history selection, and rejection of pending rows share
the guarded `commitDocumentMutation(...)` transaction that advances
`recoveryGeneration`; rotation raw-history recovery refuses an adapter without
it. Every queued row is an ordinary update: the SDK builds a
[rotation baseline](../../glossary/keys.md#rotation-baseline) for the request
that rotates and never queues one.

`commitDocumentMutation(...)` conditionally writes an already-prepared mutation
only when the complete expected durable record still matches. Its history
checkpoint/tail changes, optional outgoing update and matching history tail,
accepted queue settlement, canonical rows, standard projections, and host
projection callback all share one adapter transaction. It returns the
authoritative current record on a compare-and-set loss so an ordinary local
writer can rebase and a sync response can adopt the winner. A failed comparison
must not enqueue the optional outgoing update.

`installPeerRebase(...)` is optional. Without it a sync the server refuses
with `document_sync_peer_owned` or `document_sync_dependency_uncommitted`
records a terminal failure; with it the
document store [rebases onto a fresh peer](../../sync/peer-ownership.md#rebasing-onto-a-fresh-peer),
or [relays](../../sync/peer-ownership.md#billing-purge-recovery) operations the
server is missing, and retries.

Its input is a union keyed on `kind`, `"fork"` or `"relay"`, and only a fork
carries `checkpoint` and `record`. An adapter written for the earlier
fork-only input must branch on `kind` and handle `"relay"`; it must not read
`checkpoint` on a relay. In one transaction, it confirms the record still has
the expected `documentId` and `recoveryGeneration`, that no checkpoint or
history row ends past `readVersion`, and that exactly the `queuedUpdateIds`
are still queued. For
`"fork"` it then replaces every history row with the supplied checkpoint and
the ordered `pendingUpdates` segments, deletes the scope's void rows and
preemption notices, and, for a `document` record, stores `peerSalt`, sets the
pending base and snapshot end to the checkpoint's frontier, and advances
`recoveryGeneration`. For `"relay"` it stops queueing every queued update,
dropping an outbox row and keeping a history-tail row as history, and queues
the ordered `pendingUpdates` segments as outbox rows; the rest of the record,
its checkpoint, its void rows, and `recoveryGeneration` stay. For either kind it
raises the record's `committedVersion` by the input's `committedVersion`. It
returns false and writes nothing when any check fails or `stillCurrent()` is
false at commit.

The record keeps `committedVersion` (`DocumentRecord.committedVersion`): per
peer, the highest counter a sync settlement showed the server to hold ([peer
ownership](../../sync/peer-ownership.md#what-a-device-knows-is-committed)). A
peer refusal is judged against it wherever the queue sends committed operations
again, so an adapter that installs peer rebases must maintain it:

- Wherever the adapter settles accepted updates, in `commitDocumentMutation`
  with or without a lost compare-and-set and in `settleAcceptedPendingUpdates`,
  it raises `committedVersion` in the same transaction by every version in the
  input's `committedVersions`: what the response showed the server to hold,
  the spans of the acknowledged updates, the spans of the served updates the
  pass accepted, and the causal dependencies of those accepted served updates.
  Raising merges the [version vectors](../../glossary/content.md#version-vector)
  and keeps the higher counter on each peer.
- `installPeerRebase` raises it the same way by its input's
  `committedVersion`, what the device knew when it planned the recovery.
- No other write changes it. Do not store it from the `document` a save
  supplies: that record may predate the last settlement.
- `discardDocumentToShell` clears it with the history it described.
- `loadDocument` and `loadDocumentWithHistoryRestoreState` return it; the
  recovery reads it from there, not from a record in memory.

[`ContainerContentsPersistence`](../../../packages/client-sdk/src/data/persistence/container-contents/containerContentsPersistenceTypes.ts)
follows the same rule for a folder's metadata record in `commitMetadataMutation`
and `settleAcceptedMetadataPendingUpdates`, and returns it from
`loadContainerMetadataState`.

`settleAcceptedPendingUpdates(...)` removes acknowledged updates from the queue
only while the canonical record still has the response's security identity and
`recoveryGeneration`, apart from its access state: `accessStateHash` and
`effectiveAccessLevel` may differ. Discovery and membership refreshes rewrite
them without changing the document the server stored the updates in, so a
refresh that lands while a sync response is persisted must not leave those
updates queued, to be resent, rejected as an id conflict, and re-keyed into
duplicates. `commitDocumentMutation(...)` applies the same comparison when it
settles accepted updates after a lost compare-and-set.
It returns the authoritative record whether the comparison succeeds or loses.

`loadDocumentStoreState(...)` reads the canonical record, durable history,
pending attachments, and local attachment projections from one database
snapshot. Startup installs that coherent state as a unit; adapters must not
implement it as independent reads that can straddle a
[relink](./document-links.md) or key [rotation](../../glossary/keys.md#rotate).

`findLocalIdByDocumentId(...)` resolves duplicate local rows for one remote
document identity. It must prefer a row with queued updates or a non-null
`pendingBaseVersion` that differs from `snapshotEndVersion`, then use descending
`updatedAt` and descending local id as deterministic tie-breakers. Restart and
on-demand hydration use this result as the canonical local owner, so selecting
a newer shell ahead of an edited row can strand unsynced work.

## On-demand document lifecycle

The public `tearleads.documents.findLocalIdByDocumentId(documentId)` performs
that local lookup only when SQLite is ready; `null` means unavailable or
unknown, and no network work starts. A host may generate a local id when no row
exists, then call `documents.open({ localId, documentId }, {
remoteSyncMode: "on-demand" })`. On-demand mode suppresses the initial remote
pull only when creating the backing store; an already-registered store keeps
its owners. A later open in the default startup mode joins an on-demand store:
it gets the startup probe the store skipped, at initialization when the store
has not loaded yet, or as soon as the open returns when it has, unless a remote
pass was already allowed. The join never runs inside the open, so the join
publishes nothing during a render. A listing that reads documents on demand
therefore never cancels the probe for a view that opens one of them normally.
In the same way, a reader that opens with `createIfMissing: false` never
creates a missing record, and a later open that may create joins the store and
creates the record from its own initial content
([`openJoin.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/initialization/openJoin.ts)).

`requestRemoteSyncAndWait(signal)` returns `true` only after its requested sync
generation completes. Abort, coordinator invalidation, missing prerequisites,
or an incomplete remote response returns `false`. Hosts should abort when the
owning view unmounts. The final waiter cancels its cold probe only if no startup
or fire-and-forget `requestRemoteSync()` owner shares the work, and an
invalidated probe's late response is not persisted. Ordinary store activity can
re-arm a cancelled on-demand store.

`deleteDocumentIfMatches(...)` compares the captured security identity and
[container](../../glossary/access.md#container) placement inside the same write
transaction as teardown and the host projection callback. A document moved after
the caller's initial scope check must survive. The supplied record's
`containerId` is part of this comparison.

Subtree purges also recheck ancestor placement and pending restores in the local
teardown transaction. Container adapters run the supplied
`deleteContainers(..., { beforeDeleteInTransaction })` predicate in that same
transaction before removing any row; a false result preserves all rows.

`deleteDocumentSideRowsIfAbsent(...)` checks that the canonical row is absent,
rejects another local alias for the expected remote document, deletes its
orphaned queue/history/attachment/projection rows, and invokes the host
projection callback in one write transaction. A concurrent initializer must
either be observed and preserved or begin after cleanup commits.

`invalidatePullContinuation(...)` atomically replaces only the exact rejected
cursor and matching sync identity with the durable recovery marker. It returns
the authoritative current record after the compare-and-set (including after a
race loss), or `null` when the canonical row is absent. The store uses that
record to adopt progress written by another pane before retrying from page one.

`saveHydratedAttachment(...)` compares `expectedStorageKey` with the
[slot's](../../glossary/content.md#attachment-slot) current durable row and
`expectedSnapshotEndVersion` with the canonical document row for
`attachment.localId`, inside one immediate transaction. Either mismatch returns
`false` without replacing the slot. A `null` expected version means no canonical
row is expected; it does not disable the document-version check. A container
metadata record that shares the local id is not that row. Its synchronous
`stillCurrent` guard runs immediately before commit dispatch; refusal rolls back
the replacement. Replaced or refused byte copies enter the reference-checked
orphan reclaim queue. `deleteLocalAttachment(...)` and the discard teardown
queue the storage keys of the rows they delete in the same transaction and never
delete bytes themselves: hydration keys a copy by [blob](../../glossary/content.md#blob)
id, so one copy can back slots in several documents. Memory adapters must
preserve the same compare-and-set and queueing behavior.

`settleAttachmentRemovalMarker(...)` reads the slot's durable row and the slot
as committed document history records it, passes both to the supplied pure
`settle` function, and applies its outcome in the same immediate transaction:
`upsert` writes the returned row (and pending upload, when one is returned,
keeping its `requeued` flag so the upload lane lists the slot's binding first),
`delete` removes the observed row and queues its storage key for the reclaim,
and `none` writes nothing. Its `stillCurrent` guard runs immediately before
commit; refusal returns `null` and writes nothing. Adapters read committed
history, never an open store's document, so a staged edit that later rolls back
cannot settle a marker. Attachment entries
require `contentSha256`, the plaintext digest stored inside authenticated
encrypted document content. Local attachment records carry the plaintext digest
of the bytes they hold, so read models can flag a held copy whose digest differs
from the document intent.

When a slot holds no local bytes, hydration installs a validly signed served
[binding](../../glossary/content.md#attachment-binding) even if its digest differs
from the document intent, and the store reports the slot as `intent-mismatch`
instead of hiding it: the binding and the content update carrying its digest are
two server writes, and an uploader lost between them must not make the attachment
permanently invisible. A served binding refused for a held copy is remembered
per (slot, binding, intent) so later sync passes do not download it again.

A held row can outlive its file, for example after a device restores a backup.
A host that opens a document calls `checkHeldAttachments()`, and the store then
reads each held copy the document records once per store session: a missing
file, or bytes whose digest differs from the row's, reports the slot as
`unavailable` and withholds its storage key. An encrypted file that fails
its own format or authentication check is damaged too; any other failed read
is not a finding and leaves the copy unchecked. Nothing scans the library at
startup. The store asks the server again at once, and until the copy is held
again every hydration pass fetches it, like a slot with no bytes, so a refused
repair or a finding settled while the store reloaded retries without a remote
signal; `requestRemoteSync()` also retries. The download replaces the copy only
when its plaintext digest matches the document intent; the row keeps its
storage key meanwhile, so differing bytes are refused as for any held copy.
The one exception is a copy whose row already differed from the document
intent: its bytes were never the ones the document records, so it gives up its
storage key and, like an empty slot, takes the served binding back flagged
`intent-mismatch`. Only a bound copy is checked: an unbound local copy, or one
a queued upload still reads, cannot be fetched again.
