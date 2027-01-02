# Device-First Architecture

Part of [device-first reads, writes, and background reconciliation](../device-first.md).

## Design: two layers in `client-sdk`

Both layers call data-layer functions from SDK services, never from React
effects.

### Layer A — `LocalProjectionView`

Modules:
[`app/src/stores/device-first/engineLocalProjectionView.ts`](../../../../packages/app/src/stores/device-first/engineLocalProjectionView.ts)
and
[`tearleads-viewmodels/src/slices/explorer.rs`](../../../../packages/core/crates/tearleads-viewmodels/src/slices/explorer.rs),
exposed to hosts through
[`client/deviceFirst/index.ts`](../../../../packages/client-sdk/src/client/deviceFirst/index.ts).

Owns the device-first, synchronously-readable view of a domain scope: the merge
of the container-contents store snapshot (tree) and document summaries.
Holding document summaries in an SDK store lets the SDK guarantee an instant
document list instead of each mini-app re-deriving it.

Snapshot shape (subscribable, immutable):

```ts
interface LocalProjectionSnapshot {
  ready: boolean;                       // local hydration done — never gated on auth/net
  containers: ReadonlyArray<ContainerNode>;
  documentFolders?: ReadonlyMap<string | null, DocumentFolderFingerprints>;
  documentSummariesByContainerId: ReadonlyMap<string, ReadonlyArray<DocumentSummary>>;
}
```

Every container that holds documents has fingerprints in `documentFolders`,
and only the few containers that were active last have rows in
`documentSummariesByContainerId`. A consumer compares the fingerprint it needs
and never lists documents to find out:

| Fingerprint | Changes when |
| --- | --- |
| `members` | a document enters or leaves the container |
| `identities` | also when one gets its remote ID or another place of its own |

They are made of IDs alone, because the engine computes them after every change.
The view calls its listeners after every change too, also one that moved none of
these. Explorer then reads its item windows and Recovery again, and Notes asks its
own list for what changed.

A container without rows can still hold documents.

A list that shows every document of a kind, such as Notes, holds its rows in
[`createEngineDocumentList`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentList.ts).
Each document belongs to one shard for good, so the list compares a fingerprint
for each shard and reads again only the shards that changed. A caller of
`listEngineAllDocuments` gets every matching document unless it states a limit.

Hydration and key methods:

- Hydration completes once the database is ready and the container store has
  loaded the local tree
  ([`containers.rs`](../../../../packages/core/crates/tearleads-client/src/repos/containers.rs));
  the active container's summaries then load from the local projection
  ([`commands_queries.rs`](../../../../packages/core/crates/tearleads-runtime/src/queries/commands_queries.rs)).
  Auth plays no part.
- `getSnapshot()` / `subscribe(listener)` — React-free external store contract.
- A remote result reaches the view through SQLite: Layer B stores it, the engine
  reports the change, and the view reads what changed. It reads in one pass at a
  time, and a change during a pass asks for one more.
- `updateRuntime(runtime)` — on `dbStatus` loss, or a new executor or domain
  scope, resets the projection (storage is gone or replaced). A regained sync
  prerequisite (auth, connectivity, or key pair) does **not** reset; it signals
  Layer B to reconcile in place.

### Layer B — `ReconciliationService`

Modules:
[`tearleads-client/src/sync/reconciliation.rs`](../../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs)
and
[`tearleads-engine/src/sync/transport/coordinator.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs)
([`coordinator_lanes.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs),
[`coordinator_step.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_step.rs),
and [`realtime.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime.rs)).

The sole owner of remote reconciliation. `SyncEngine` schedules prioritized
lanes (`Structural < Document < Blob`) with offline tolerance and exponential
backoff; the UI awaits nothing it does. Structural container hydration and
metadata settle ahead of document content sync and attachment transfers.

```ts
interface ReconciliationService {
  start(): void;                         // idempotent; wires coordinator + triggers
  setActiveContainer(containerId: string | null): void;  // re-prioritize
  enqueueContainer(containerId, priority: "active" | "idle", force?, documentId?): void;
  enqueueIdleBackfill(): void;           // known-container catch-up
  resumeOwedDiscovery(): void;           // lanes an earlier boot left owed
  resetDiscovered(): void;               // re-arm after reconnect/relogin
  reconcileRootContainersNow(o?: RefreshRequestOptions): Promise<void>;
  reconcileNow(o?: RefreshRequestOptions): Promise<void>;  // "Rebuild Sync State"
  catchUpNow(o?: RefreshRequestOptions): Promise<void>;    // Explorer "Refresh"
  reconcileAcknowledgedConnection(): Promise<void>;  // catch-up after an ack
  stop(): void;
}
// { freshListing?: boolean; signal?: AbortSignal }
```

A refresh request with a `signal` withdraws when it aborts: its promise rejects
at once. The refresh is shared, so it stops only after every caller has
withdrawn, and then only at a safe boundary: before the document sweep, or
between sweep batches. The batch in flight finishes, the store's tree crawl
runs on, and containers the sweep never reached keep their queued and forced
work. The sweep marked them discovered up front, which made the background
lane drop their queued entries and suppressed opening one, so a stop releases
those marks and queues the containers again, the active one first. A caller
without a signal, such as the reconnect catch-up, keeps the refresh running.

Work items and the functions that perform them:

| Work item | Implementation |
| --- | --- |
| container hydration | [`containers.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers.rs) / [`containers_root_crawl.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_root_crawl.rs) |
| document discovery | [`containers_docs.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs) (batched, per-container) |
| metadata sync | [`executor_doc.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc.rs) / [`container_metadata_ops.rs`](../../../../packages/core/crates/tearleads-engine/src/editing/container_metadata_ops.rs) |
| writer projection | [`projections_verify.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/proj/projections_verify.rs) (on document sync) |

Scheduling policy (active-first, then idle backfill):

1. On local hydration, enqueue the active container at active priority, and
   every [owed document lane](#owed-document-lanes) at idle priority unless
   an acknowledged connection's catch-up will list it. On auth-gain /
   online-regain, also reset the session suppression set and, once the
   connect attempt in flight settles, enqueue all other known containers at
   idle priority, behind any catch-up an acknowledgement owes.
2. The active container reconciles first (background, post-paint). Layer A
   reads its results from SQLite and patches the list in place with no re-blank.
3. Idle priority drains as the coordinator goes quiet
   (`coordinator.waitForIdle` boundary), so the active view freshens first and
   siblings catch up without a thundering herd.
4. A cold recovery can finish remote tree hydration after its first backfill was
   scheduled. Newly remote-backed container ids re-arm idle backfill so
   recovered Contacts/Trash and [organization](../../../glossary/principals.md#organization)
   metadata are not skipped.
5. WS `document_update_created` and `document_mutation_created` hints enqueue
   their affected containers at active priority. Structural link/unlink hints
   always re-list both the previous and current container lanes, while purge
   hints re-list every lane that owns the committed tombstone. [Attachment
   bind/detach](../../../glossary/content.md#attachment-binding) hints revalidate
   every currently linked lane. These publications are best-effort after commit:
   a broker failure never changes the successful HTTP mutation result, and later
   HTTP reconciliation remains authoritative.

#### Owed document lanes

Discovery spans network round trips: each reconciler run lists up to four
lanes in one batched request, then the lanes verify and apply one at a time.
A reload can land anywhere in that, and a start with a cached tree raises no
hint for a lane the tree already holds, so a lane cut short must say so
durably. Its `container_documents` row
in `container_sync_watermarks` does
([`containers_docs.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_docs.rs),
[`watermarks.rs`](../../../../packages/core/crates/tearleads-client/src/repos/watermarks.rs)):

| Durable evidence | Lane state |
| --- | --- |
| No row, or a row without `checked_at` | owed |
| A request in `document_lane_revalidations` | owed |
| `checked_at` set and no request | settled |

An applied listing that had to leave no document out settles its lane: it sets
`checked_at` in the statement that stores the cursor, so a reload never leaves
one without the other. An access change or a remote reset deletes the row. A
listing that names a document this device has yet to create or move keeps the
cursor and records a request, so the lane stays owed until that is sent. A tree
listing that is served the container's row requests a listing of its lane; the
listing that read the request before it was sent settles it
([which lanes a catch-up lists](../../../sync/document-listing-coverage.md#which-lanes-a-catch-up-lists)).

The catch-up after an acknowledged connection lists every owed lane, but a
start may never get one: realtime can be down while HTTP works. So owed
discovery resumption
([`reconciliation.rs`](../../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs),
`OwedDiscoveryResumeState`) decides at hydration:
with no connect attempt pending it raises `owed-discovery`, and while an attempt
is pending it waits so an acknowledgement leaves the lanes to its catch-up
while an attempt ending without one raises `owed-discovery`. On
`owed-discovery`, the reconciler runs a watermarked tree crawl
(`crawlTreeForCatchUp`) so settled folders whose server row moved record
`document_lane_revalidations` requests, then lists only the owed lanes (falling
back to every known lane if the crawl cannot vouch for the rest) and asks open
stores to pull owed reads. `UnacknowledgedCatchUpState`
([`reconciliation.rs`](../../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs))
models periodic watermarked catch-up sweeps (default 60s) while online and
authenticated without an acknowledged connection without letting flapping
reconnect attempts reset the timer, driven by
[`UnacknowledgedCatchUpDriver`](../../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_unacknowledged_catch_up.rs)
on `WasmSyncRuntime`'s wakeup scheduler. Quiet settled folders cost zero
document-lane listings;
[`reconciliation.rs`](../../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs)
unit tests cover `OwedDiscoveryResumeState` and `UnacknowledgedCatchUpState`.

#### Document content pull policy

The reconciliation service owns discovery scheduling; registered document stores
own encrypted content sync and attachment hydration. Hint-driven reconciliation
passes `force` and `documentId` to the content puller, and hints merge their
targets into one trailing pass that revalidates only the named registered
stores. Rebuild Sync State (`reconcileNow`) clears saved principal policy and history
caches (preserving checkpoints) as part of Refresh and then syncs every
document the device lists, open or not. The catch-up after an
acknowledged connection (`reconcileAcknowledgedConnection`), and Explorer's
Refresh (`catchUpNow`), list the owed lanes and force nothing: a listed
document the device's processed cursor does not cover is owed a read
([document listing coverage](../../../sync/document-listing-coverage.md)).
Discovery itself does not open documents.

The device-first scope opens them instead, in the background, whatever the host
is showing. The sync coordinator
([`coordinator.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs)),
started and stopped with the scope's reconciler, schedules discovered remote
documents for background pulls. Opening a store pulls a document the device has
not pulled yet, and a registered store is what a listing's owed read and later
hints revalidate. Each published list is opened once; the projection swaps a
container's list when its documents change, so only new lists are new work. The
primer runs only while the scope can sync (database ready, authenticated,
online), so local-only mode and an offline device open nothing, and it batches a
burst of projection changes into one pass.
It honors [organization sync
pauses](../../../principals/organization-memberships.md#pausing-sync): a container
whose organization is paused is skipped and left unmarked, so resuming opens it,
and while the pause set cannot be read nothing is opened. Pausing does not close
stores already open; their pulls are held as usual.

A launch lists only the lanes whose containers moved or that an earlier launch
left owed, and
[no longer lists every lane once](../../../sync/document-listing-coverage.md).

Two bounded probes close gaps that container discovery cannot observe:

- opening a persisted remote document arms an initialization probe, unless a
  listing covers it. Websocket invalidations live only in process memory, so a
  clean cached snapshot cannot prove that no peer committed an update before
  restart; a covered document leaves that proof to its lane's listing;
- an already-open remote document that no listing covers arms a reconnect
  probe when it observes a newer server-events connection generation. The
  generation advances only after
  a ready local tree sends its authoritative container-interest declaration and
  the server acknowledges installing it in the live router. It therefore
  survives coalesced connection notifications and retained stores that missed
  the intermediate disconnect, while ordering the probe after interest
  restoration rather than raw socket open.

A socket opens with no server-side container interest, and the server keeps no
copy of a closed socket's set. The client waits while the local container tree
is `ready=false`; its placeholder empty node list is never declared.
`known_containers_ack` follows installation of the authorized subset and also
acknowledges denied stale IDs so reconnect reconciliation can run.

Both probes use normal document sync: verified [Loro
updates](../../../glossary/content.md#loro-update) are projected before attachments
and [blob](../../../glossary/content.md#blob) bytes hydrate. A coded
`document_not_found` fetches a [signed purge
proof](../../../sync/document-purge-verification.md); the SDK verifies it before
local destruction. Proofs include signed history for recorded document readers;
others receive a terminal snapshot. Deletion needs the organization that this device
knows, an exact pin or signed transitions from a pin or genesis, and a pinned
root folder on its path. A later container pin [fails
closed](../../../glossary/access.md#fail-closed), since its order relative to the
purge is unsigned, unless one read of that folder shows every folder in the same
place and the signer still an admin. Missing history without a local pin defers
deletion without an incident, and a proof that contradicts a pin is one; bare 404s
remain non-destructive, and 403s keep normal parking
behavior. The same coded-404 path completes a purge whose successful POST
response was lost. Beyond those probes, the scope's discovered-document primer
(above) opens each discovered document, so ordinary documents are not left lazy
while the scope can sync and their organization is not paused.

Remote document discovery requires a current metadata document for every
container. Local-first [roots](../../../glossary/access.md#root-container), regular
folders, and system slots are never sent to the document listing before their
remote create commits; the document lane rechecks this after structural
hydration because a queued pre-auth root can be replaced in the meantime. When
the same local id becomes remote-backed, tree growth re-arms it even if it is
still the active container.

Own remote-backed system containers and foreign organization metadata visible
through `read`/`admin` membership are included in automatic sweeps; local-only
slots and write-only foreign system shares are excluded.
Discovered system document bodies are pulled eagerly once per remote version
because Contacts and organization-profile projections may have no document
window that would open them lazily. The reconciler retains only the latest
observed version per container/document pair, so historical `updatedAt` values
do not accumulate for its lifetime. Rebuild Sync State can retry the same
version after a failed pull.

A refresh settles after its folder listing and the names of the listed folders,
which it waits for at most 2.5 seconds. It does not wait for the document
listings and reads it asks for. When the folder listing fails, the refresh asks
for one more crawl and resolves. The single-container
`discoverContainerDocuments` keeps reporting an unavailable listing as `null`.

A full sweep takes over the reconcile queue so each container is fetched once,
then hands back each one it did not settle, after its retry backoff. One it
failed keeps the sweep's force like a hint's: one automatic retry, and forced
until a reconciliation succeeds. The connection catch-up takes the queue too,
but fetches only owed or forced lanes; its tree crawl settles the rest.

An additional organization starts with local-only billing. Provisioning commits
its initial roster and organization-profile bodies atomically with their
[manifests](../../../glossary/access.md#access-manifest), so another authorized
session can recover the seed history and display the organization name
immediately; later profile edits follow normal billing eligibility. The
provisioning response acknowledges every committed seed update, which the client
persists as settled, and acknowledged profile-document
[heads](../../../glossary/sync.md#head) become its
[checkpoints](../../../glossary/sync.md#checkpoint) ([document links](../document-links.md)).

All results flow into Layer A, never back to React directly. The service has no
React imports; `bun run lint:architecture` enforces this.

### Public SDK surface

`tearleads.deviceFirst.open(options?)` returns one cached
[`DeviceFirstContainerContents`](../../../../packages/client-sdk/src/client/deviceFirst/index.ts)
per scope: `containerStore` owns local tree
mutations, `view`
([`LocalProjectionView`](../../../../packages/client-sdk/src/client/deviceFirst/index.ts))
owns the subscribable read
projection, `reconciler`
([`ReconciliationService`](../../../../packages/client-sdk/src/client/deviceFirst/index.ts))
owns background discovery,
and `documentIndexes` keeps the local document search
(`document_search_content`) and calendar indexes current while retained
([local document indexes](../public-api.md#local-document-indexes)). Unified
hybrid FTS5 search
([`search_documents_hybrid`](../../../../packages/core/crates/tearleads-client/src/repos/search.rs))
combines document matches with folder matches from `container_search_content`
(`container_search_fts_word` and `container_search_fts_trigram` in
[`container_search.rs`](../../../../packages/core/crates/tearleads-client/src/schema/tables/container_search.rs)),
synced on demand via `sync_container_search_index`. `dispose()` stops every
scope's reconciler and indexes.
