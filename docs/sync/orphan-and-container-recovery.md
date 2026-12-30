# Orphan and Container Recovery

How the client and server preserve and recover orphaned
[documents](../glossary/content.md#document), tombstoned
[containers](../glossary/access.md#container), dormant retained container
metadata, damaged folder names, and documents racing deletion. This document
expands the recovery paths referenced from [edge cases](./edge-cases.md) (rows 3,
4, and 21). For crash recovery across multi-request sync flows see
[interruption safety](./interruption-safety.md).

## Orphaned documents and Explorer Recovery

Explorer exposes orphaned documents in a read-only **Recovery** collection
scoped to the active [organization](../glossary/principals.md#organization):

- **Last-link orphans** ([edge cases row 3](./edge-cases/scenarios.md#edge-cases)):
  documents whose `container_id` is `NULL` with no surviving link in
  `document_container_projection`, whether detached by a container tombstone
  cascade or created locally before receiving a first container.
- **Tombstone-held placements**: documents that an unsigned listing says have
  left every folder they were in. Each `document_container_projection` link is
  hidden by a `container_document_tombstone_holds` entry and stays intact, and
  the primary `container_id` is `NULL`, until the
  [signed head](../developer/client-sdk/document-links.md#a-document-that-a-listing-says-is-gone)
  decides.
- **Retained and orphaned folders**: the Recovery collection also surfaces
  dormant retained folder metadata (below), folders with pending or blocked
  moves to absent parents, and local orphan folders.

- **Remotely purged copies with unsynced offline edits**: when a
  cryptographically verified remote purge arrives for a document holding
  unsynced local updates, pending attachments, or a deferred tail, the client
  atomically pins `document_purge_checkpoints`, drops container links and
  placement intents, detaches the document read-only into Recovery with
  `sync_failure_code = "remotely_purged"`, and skips future remote sync passes
  against that purged id. Clean cached copies with zero unsynced work still
  wipe immediately on verified purge.
- **Local sync notices**: device-local `local_sync_notices` rows record
  automatic actions that leave no queued write behind (such as reverting a
  queued container move that hit `path_too_deep` or
  `carried_rekey_limit_reached`) until dismissed. A [saved group
  change](../developer/principals/principal-policy-outcomes.md#durable-principal-requests)
  that turned out not to have been made leaves one as well.
- **Folders that a key change left out**: when a group gets a new key and the
  server [shows](../keying-design/signed-container-deletion.md) that a folder
  shared with it was deleted, `folders_left_out` remembers that folder. One
  notice per organization names them until it is dismissed. Documents and
  unsent changes in such a folder stay as they are. The table also keeps the
  name of a folder that the server lists as deleted, in case a later key change
  leaves it out. Such a name is in no notice, and it goes when the user logs
  out, with a remote reset, or with a key change after which no group has a
  grant to the folder.

Classification is projection-based over non-hidden document kinds. Explorer
listings also require a hydrated document projection, so unhydrated remote
shells stay hidden from the Recovery UI even while they are primed for sync.

Users can open a preserved document from Recovery, move recoverable documents
into a writable container, salvage any readable copy into a writable folder
(`copyDocumentToContainer`), cancel blocked or partially applied document/folder
moves (`cancelDocumentMove`, `cancelContainerMove`), or explicitly discard an
orphaned, local-only, or blocked local folder copy (`discardOrphanedDocument`,
`discardLocalOnlyDocument`, `discardBlockedContainerCreate`). The collection
itself is read-only: it rejects child container creates, structured document
creates, uploads, folder header mutations, and being chosen as a move or link
target. Queued edits remain visible in Explorer's **Outgoing** write queue, and
startup/loaded-root priming routes orphans with a null container scope so their
own sync passes resolve them against the server.

When callers pass `accessibleOrganizationIds` to Recovery queries
(`getRecoverySummary`, `hasOrphanedDocuments`, `listContainerItemWindow`,
`listRecoveryFolders`, `listRecoveryFolderMoveIds`), orphans and retained
folders attributed to a detached organization (not in
`accessibleOrganizationIds`, such as after whole-organization revocation) also
surface in Recovery instead of remaining hidden. Unattributed
[device-first](../developer/client-sdk/device-first.md) rows appear in the
active scope, matching priming, and adopt that organization when created
remotely.

Dangling non-null projections — where a document still points at a container id
whose local container row is missing, such as a cold-cache sign-in whose session
root points at a deleted pre-auth device-first root — do not belong to orphan
priming. They are handled by stale-session-root recovery
([`reconcile_local_root_container`](../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs)),
which verifies the session-acknowledged remote root in the default organization,
durably reassigns documents from the stale root id to that remote root, and
adopts it in live session state.

## Container tombstone recovery and observation-generation fences

Access restoration prunes stale `access_revoked` container sync tombstones
server-side
([`pruneRegainedAccessTombstones`](../../packages/api/src/workflows/regainedAccessTombstones.ts)),
which is wired into the
[principal-policy](../glossary/principals.md#principal-policy-state) transition
(`putPrincipalPolicy`) and `container.grant` mutation flows. Restores that
advance no container timestamp — such as group re-adds or policy changes — can
therefore relist the container on the next lane pull. `deleted` tombstones are
never pruned, rows for containers the user did not regain stay intact for
clients that have not yet synced the loss, and deletion re-asserts
`reason = "access_revoked"` and the exact `updatedAt` so a concurrent revoke or
delete wins.

On the client, every container removed by a discovery cascade is recorded in
`container_hydration_tombstones` as a durable
[observation-generation fence](../../formal/tla/container-keying/ContainerTombstoneRecovery.md)
(`generation = generation + 1, cleared = false`). The unsigned tombstone reason
and clock can never permanently bar a valid live container, and no listing lifts
the fence. A listing that names a fenced container stores a row in
`container_restorations` with the removal it came after
([`owe_listed_container`](../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_fence.rs)).
The listing's position moves on, because the row remembers the container.

The lane `struct:restorations`
([`ContainerRestorationStep`](../../packages/core/crates/tearleads-engine/src/sync/crawl/step_container_restore.rs))
then reads the signed state of up to 32 such containers in one request. A
container comes back only if that state gives this user access, directly or
through a group, is not older than the one this device verified before, and
names the same organization and parent as the listing. Each group that the
container is shared with is read again first, even if a copy is stored, since
nobody signs a container again when somebody joins or leaves a group. Only a
group state read in the same run gives access. If the container was removed
again in the meantime, its `generation` no longer matches and it stays hidden.

The answer is taken apart, and each container is verified from its own part of
it, so one that the server refuses, leaves out, or serves with a broken
signature keeps none of the others hidden. Each container gets its own answer:

- **Shown:** the fence is lifted, and the lanes below the container are read from
  the beginning, which brings its children back. A document that this device kept
  returns once
  [its signed head names the container](../developer/client-sdk/document-links.md#what-a-folder-listing-can-change).
  Its name and icon are read from the name document that the removal left on this
  device. A newer one that the listing counts is stored as owed and follows.
- **Refused** (`403`, `404`, or a state without access): the row goes.
- **Not verified** (`409`, no word about the container, a state that does not
  hold, or no access while the server refuses one of its groups): tried five
  times per session, and once more for each new listing. Containers that were
  tried less often come first. A refused group takes away only what that group
  gives.
- **Overtaken** (another operation of this device verified a newer state while
  the answer was on its way): asked for once more in the same run. If that answer
  is overtaken too, the row stays for the next run, with no try used up and no
  incident recorded.
- **Not answered** (offline, `5xx` or `429` for the whole request, a group policy
  that cannot be read now): the row stays for the next run and no incident is
  recorded. A run asks for such a group or signer once, and every container that
  needs it waits.

A run that the server answered without showing any container doubles the pause
before the next one, from 2 seconds up to 60, however many listings arrive.

A container that left an organization never comes back in it. When a purged
organization is recovered into a new one, the device records in
`superseded_container_bindings` which containers left the old one, and the old
organization itself, so that a container it did not hold at that moment counts
too. A listing by the old organization can still name such a container. That
row is dropped before anything reads the page, so it shows nothing, costs no
further request, and changes nothing about the container in its new
organization. Its signed state is not asked for: the state from before the
container left is still validly signed, and would agree with the row. A server
that sends such a state all the same, for example for the old root container at
sign-in, is refused, and the device records an incident. The new organization
can list the container as usual.

A listing can be on its way while one of its containers is removed. The web host
notes how many removals it knew when it asked, and asks for such a page again, at
most three times per crawl. After that the crawl goes on without the removed
container: the others are shown, nothing is noted about that one, and the
listing's stored position stays in front of the page, so that the next crawl
reads it again.

## Dormant retained container metadata

Before a discovery cascade deletes a remote-backed container row, the client
records its organization attribution in `dormant_container_metadata` whenever
the container holds local work: queued `container-metadata` updates, pending
container create intents, pending or blocked container move intents, or document
placement/link-target intents referencing the container. Clean synced metadata
is disposable; a `sync_failure_message` alone without queued updates or intents
does not retain metadata.

Ordinary root and membership crawls restore relisted folders automatically and
clear their dormant markers on commit (`struct:restorations`). The repository
layer ([`dormant_metadata.rs`](../../packages/core/crates/tearleads-client/src/repos/dormant_metadata.rs))
also tracks per-organization sweep attempt state (`generation`, `attempt_count`,
`last_attempted_at`) with compare-and-swap claims; wiring a dedicated
`dormant_metadata_sweep_requests` retry loop into the Rust runtime is tracked
in [#4687](https://github.com/a2f0/tearleads/issues/4687). Unmatched metadata
stays dormant: absence and unsigned 404s never authorize erasing queued edits
or structural intents.

Explorer Recovery exposes retained folder copies for explicit user discard.
Discard recomputes a revision fingerprint over the dormant, metadata, create,
move, link, and target rows and asserts the container has not been rehydrated
inside an immediate serialized transaction, refusing the discard if concurrent
work or rehydration occurred. Rebuild Sync State (a toolbar action while
Explorer's Sync Lanes view is open) runs Explorer's Refresh and then syncs every
document the device lists. Refresh alone runs a reconnect's catch-up, and reads
only the documents that its listings owe.

## Damaged folder names

The stored copy of a folder's name can become unreadable: its checkpoint, a
settled update, or a change that waits to be sent no longer decodes. The server
still has the whole signed history, so the next sync of the name recovers by
itself ([`step_doc_damaged_name.rs`](../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_damaged_name.rs)):

1. It reads the history from the beginning instead of only what is new, and
   checks the signature and the write access of every update. This takes as many
   requests as the usual read while the history fits on one page.
2. After the last page, one transaction replaces the checkpoint and the settled
   updates. The record gets a [new peer id](./peer-ownership.md).
3. A waiting change that still opens is kept and sent as it was written. If one
   does not, the name and the icon that the folder shows are written again.

Only the error that the stored copy does not open starts this. A refused
request, a missing key or an error of the database is returned as it is, also if
the copy is damaged. The document must be the one that the folder's signed head
names, both before the read and after it.

Nothing is replaced if the read fails, if the server serves no update, if the
read stops early before reaching the end of the history (past the 20,000-update
cap, on a repeated cursor, or on consecutive empty pages), or if the history
lacks something that the server had confirmed before. The sync then fails and
is tried again. An update is put off when a page holds changes that cannot be
imported, and building the history anew after them takes more than 32 MiB. The
page is then requested again for the rest.

Until the sync has run, a rename, a new icon or a new primary document is
refused. The refusal asks for the sync, and the SDK steps sync after a refused
edit too, so it runs at once and the user can repeat the change. A damaged note
is never replaced, because it may hold text that only this device has.

## Deletion resurrect races and orphan cleanup

A document persist that expected to update an existing row re-checks canonical
row existence inside its claimed serialized SQL mutation and refuses when
another subsystem deleted the document while the write was queued. The refusal
retires the in-memory document store and repeats document teardown
(`deleteDocumentSideRowsIfAbsent`) to remove side writes that queued after
deletion.

### Attachment files that nothing uses

The device deletes an attachment file only if its name is in the queue
`document_orphan_blob_reclaims`
([`unused_files.rs`](../../packages/core/crates/tearleads-client/src/repos/unused_files.rs)).
It never searches the store, because some files have no row although they are
needed. Two things put a file in the queue:

- Sync deletes the local copy of a document: somebody purged it, alone or with
  its folder, or it was the duplicate of another copy. A purge by the user counts
  too. This queues the files that were downloaded for the document
  (`blob-<blob id>`), in the same transaction, unless another row names them.
- An edit attaches a file. It brings the bytes, and the engine stores them as
  `blob-local-<sha256>` right before it applies the edit
  ([`proto_session_files.rs`](../../packages/core/crates/tearleads-runtime/src/documents/proto_session_files.rs)).
  If the document does not take the edit, nothing would ever name the file.

Writing any row that names a file takes it out of the queue in the same
transaction, and so does [recovering](./attachment-retention.md) an old file. So
a file that was attached once is not deleted by this when it is replaced or
removed, or when its upload is given up: the history of its document can restore
it, and the device can hold the only copy.

The engine goes through the queue
([`sync_unused_files.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_unused_files.rs))
eight files at a time, only while no request is in flight, and not in the first
five minutes of a session. The file of an edit that an open document has not saved
yet stays. Before each
deletion the engine reads the rows again: a file that one names leaves the queue
and stays. A file leaves the queue only once its bytes are gone, so a failed
deletion is tried again in a later round.

These files stay on the device until log-out:

- Files that were in the queue when a [backup](../backup-and-restore.md) was
  restored. The restore empties the queue, because the history of a restored note
  can need them.
- Files that were attached or recovered on this device
  (`blob-local-<sha256>`), when somebody else purges their document or its
  duplicate is adopted. The history of any document with the same file finds it
  by that name, without a row.
- Files that were replaced before their upload, and files whose upload was given
  up or dropped by Rebuild Sync State.
- Files of a folder's documents, when the user deletes the folder. The rows of the
  synced documents stay, and still name the files.
- With the [command line](../../packages/core/crates/tearleads-cli/README.md), all
  queued files. It does not go through the queue.

Remote deletion also invalidates the store's `localWriteGeneration` inside the
serialized mutation (and [discard](./edge-cases/scenarios.md#edge-cases) bumps
it before
draining the write chain); direct delete and container-purge paths rely on
the resurrect guard
([`session_persist.rs`](../../packages/core/crates/tearleads-engine/src/editing/session_persist.rs))
to retire an open store on its next write.
