# Client Sync Ordering: Structural Phase

Part of [client sync ordering](../client-sync-ordering.md).

## Structural Phase

The `container-contents` lane owns local [container](../../glossary/access.md#container)
topology and container metadata state. A pass runs in this order:

1. Run verified local root and system-slot reconciliation (folding pre-auth
   roots and local system-folder copies — including copies already sitting
   directly under a kept account root — into verified server twins). Work that
   was written in the local folder follows without a question if only the user
   can read the twin. Otherwise it waits until the user agrees with the place.
2. Sync pending local container create intents (including verified adoption of
   hydrated or `409 container_manifest_already_exists` creates).
3. Sync pending local container move intents.
4. Replay pending document placement intents and promote local-only documents
   (all four steps execute inside the `LocalIntents` structural lane).
5. Recover a stale [root](../../glossary/access.md#root-container), prime
   document stores, and schedule container metadata document sync
   (`MetadataDocumentSync`, which executes in the subsequent document phase,
   four containers at a time). Hydrated containers whose metadata document has
   already been pulled with `0` remote updates (non-empty `snapshot_end_version`,
   unset `committed_version`) skip redundant `MetadataDocumentSync` re-enqueueing
   until a listing reports a higher `metadata_update_count`.

Container creates run before moves so an offline-created destination can exist
remotely before a later move targets it, and child creates, moves, placements,
document creates, and metadata syncs hold off while a folder's
`container.create` intent is still unsynced
(`has_unsynced_container_create_intent`). Moving or abandoning a folder whose
create is still unsynced (even after remote hydration) retargets that
`container.create` intent rather than racing it. Recoverable adoption-retry
cooldowns (`RetryWithBackoff`) and refused moves that are tried again
([row 38](../edge-cases/scenarios.md)) use a per-intent delayed wakeup with
anti-starvation priority: fresh intents always preempt expired retries, and a
cooling-down structural retry never bars document or attachment lanes. Document
placements replay in this phase because they may target containers created
locally in the same session, such as Trash. Moves run before document lanes so
document creates, document [Loro updates](../../glossary/content.md#loro-update),
and [blob](../../glossary/content.md#blob)
[attachment binds](../../glossary/content.md#attachment-binding) derive their
[writer projections](../../glossary/sync.md#writer-projection) from the latest
synced [container path](../../glossary/access.md#authorizing-container-path).

These intents wait in one durable local outbox, the `local_intents` table. Each
row belongs to a lane: `container.create`, `container.move`, or
`document.placement` (a document move or link, which coalesce into one intent
per document). A lane holds at most one intent per subject, so a container can
carry a create and a move at once. Every lane shares one replay contract: the
row id is a revision token rewritten on each enqueue or repair, settlement
compares the revision and `updated_at` before acting, and replay runs in
`created_at` order, with those that failed before last. A placement's extra link
targets live in `document_intent_link_targets`, keyed by that revision. Remote
reset deletes the scoped intents of every lane and re-queues creates for
surviving containers.
The principal mutation journal and organization provisioning attempts are not
lanes: they hold signed or serialized requests that must survive a reset, so
they keep their own tables.

When a move is accepted, the lane updates the local snapshot, requests document
sync for the domain, and requests a structural follow-up. Because that follow-up
is structural, it drains before the requested document lanes.

Removing a link [rotates](../../glossary/keys.md#rotate) the content key by
advancing `contentKeyEpoch` with a writer-signed `predecessorBridge` and
`sealedKeyring` over prior DEKs
([document rekey and write history](../document-rekey-and-audit-history.md)),
requiring no rotation baseline or full-history rebuild.

A failure that every change could meet, such as a `5xx`, backs off the whole
lane, so a server in trouble gets no more requests however much waits. The
failure can still belong to one folder, move, or new note. So the next try goes
to a change that has not failed yet, and those that have take turns
([`sync_failed_tries.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_failed_tries.rs)).
What is put into something new or moved still waits for it, because that is read
from the stored state and not from the order. The device keeps this in memory
only. The write queue shows the error and the time of the last try, and the
change stays "Queued", because nothing was refused. New notes that cannot go
out, such as those that wait for a payment, hold up no other note either,
however many there are.

One thing does depend on the order. Somebody can take a folder or a note out of
a folder and then have that one moved to where more people read. Sent the other
way round, these people would get both. So a folder is not moved while the
server still has something in it, or below it, that this device has moved out.
This follows from the stored moves, and from neither their order nor what
failed before (`sync_move_order.rs`, and `move_leavers.rs` for what is stored).
Notes are moved after all folders that can go, and so before a folder that is
kept back for them. A note that a listing hides in a folder does not count as
being in there, because the user does not see it when they move that folder.
The write queue names one of the things that a folder waits for in this way, and
how many more there are. It is the only list of waiting changes that asks for
this, because it takes a while to work out if many notes wait. If working it out
fails, the list still opens without those reasons and the SDK logs the error.

Two things keep no folder back. One is a move that is not tried again until the
user does something, or that waits for one like that: it was denied, needs
two-factor authentication or a payment, or its new place is one that the user
has to confirm. A move that the server refused and that is tried again after a
pause ([row 38](../edge-cases/scenarios.md)) does keep the folder back, until
it goes through or the user takes it back. The other is a circle: two folders
that exchange what is in them, and are then both moved, wait for each other.
The first of them that can go out opens it, and what it still has in it goes
along.

A new note is not covered if the answer to its creation was lost and it was
then moved. The server may have it in its first folder, and the device does not
know.

Remote container hydration is read/discovery work, not a sync lane. It can prime
local state and schedule the structural lane, but must not write document
content or blob attachment state. See [groups that sync
reads](../../developer/principals/current-principal-consumers.md#groups-that-sync-reads)
for what a pass reads of an
[organization](../../glossary/principals.md#organization). Document syncs
scheduled through document stores remain separate operations.

### Discovery watermark order

Each container or document change, including a removal, receives a publication
position as its database transaction commits. The four sources share a counter
because a page can mix live rows and removals, and root discovery crosses
organizations. Deferred triggers increment one counter row and hold its lock
through commit. A rollback also rolls back the counter increment.
Entity timestamps retain their original meaning. See the
[publication migration](../../../packages/api-shared/drizzle/0004_discovery_order.sql).

Each lane reads its live rows and tombstones in a single SQL statement, so
both come from the same snapshot. Each page orders by publication position and ID.
Existing clients already save and echo both watermark strings. The opaque ID
seals the position, row ID, and highest publication visible to the listing
with authenticated encryption bound to the user, lane and timestamp. A
database-owned key survives API deployments and server-secret rotations.
A saved legacy UUID cursor replays from the start in bounded pages on the new
API. The updated SDK retries from its durable cursor if the server changes
ordering mid-crawl or downgrades a saved publication cursor.
An access recheck sends its parent cursor. The API checks the counter and
reads permissions in one repeatable-read snapshot. A lagging replica leaves
the cursor unchanged. An unsuccessful probe marks the refresh incomplete and
retains the parent lane for the next request.
A repeated folder in one crawl is reapplied when its listing changes.
Parent lanes checkpoint applied pages. A reconnect crawl checkpoints a lane
after draining its continuation pages. Document lanes checkpoint after
applying the complete lane. Online transitions and acknowledged realtime
reconnects (`InitialAcknowledged`) also scan durable outbound queues
(`enqueue_durable_outbound_syncs`) so server-backed documents with queued
history updates or pending attachments resume without waiting for another
session install. After a restart, each resumes from its last durable
checkpoint, replaying any intervening pages.
Postgres and PGlite install the same schema. The SQLite client stores the
cursor verbatim. See [API database support](../../developer/api/api-persistence.md#database).

A publication-ordered subtree removal checks access to cached descendants
with bounded document-lane reads. It also checks a leaf whose cached timestamp
is later than its removal. A denial or absence can remove a row only when
it still matches the pre-request snapshot, preserving readable descendants.
Before a confirmed removal commits, SQLite checks the held metadata content
and signed head inside the deletion transaction. It also checks that the
folder’s separately verified placement still matches the checkpoint held
before the access request.
An inconclusive read leaves the page retryable. When a live folder's entity
clock moves backwards, hydration verifies the current signed placement and
requires the listed manifest hash and rechecks the signed checkpoint inside
its local transaction. A folder moved back into a readable path carries a hint
to check its cached descendants when its earlier revocation row survives.
The SDK records the reconciled revocation ID. Removing a child that moved
while the folder was inaccessible requires its own access check. Direct and
group regrants already prune their earlier revocations.
Listings omit older revocations when that path already grants access.
The SDK skips restored-folder reconciliation while its organization is paused.
Publication-ordered document lanes that cover both a live placement and its
unlink observed different snapshots. The SDK retries those lanes from their
last saved cursors before applying any rows. A removal on the retried lane
reaches the signed-head check for locally held placements. Pending discovery
retains this requirement across process restarts. Earlier clients can resume
new cursors. On upgrade, the SDK replays older lanes to consume previously
checkpointed restored-folder hints and document unlinks.

An explicit full refresh requests a lane from the beginning, discarding its
saved cursor for that request. A replica can therefore return a previously
valid removal after a faster replica has already supplied a restored leaf.
If the restored leaf has an older entity timestamp, the device can remove its
local copy until a later delta reaches the restoration publication.

Separate document crawls may still overlap locally. The SQLite generation
tracks trust resets. A crawl already holding an earlier verified placement,
or receiving its earlier listing after a separately checkpointed unlink,
can finish later and restore the old projection.

Deploy the database migrations before the API. Migration
[`0004`](../../../packages/api-shared/drizzle/0004_discovery_order.sql) adds the
publication positions and their triggers, and
[`0005`](../../../packages/api-shared/drizzle/0005_publish_discovery_order.sql)
gives rows committed before it their historical positions and builds the five
indexes. Both run in the migration transaction and take their table locks
without waiting, so `migrate` fails while a writer holds one and can be run
again.
Rotate the [discovery key after a database restore](../../developer/api/api-persistence.md#restored-discovery-cursors).
Drain the old API fleet before relying on opaque cursors across consecutive
pages. Alternating old and new servers can restart a multi-page crawl until
the old instances drain. The SDK can arrive before or after the API. A
device running the older SDK benefits from commit-ordered paging when the
API updates, and receives the backwards-clock application fixes when its SDK
updates.

### Container metadata under lost hints

A clean container metadata document skips its read. A pass reads it only when it
has outgoing edits, a pull continuation, or a needs-sync signal, and [realtime
hints](../../developer/api/realtime-hints.md) are that signal. Hints are lossy.
One
sent while this client is offline or closed never arrives, and neither does one
sent before it subscribes, such as another device of the same identity editing a
folder this device has just created or registered. Without recovery such an edit
would stay unread until a later hint or local edit named the same document.

Each container in a listing carries `metadataUpdateCount`: how many updates
the server holds for its metadata document. Updates are deleted only with their
whole document, so the count grows exactly when the document gains an update,
independent of any clock. Recovery compares it with what the client processed:

- Owing a read. Every completed pull saves its
  [processed cursor](../advisory-op-spans.md#the-processed-cursor) with
  `pullPage.throughUpdateCount`, the updates through the pull's bound. A held
  container listed with more updates than the cursor the client may still
  send counts owes one forced read; a count of 0 never does. A void update
  counts as processed, since the pull that judged it counted it. A committed
  seed saves its cursor too. Without one, any update owes one read.
- Durability. Hydration queues the forced read in memory and then writes it to
  `container_metadata_revalidations`, before the lane watermark advances past
  the row. A store's first sync pass requeues what a previous run still owed,
  and an owed read alone schedules that pass at startup.
- Settling. A completed sync pulls every update the client lacks, so it settles
  the debt, unless a newer signal queued the document while the read was in
  flight. Each request keeps the larger count a listing advertised, and a read
  settles it only once the cursor its pull saved counts as many; a replica
  lagging the listing can answer without the edit, and the debt then waits for
  a later pass. Each request also carries a revision, and a read settles only
  the one it saw before it began, so a newer request from another tab
  survives. A pass that resumes an earlier paginated pull reads only up to
  that pull's upper bound, and a superseded result discarded what it pulled;
  neither settles, and each hands the read to a fresh pass.
- Coverage. A metadata write advances its container's publication position.
  The next delta listing of its lane returns the row. Every acknowledged
  connection re-lists the root lane and every held lane from their
  watermarks, including the first one after a restart or after the store
  opened, so either recovers a lost metadata hint.
- No-brick. The forced read uses the stored commit position as its floor, as
  a hint-forced read does, and never waits on another device.

Ordinary documents carry [the same debt](../document-listing-coverage.md).

### Container clock discipline

Each row in the local `containers` table keeps `local_updated_at` alongside
`server_updated_at`. The write queue's fallback branch
([`intents.rs`](../../../packages/core/crates/tearleads-client/src/repos/intents/intents.rs))
treats `local_updated_at > server_updated_at` as an uncovered pending container
update when no queued row in `document_history_updates` or `local_intents`
already covers the container. Because the structural lane drives work strictly
from `local_intents`, `document_history_updates`, and owed metadata
revalidations — never from timestamp drift — every persistence path obeys two
rules inside its SQLite transaction
([`containers.rs`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs)):

- **Server acknowledgements reconcile against live queued work.** Share,
  duplicate-share, create settlement, move settlement, and remote hydration all
  carry `serverTimestamps`. Settlement clears any settled `container.create` or
  `container.move` intent (and any accepted metadata updates) before resolving
  `local_updated_at`. If neither `document_history_updates` nor `local_intents`
  still holds pending work for the container, `local_updated_at` resolves to
  the acknowledged `server_updated_at` — never the post-response client wall
  clock or a stale pre-transaction scan. If pending local work survives and
  `local_updated_at` is already newer than `server_updated_at`, that local edit
  clock is preserved.
- **Metadata-only, conflict, and abandon settlements never invent a server
  clock.** A metadata sync pass supplies no container `server_updated_at`, so
  it preserves `local_updated_at` while work remains and clamps
  `local_updated_at` back to `server_updated_at` once the last pending local
  work clears (including on CAS-conflict settlement, create adoption, and
  structurally refused move abandonment).

The bounded interleavings are checked by
[`ContainerClockDiscipline`](../../../formal/tla/local-trust/authoring/ContainerClockDiscipline.md).
