# Peer Ownership

Earliest-wins voids the later of two
[updates](../glossary/content.md#loro-update) that carry the same operation ids
(peer and counter) with different operations
([void updates](./advisory-op-spans.md#void-updates)). A writer that committed
operations under another device's peer id at that device's next counters,
before the device's own update landed, would make every reader void the
device's update. The server now refuses that: past a peer's committed
frontier, only its [peer owner](../glossary/sync.md#peer-owner) may write
([what the server checks](./advisory-op-spans.md#what-the-server-checks)).

An enrolled device derives a cryptographically key-bound 64-bit peer id for
each document via HKDF-SHA-256 over its ML-DSA-87 signing public key, the
document's deterministic `documentId`, and a CSPRNG per-document `peer_salt`
([`derive_peer_claim_peer_id`](../../packages/core/crates/tearleads-core/src/keying/document/peer_claim.rs)),
and embeds an ML-DSA-87 signed `PeerClaim` at `metadata["peerClaim:<peerId>"]`
inside the encrypted Loro document before committing edits (including on fresh
peer rebases via
[`plan_peer_refusal_recovery_with_claim`](../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs)).
Readers verify the HKDF binding and ML-DSA-87 signature against the author's
`UserDeviceState` chain history (falling back to oplog scanning if a
collaborator overwrites or deletes the LWW metadata key), preventing a
dishonest server or collaborating device from squatting on another device's
peer id or replaying a `PeerClaim` across documents, while distinguishing
`"authored"` uploads from `"relayed"` uploads cleanly.

When no enrolled signing key is available (for example signed-out local drafts
or a newly created local folder's initial metadata update before server
`metadataDocumentId` assignment), the writer derives a peer id from a
seed that never leaves its device, the signed-in user, and the record
([`getRuntimePeerSeed`](../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts)).
Another member therefore cannot read a device's peer id on a document from that
device's updates to other documents: it first sees the peer id in the device's
first commit on the document, and by then that exact signing device owns it
(under `(owner_user_id, owner_device_id, owner_key_fingerprint)` in
`document_peer_owners`, stripping any `UserDeviceState` state hash so chain
rotations preserve ownership while sibling devices of the same user are still
refused). Two identities on one device also never write one history under one
peer id. The first update of a new container's metadata, organization profile,
or roster profile goes under a fresh peer id that is never reused.

A device must also never use one peer id for two histories. The server accepts
the second one when it comes from the same signing device, and every other
device then voids the later operations. The seed outlives the database, so the
record adds a random salt (`documents.peer_salt`) whenever its history may
start again below what the device has sent:

- when a listing creates the record, or the first page of a pull does. A folder
  can be renamed before the next page arrives;
- when a backup is restored (every record, in the restore's transaction);
- when personal-organization billing-purge recovery resets remote sync state
  (`clear_remote_sync_state`), so post-purge live edits never reuse pre-purge
  peers;
- when an edit creates the record. This covers the user's own contact card, whose
  local id is the same in every database, and a folder that is renamed before its
  metadata was read;
- when a folder is created. One of the app's own folders has the same id in every
  database, and removing it leaves its metadata record behind;
- when a folder's stored name does not open and is read again from its signed
  history. Changes that were lost with it may have used up numbers.

Otherwise, a record that exists keeps its salt, or goes on without one. Queued
updates are sent as they were written, under the peer id they carry.

This page covers the dependency rule, what a device does when the server
refuses it under either rule, and what remains open. The rules and the
recovery are modeled in
[`PeerOwnership.tla`](../../formal/tla/document-sync/PeerOwnership.md).

## Dependencies

A Loro update depends on the operations outside it that its changes were made
on, and a reader that lacks one cannot import it. Before the server checked
dependencies, a member who had read a device's peer could commit an update on
its own peer that depends on the device's next counter. Its spans name only
its own peer, so ownership passed it. Every reader that lacked that operation
voided it, but the device held it unsent and accepted it. Its later updates
then built on the forged one, and every other reader voided each of them: the
device was silenced on the document without notice.

Now the server refuses an update whose declared dependencies are not
committed, and every reader voids at stage `loro_metadata` an update whose
payload depends on other operations than it declares. Loro reads the
dependencies it reports for a blob from the same encoded data its import
applies, so the comparison needs no trust in the blob's checksum, which anyone
can recompute. Every reader then judges a dependency against operations
committed before the update, so the device voids the forged update too.

An honest update depends on operations its writer holds: foreign ones it
pulled, which are committed, and its own, which are committed or carried by
an earlier update of the same request. If a server ever refuses an update for
an uncommitted dependency below what the device has seen committed, the device
sends the missing operations again under their own ids
([relaying lost operations](#billing-purge-recovery)).

## Rebasing onto a fresh peer

A device whose sync is refused with `document_sync_peer_owned` or
`document_sync_dependency_uncommitted` first compares each frontier the server
named with what it [knows is committed](#what-a-device-knows-is-committed) on
that peer. A frontier below that means the server's history went backwards,
and the device does not rebase
([billing purge recovery](#billing-purge-recovery)). Otherwise every
operation past a named frontier is one the device has not sent, and it
rebases.

For each refused peer it keeps the operations below the frontier the server
named and cuts the rest, then cuts every operation that depends on a cut
one. It writes the cut operations' net effect again under a fresh peer, on a
fork of what it kept, and replaces the record's queued updates with ordered
Loro update segments bounded by the sync request ceiling, carrying every fork
operation from where its unsent operations start: on each peer, the lowest of
its pending base and every queued update's start on that peer. Those updates
re-assert the refused peer's committed counters, which any writer may do, and
extend only the fresh peer, so the retry lands. Operations committed on a
refused peer stay under their ids in the fork whoever committed them, and
everything the fork writes again was unsent, so no reader sees an operation
twice.

The rebase never cuts what the device knows is committed (on a refused peer,
below the named frontier; on any other peer, what it has seen committed):
writing it again under the fresh peer would duplicate it for every reader. If
the cut would reach such an operation the rebase refuses
([`plan_peer_refusal_recovery`](../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs)),
and the pass records the refusal as a terminal failure. The server refuses an
update that depends on an uncommitted operation, and pull settlement closes
committed versions over accepted dependencies, so only a forged committed
operation gets there. A refusal that names no frontiers fails that operation;
the document's next sync draws the refusal with its frontiers and recovers, so
a retry builds on the result.

A document's fresh peer comes from a new random salt its record keeps
(`peer_salt`), so a reload writes on that peer and not the refused one. One
transaction replaces the record's history with the fork's full history, its
queue with the fork's update segments, and its void rows and preemption
notices with none, and moves the record to the next recovery generation, which
fences out every writer that read the old history. It writes nothing if the
record or its history moved past what the rebase read: another tab's queued
edit is merged into the fork before the cut, and one queued after that read
makes the device rebase again on its next refusal. Container metadata rebases
the same way, with its stored content as the fence, onto a random peer it
keeps in memory only. A reload derives the writer's own metadata peer again,
which the server still refuses, so the next write after a reload rebases
again, once per written container and session.

## What a device knows is committed

A device knows an operation is committed in one of two ways, and counts
whichever shows more on each peer, never past the document it holds.

**Outside the queue.** An operation enters a record from the server or from a
local write, and a local write stays queued until the server acknowledges it.
So everything the record holds below where its queue starts is committed: on
each peer, the lowest of its pending base and every queued update's start.

**On record.** The queue can also send committed operations again. A relay
and a republished history each queue a peer from counter
zero, and by its queue alone the device would then count nothing on that peer
as committed, read a frontier that fell as an ordinary one, and write
committed operations again on a fresh peer. So each record also keeps a
committed version (`documents.committed_version`,
`DocumentRecord.committedVersion`): per peer, the highest counter a sync
settlement showed the server to hold. No queued update lowers what it says.
Four writes raise it, and none of them lowers a counter on any peer:

- a pull served an update and the pass accepted it: the update's span and the
  causal closure of its verified dependencies (both direct
  `dependencyVersionVector` entries and transitive ancestors on the imported
  document). Because the server refuses any update that depends on an
  uncommitted operation, pulling a dependent update proves an earlier edit of
  this device was committed even if its own acknowledgement was lost before a
  billing purge;
- the server acknowledged an outgoing update: its span. A document create's
  seed counts the same way;
- a rebase or a relay is installed: what the device knew when it planned the
  recovery. The one update the install queues may start below operations that
  were known committed only for being outside the queue;
- a damaged folder name is replaced by its signed history: all of that history.
  It is not replaced if the history lacks anything that the version names.

The first two run in the transaction that settles the sync response, and the
others in the install's. No other write touches the column: an ordinary save, a
queue change, and a rotation leave it as it is, and it survives a reload.

A folder's create seed and a registration's first updates are committed by
their create and reach no settlement, so the record does not name them. They
are known for being outside the queue, and a relay records them before it
queues them again.

Three events change what the version describes:

- **A rebase** raises it and lowers nothing. The fork keeps every operation
  the device knows is committed, on the refused peers and on every other.
- **A discard** of local edits clears it. The record drops its history, and
  the operations it writes next may reuse counters that history held.
- **A remote reset** clears it. The device strips the record's server
  identity and queues its whole history as unsent, so none of it counts as
  committed on the replacement ([residuals](#residuals)).

## Billing purge recovery

After a personal-organization billing purge, the owner's recovery
([billing purge recovery](../developer/billing/billing-purge-recovery.md))
derives fresh deterministic container and document ids per replacement
organization. All recovering devices of the owner converge on those fresh ids
under one user identity without cross-user peer-ownership conflicts, while
re-invited non-owner members hydrate recreated folders as fresh shares under
the new ids instead of rebinding archived pre-purge local copies.

Because non-owner members never rebind pre-purge streams across a purge, they
never encounter a stale recreation on a peer another user owns, and write
liveness holds unconditionally without parking
([`PeerOwnership.tla`](../../formal/tla/document-sync/PeerOwnership.md)).

If a sync refusal ever names a frontier below what the device
[knows is committed](#what-a-device-knows-is-committed) on that peer, the
device never cuts committed history onto a fresh peer (which would duplicate
operations for readers that still hold the originals):

- **Relay (`document_sync_dependency_uncommitted`).** The device replaces its
  queue with ordered update segments bounded by the sync request ceiling,
  carrying every operation from the named frontier on each regressed peer
  together with what the queue already held, under the operations' own ids.
  The document, its history, its writer peer, and its recovery generation stay
  as they are; the same fenced transaction as a rebase's replaces the queue and
  raises the record's committed version. If the queue already starts at or
  below every regressed frontier (`nothing_to_relay`), the pass abandons
  quietly (`peer-relay-already-queued`) without recording a terminal failure
  row so the next pass sends the current queue.
- **Refusal (`document_sync_peer_owned`).** Because committed history cannot be
  re-written onto a fresh peer and another device owns the regressed peer,
  `planPeerRefusalRecovery` returns `nothing_to_cut` and leaves the refusal
  terminal without cutting or mutating local history.

Container metadata follows the same rules.

## Residuals

- **Single-document purges and reserved ids.** Only an organization's billing
  purge deletes an organization's remote rows, and it reserves the purged ids
  for the personal organization's owner
  ([reserved ids](../developer/billing/billing-purge-recovery.md#reserved-ids));
  a purge of one document is permanent (409 "Document was permanently purged").
  Because owner recovery derives fresh replacement ids per replacement
  organization, re-invited members never splice pre-purge streams onto
  recreated documents.
- **Dependencies on void spans.** The server judges a dependency against the
  committed frontier, which also counts the spans of updates every reader
  voided, since it cannot read a payload. Only a peer's owner raises that
  frontier once the peer is claimed.
- **Create seeds are known by the queue alone.** A folder's create seed and a
  registration's first updates are on no record
  ([what a device knows is committed](#what-a-device-knows-is-committed)). A
  queued update that sent them again from counter zero would make the device
  count them unsent, unless it is a relay, whose install records them. The
  SDK queues no other such update except a remote reset's, which clears the
  record anyway; a host that queues its own full history over them is not
  covered.
- **Overclaims on one's own peer.** The server cannot read a payload, so an
  owner may declare a span past the operations it carries. The counters below
  that frontier are committed, so any writer may then fill them first, and
  readers void the owner's later operations there. Only a dishonest or broken
  client overclaims, and the cost falls on its own peer.
- **Pre-purge billing-recovery peers are user-scoped.** Live peers belong to
  one signing device (`owner_user_id`, `owner_device_id`,
  `owner_key_fingerprint`), so a compromised sibling device of the same user
  cannot extend another device's live peer. During personal-organization
  billing-purge recovery, `clear_remote_sync_state` rotates each document's
  `peer_salt` (so all post-purge live edits use fresh device-owned peers) and
  tags pre-purge outbox republishes with `recoveryRepublish: true`, which
  claims unowned pre-purge peers under `owner_device_id = "user-recovery"`
  (authorized only for the personal owner of a purged organization's
  replacement). Existing device-owned peers are never overridden by
  `recoveryRepublish: true`; only those pre-purge peers remain user-scoped so
  three or more owner devices can converge partially seen pre-purge history
  without duplicating operations.
- **A copied browser profile.** Two copies hold the same seed, salts and
  history, so both go on under the same peer ids, and other devices void the
  later operations of one of them. Neither copy can notice it before it edits.
- **Operation references outside dependencies.** The rebase cuts by Loro
  dependencies. An operation that names another (a move or delete target)
  without depending on it is left to another track.

## Preemption notices

A device that is served a colliding update holds its own operations first, so
it voids the other writer's update instead. When that void reuses ids under
the peer id the device writes with, it records a notice in
`document_peer_preemptions` and reports once which writer (user and key
fingerprint) signed the update. A
forger that declares exactly the counters the device already holds is not
served to that device, because the device's frontier covers the declared
span, so the notice catches only a forgery the device is served. Under an
honest server a notice comes only from a non-owner re-asserting committed
counters with other operations, or from a residual above; under a dishonest
server it is the only signal. A rebase clears the document's notices and void
rows along with the history they were judged against.
