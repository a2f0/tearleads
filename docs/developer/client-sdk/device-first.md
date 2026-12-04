# Device-First Reads, Writes & Background Reconciliation

The `tearleads.deviceFirst` facade
([`client/deviceFirst/`](../../../packages/client-sdk/src/client/deviceFirst/))
provides one device-first scope for reads, writes, and reconciliation. The
[container](../../glossary/access.md#container) tree and active container's
[document](../../glossary/content.md#document) list render synchronously from local
SQLite/OPFS, ordinary container writes commit locally and queue durable sync,
and remote reconciliation patches the same state in the background.

Its public handle joins three parts in `client-sdk`:

- **[`ContainerContentsStore`](../../../packages/client-sdk/src/stores/container-contents/types.ts)**
  ([`stores/container-contents/`](../../../packages/client-sdk/src/stores/container-contents/)):
  the shared locally durable tree and ordinary container mutation path.
- **Layer A — `LocalProjectionStore`**
  ([`stores/local-projection/`](../../../packages/client-sdk/src/stores/local-projection/)):
  the device-first, synchronously-readable view of a domain scope.
- **Layer B — `ReconciliationService`**
  ([`sync/reconciliation/`](../../../packages/client-sdk/src/sync/reconciliation/)):
  the sole owner of remote I/O, draining a priority queue over
  `DomainSyncCoordinator` [lanes](../../sync/client-sync-ordering.md).

`DeviceFirstProvider` shares all three with the app; mini-apps neither reopen
the tree nor drive discovery from render effects.

## Device-first invariant

`ready` is a pure function of **local hydration** — never of auth, network, or
remote sync. First paint renders the full container tree and the active
container's document list from the local SQLite/OPFS projection. Auth-gain,
online-regain, and [WS events](../api/realtime-hints.md) are *reconcile-in-place*
signals, not resets: they patch the already-visible list with fresh data instead
of blanking and re-fetching it.

Local reads are network-free.
[`workflows/container-contents/documentQueries/`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/)
(`listContainerItemWindow`, `loadDocumentSummary`,
`listContainerDocumentSidebarWindow`) reads purely from SQLite, and the
projection it reads is authoritative for first paint.

Ordinary container topology/metadata writes resolve after local persistence and
durable queueing; document-store edits follow the same rule. Operations that
need remote authority — sharing, purging, remote-container deletion, and an
explicitly synchronous system-container probe — await the network.

Nullable container windows and `hasOrphanedDocuments` expose and gate orphan
recovery without replacing empty-tree state.

See [offline contract and coverage](#offline-contract-and-coverage) for the
invariants each seam keeps and the tests that enforce them.

## Design: two layers in `client-sdk`

Both layers call data-layer functions from SDK services, never from React
effects.

### Layer A — `LocalProjectionStore`

Module:
[`client-sdk/src/stores/local-projection/`](../../../packages/client-sdk/src/stores/local-projection/).

Owns the device-first, synchronously-readable view of a domain scope: the merge
of the container-contents store snapshot (tree) and document summaries.
Holding document summaries in an SDK store lets the SDK guarantee an instant
document list instead of each mini-app re-deriving it.

Snapshot shape (subscribable, immutable):

```ts
interface LocalProjectionSnapshot {
  ready: boolean;                       // local hydration done — never gated on auth/net
  containers: ReadonlyArray<ContainerNode>;
  documentSummariesByContainerId: ReadonlyMap<string, ReadonlyArray<DocumentSummary>>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}
```

Hydration and key methods:

- Hydration completes once the database is ready and the container store has
  loaded the local tree (`loadLocalContainerStates`); the active container's
  summaries then load from the local projection
  (`loadLocalContainerProjectionDocumentsFromRuntime`). Auth plays no part.
- `getSnapshot()` / `subscribe(listener)` — React-free external store contract.
- `applyReconciled(delta)` — called by Layer B to patch tree/summaries from
  remote results; emits to subscribers.
- `updateRuntime(runtime)` — on `dbStatus` loss, or a new executor or domain
  scope, resets the projection (storage is gone or replaced). A regained sync
  prerequisite (auth, connectivity, or key pair) does **not** reset; it signals
  Layer B to reconcile in place.

### Layer B — `ReconciliationService`

Module:
[`client-sdk/src/sync/reconciliation/`](../../../packages/client-sdk/src/sync/reconciliation/)
([`service.ts`](../../../packages/client-sdk/src/sync/reconciliation/service.ts),
[`queue.ts`](../../../packages/client-sdk/src/sync/reconciliation/queue.ts),
[`triggers.ts`](../../../packages/client-sdk/src/sync/reconciliation/triggers.ts),
and the backfill and probe helpers beside them).

The sole owner of remote reconciliation. It wraps `DomainSyncCoordinator`
(prioritized lanes, offline tolerance, and idle waiting) and adds a priority
queue and policy; the UI awaits nothing it does. Its discovery lane runs in the
`"document"` phase, which the coordinator ranks after `"structural"` container
hydration/metadata, so the tree reconciles before document discovery.

```ts
interface ReconciliationService {
  start(): void;                         // idempotent; wires coordinator + triggers
  setActiveContainer(containerId: string | null): void;  // re-prioritize
  enqueueContainer(containerId, priority: "active" | "idle", force?, documentId?): void;
  enqueueIdleBackfill(): void;           // known-container catch-up
  resumeOwedDiscovery(): void;           // lanes an earlier boot left owed
  resetDiscovered(): void;               // re-arm after reconnect/relogin
  reconcileRootContainersNow(o?: RefreshRequestOptions): Promise<void>;
  reconcileNow(o?: RefreshRequestOptions): Promise<void>;  // explicit "Refresh"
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
| container hydration | `hydrateRemoteContainers` / `requestRemoteHydration` |
| document discovery | `discoverContainerDocumentLanes` (batched, per-container) |
| metadata sync | `syncContainerMetadataState` |
| writer projection | `assertDocumentWriterProjectionConsistent` (on document sync) |

Scheduling policy (active-first, then idle backfill):

1. On local hydration, enqueue the active container at active priority, and
   every [owed document lane](#owed-document-lanes) at idle priority unless
   an acknowledged connection's catch-up will list it. On auth-gain /
   online-regain, also reset the session suppression set and, once the
   connect attempt in flight settles, enqueue all other known containers at
   idle priority, behind any catch-up an acknowledgement owes.
2. The active container reconciles first (background, post-paint). Its results
   `applyReconciled` into Layer A, patching the list in place with no re-blank.
3. Idle priority drains as the coordinator goes quiet
   (`coordinator.waitForIdle` boundary), so the active view freshens first and
   siblings catch up without a thundering herd.
4. A cold recovery can finish remote tree hydration after its first backfill was
   scheduled. Newly remote-backed container ids re-arm idle backfill so
   recovered Contacts/Trash and [organization](../../glossary/principals.md#organization)
   metadata are not skipped.
5. WS `document_update_created` and `document_mutation_created` hints enqueue
   their affected containers at active priority. Structural link/unlink hints
   always re-list both the previous and current container lanes, while purge
   hints re-list every lane that owns the committed tombstone. [Attachment
   bind/detach](../../glossary/content.md#attachment-binding) hints revalidate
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
([`documentLaneDiscovery.ts`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentLaneDiscovery.ts)):

| Durable evidence | Lane state |
| --- | --- |
| No row, or a row without `checked_at` | owed |
| Staged candidates in `pending_document_discoveries` | owed |
| A request in `document_lane_revalidations` | owed |
| `checked_at` set, no staged candidate and no request | settled |

An applied listing that leaves no candidate pending settles its lane: it sets
`checked_at` in the statement that stores the cursor, so a reload never leaves
one without the other. An access change or a remote reset deletes the row, and
staging a candidate owes the lane until the candidate is acknowledged. A tree
listing that is served the container's row requests a listing of its lane; the
listing that read the request before it was sent settles it
([which lanes a catch-up lists](../../sync/document-listing-coverage.md#which-lanes-a-catch-up-lists)).

The catch-up after an acknowledged connection lists every owed lane, but a
start may never get one: realtime can be down while HTTP works. So the local
projection decides at hydration
([`owedDiscoveryResumeMachine.ts`](../../../packages/client-sdk/src/stores/local-projection/owedDiscoveryResumeMachine.ts)):
with no connect attempt pending it raises `owed-discovery`, and while an attempt
is pending it waits so an acknowledgement leaves the lanes to its catch-up
while an attempt ending without one raises `owed-discovery`. On
`owed-discovery`, the reconciler runs a watermarked tree crawl
(`crawlTreeForCatchUp`) so settled folders whose server row moved record
`document_lane_revalidations` requests, then lists only the owed lanes (falling
back to every known lane if the crawl cannot vouch for the rest) and asks open
stores to pull owed reads. While online and authenticated without an
acknowledged connection,
[`unacknowledgedCatchUpMachine.ts`](../../../packages/client-sdk/src/sync/reconciliation/unacknowledgedCatchUpMachine.ts)
schedules periodic watermarked catch-up sweeps (default 60s) without letting
flapping reconnect attempts reset the timer, cancelling it as soon as realtime
connects, prerequisites drop, or the service stops. Quiet settled folders cost
zero document-lane listings;
[`owedDiscovery.test.ts`](../../../packages/client-sdk/src/client/deviceFirst/owedDiscovery.test.ts)
covers cut-short boots and unacknowledged catch-up.

#### Document content pull policy

The reconciliation service owns discovery scheduling; registered document stores
own encrypted content sync and attachment hydration. Hint-driven reconciliation
passes `force` and `documentId` to the content puller, and hints merge their
targets into one trailing pass that revalidates only the named registered
stores. A full force without a target, which is an explicit Refresh, revalidates
every registered store. The catch-up after an acknowledged connection
(`reconcileAcknowledgedConnection`) lists the owed lanes and forces nothing: a
listed document the device's processed cursor does not cover is owed a read
([document listing coverage](../../sync/document-listing-coverage.md)).
Discovery itself does not open documents.

The device-first scope opens them instead, in the background, whatever the host
is showing. Its discovered-document primer
([`discoveredDocumentPrimer.ts`](../../../packages/client-sdk/src/client/deviceFirst/discoveredDocumentPrimer.ts)),
started and stopped with the scope's reconciler, watches the local projection
and opens the store of every remote document in each summary list it publishes.
Opening a store pulls a document the device has not pulled yet, and a registered
store is what a listing's owed read and later hints revalidate. Each published
list is opened once; the projection swaps a container's list when its documents
change, so only new lists are new work. The primer runs only while the scope can
sync (database ready, authenticated, online), so local-only mode and an offline
device open nothing, and it batches a burst of projection changes into one pass.
It honors [organization sync
pauses](../../principals/organization-memberships.md#pausing-sync): a container
whose organization is paused is skipped and left unmarked, so resuming opens it,
and while the pause set cannot be read nothing is opened. Pausing does not close
stores already open; their pulls are held as usual.

Three bounded probes close gaps that container discovery cannot observe:

- after the initial idle discovery sweep, the reconciler pages an authoritative
  unwatermarked listing for every known remotely listable container, up to 32
  lanes per request. It then
  opens locally persisted, visible remote documents linked to those completed
  lanes — including shared containers from another organization — but absent
  from every full listing. An empty early tree does not complete the pass, and
  remote-container growth while it settles restarts its candidate cursor.
  Once the first non-empty pass completes, later user-created containers do not
  reopen it. Hidden system documents keep their specialized sync paths. A lane
  the server refuses, or one whose request failed, receives three short,
  backed-off attempts on its own count; a lane that remains unlistable is
  skipped for that service lifecycle. Each low-priority candidate
  turn scans up to 64 local rows but opens at most eight stores, so a restored
  replica converges old remote deletions without monopolizing the sync
  coordinator. Progress survives reconnects within the service lifecycle. The
  completion marker is deliberately not durable, because a local backup restore
  can replace document rows underneath the runtime; the cost is one
  unwatermarked listing request per 32 remotely listable containers on every
  service launch;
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

All three probes use normal document sync: verified [Loro
updates](../../glossary/content.md#loro-update) are projected before attachments
and [blob](../../glossary/content.md#blob) bytes hydrate. A coded
`document_not_found` fetches a [signed purge
proof](../../sync/document-purge-verification.md); the SDK verifies it before
local destruction. Proofs include signed history for recorded document readers;
others receive a terminal snapshot. The SDK authenticates before reading local
pins and verifies this single response. Deletion needs an exact pin or signed
transitions from a pin or genesis. Later container pins [fail
closed](../../glossary/access.md#fail-closed): their order relative to the purge
is unsigned. Missing history without a local pin defers deletion without an
incident; bare 404s remain non-destructive, and 403s keep normal parking
behavior. The same coded-404 path completes a purge whose successful POST
response was lost. Beyond that pass, the scope's discovered-document primer
(above) opens each discovered document, so ordinary documents are not left lazy
while the scope can sync and their organization is not paused.

Remote document discovery requires a current metadata document for every
container. Local-first [roots](../../glossary/access.md#root-container), regular
folders, and system slots are never sent to the document listing before their
remote create commits; the document lane rechecks this after structural
hydration because a queued pre-auth root can be replaced in the meantime. When
the same local id becomes remote-backed, tree growth re-arms it even if it is
still the active container.

Own remote-backed system containers and foreign organization metadata visible
through `read`/`admin` membership are included in automatic sweeps; local-only
slots and write-only foreign system shares are excluded. If the user explicitly
opens a write-shared system folder, a full Refresh still includes that active
container so its registered document stores can retry.
Discovered system document bodies are pulled eagerly once per remote version
because Contacts and organization-profile projections may have no document
window that would open them lazily. The reconciler retains only the latest
observed version per container/document pair, so historical `updatedAt` values
do not accumulate for its lifetime. An explicit Refresh can retry the same
version after a failed pull.

A full or root refresh settles only after its tree crawl and document sweep.
When a container or document listing request it depends on fails or hits its
deadline, the refresh rejects instead of resolving as if nothing changed; the
sweep still reconciles every known container before it does. The
single-container `discoverContainerDocuments` keeps reporting an unavailable
listing as `null`.

A full sweep takes over the reconcile queue so each container is fetched once,
then hands back each one it did not settle, after its retry backoff. One it
failed keeps the sweep's force like a hint's: one automatic retry, and forced
until a reconciliation succeeds. The connection catch-up takes the queue too,
but fetches only owed or forced lanes; its tree crawl settles the rest.

An additional organization starts with local-only billing. Provisioning commits
its initial roster and organization-profile bodies atomically with their
[manifests](../../glossary/access.md#access-manifest), so another authorized
session can recover the seed history and display the organization name
immediately; later profile edits follow normal billing eligibility. The
provisioning response acknowledges every committed seed update, which the client
persists as settled, and acknowledged profile-document
[heads](../../glossary/sync.md#head) seed discovery evidence ([document links](document-links.md)).

All results flow into Layer A, never back to React directly. The service has no
React imports; `bun run lint:architecture` enforces this.

### Public SDK surface

`tearleads.deviceFirst.open(options?)` returns one cached
`DeviceFirstContainerContents` per scope: `containerStore` owns local tree
mutations, `view` (`LocalProjectionView`) owns the subscribable read
projection, `reconciler` (`ReconciliationService`) owns background discovery,
and `documentIndexes` keeps the local search and calendar indexes current
while retained ([local document indexes](public-api.md#local-document-indexes)).
`dispose()` stops every scope's reconciler and indexes.

## App-side consumption ([`packages/app`](../../../packages/app/))

The app subscribes rather than orchestrating network:

- [`DeviceFirstProvider.tsx`](../../../packages/app/src/stores/device-first/DeviceFirstProvider.tsx)
  opens the shared device-first scope once, owns runtime propagation for its
  container store and local projection, and retains its `documentIndexes`.
- [`ExplorerProvider.tsx`](../../../packages/app/src/stores/explorer/ExplorerProvider.tsx)
  consumes the shared store and view.
- [`useExplorerViewProjectionSync.ts`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerViewProjectionSync.ts)
  calls `view.setActiveContainer(activeContainerId)`, which drives Layer B
  priority, and surfaces the active container's summaries from the
  `LocalProjectionView` snapshot into the Explorer view model. It opens no
  documents: the SDK's discovered-document primer does that whether or not
  Explorer is mounted.
- [`useExplorerInteractionState.ts`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerInteractionState.ts)
  runs Refresh through `reconciler.reconcileNow()` and open-time catch-up
  through `reconciler.reconcileRootContainersNow()`, each with a signal. The
  Refresh button's context menu (or a long press) offers Cancel Refresh while
  one runs; cancelling withdraws Explorer from the shared refresh. Explorer
  keeps its run per reconciler, not per window
  ([`explorerRefreshRuns.ts`](../../../packages/app/src/mini-apps/explorer/model/explorerRefreshRuns.ts)):
  every open Explorer window shows it and can cancel it, closing a window
  leaves it running, a full Refresh replaces a running root catch-up instead
  of joining it, and a scope change stops showing the old scope's run.

### Shared binding across mini-apps (explorer, contacts, org-manager)

[`useDeviceFirstBinding.ts`](../../../packages/app/src/stores/device-first/useDeviceFirstBinding.ts)
opens the bundle, propagates runtime through `view` (and its underlying
container store), and routes server events. The provider shares it with
Explorer, Contacts, Org Manager, bootstrap, and Trash actions.

`open()` is cached per `DomainScope`; consumers share one mutation store,
projection, reconciler, and active-container pointer. Only Explorer sets that
pointer. It reprioritizes work without changing idle/event coverage.

Persisted-document notifications repaint an open Contacts store after late
recovery. Root-set and organization-profile signals likewise refresh the open
organization switcher.

Personal Me bootstrap and self-import use the
[canonical contact identity](../../../packages/app/src/document-types/contact/README.md#personal-me-identity).
Same-document recovery remains supported; distinct same-user or roster
documents are not automatically adopted, deleted, or used as replacement edit
targets. There is no legacy self-contact migration or reconnect purge queue.

The Shared with Me list reads the same shared container store and lists every
folder the user can reach, grouped by organization, including one shared from
beneath an unreachable root. Its folders are the containers whose parent is not
local, the rule Explorer uses for its top-level rows; an organization with no
such folder gets one row of its own. Names come from `listLocalOrganizations`,
whose `rootContainerId` is null for an organization reached without its root.

## Why first paint is device-first (trace)

Already-registered user opens Explorer:

1. `open().view` returns a projection hydrated from SQLite; `ready=true`.
2. First paint: tree + active container's document summaries from the snapshot.
   No network awaited.
3. `setActiveContainer(id)` tells Layer B to reconcile `id` first, in the
   background. WS/auth/online triggers feed the same queue.
4. Reconciled deltas `applyReconciled` into the snapshot, and React re-renders
   the already-visible list with fresh data. No reset, no flash.

Freshly-registered user: registration persists the root + metadata locally
(`persistRegistrationBootstrap`), so step 1 finds the root container; auth-gain
reconciles in place instead of wiping the projection; discovery for the active
container happens in the background.

Ordinary container write:

1. The mini-app calls `open().containerStore.moveContainer(...)`.
2. The store persists the change and its `local_intents` row, then notifies.
3. The promise settles without waiting for HTTP; the
   [sync lane](../../glossary/sync.md#sync-lane) converges later.

A device-first document or folder whose whole content is one queued update
sends it with its create ([create seed](../../sync/document-link-and-sync-protocol.md)).
An eager system-container create sends its first metadata update the same way;
once the seed commits, nothing is queued and no metadata sync follows unless a
peer's metadata hint arrived first: like a replayed create, it registers its
planned metadata document id until the created state is installed, and a read
that hint queued is synced then. It runs only for a slot with no local copy,
found by root and slot even when made before its root gained an organization;
that copy is promoted through its own create intent instead. Once sign-in or a
restore folds its root into the account root, the create waits for that root's
listing ([row 26](../../sync/edge-cases.md)).

## Scope boundaries

- Layer A is cached per `DomainScope` in a `WeakMap` (like
  `containerContentsStoresByScope`), and the facade keeps one reconciler per
  scope until `dispose()`, so identity/db changes rotate cleanly.
- The instant document list relies on summaries being persisted on discovery
  (`upsertDiscoveredDocuments` writes `document_projection`); local-only
  documents land there via the documents store, so the cache is authoritative.
- Layer B's reconciler primes only remote system-container projections while
  reconciling trees and document summaries/links; the scope's
  [`discoveredDocumentPrimer.ts`](../../../packages/client-sdk/src/client/deviceFirst/discoveredDocumentPrimer.ts)
  opens discovered remote documents in the background when sync-ready and unpaused.

## Offline contract and coverage

Local reads use persisted content. A remote document or attachment never
downloaded still needs connectivity for its bytes. Loading the application
bundle and initializing the platform's local database are separate from the
SDK's network-free read contract. Sharing,
[peer-key lookup/import](trusted-user-identity.md), link/unlink of remotely
synced documents, organization provisioning, and permanent remote deletion are
explicit online operations; moving a document, including to Trash, queues its
remote [link-set](../../glossary/access.md#document-link-set-manifest) work durably.
Background reconciliation can issue requests when online, but local first paint
and ordinary persistence never wait for it. A failed SQLite or blob write is
still an operation failure.

| Seam | Invariant | Enforced by |
| --- | --- | --- |
| Local document projection | Persisted creations and edits reload affected local views from SQLite without remote reconciliation; reopening a folder refreshes its cache. | [`client/deviceFirst/offline.test.ts`](../../../packages/client-sdk/src/client/deviceFirst/offline.test.ts) |
| Local read completion | Reads superseded by deletion or reconciliation are discarded; ordinary reads publish before a coalesced trailing refresh, so autosaves cannot starve the view. | [`localProjectionStore.races.test.ts`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Database replacement | Replacing the adapter or domain resets summary caches and pending reads; an old read cannot publish into the replacement. | [`localProjectionStore.races.test.ts`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Projection notification | Change detection covers links and every summary field. | [`localProjectionStore.races.test.ts`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Self-contact bootstrap | Self-key resolution stays local; bootstrap and self-import use canonical Me without adopting or deleting distinct documents. A deferred retry acknowledges dirty identity only after persistence. | [`contactStore.personalRole.test.ts`](../../../packages/app/src/stores/contacts/contactStore.personalRole.test.ts), [`contactStore.selfContactCanonical.test.ts`](../../../packages/app/src/stores/contacts/contactStore.selfContactCanonical.test.ts), [`contactStore.deferredSelfAcknowledgment.test.ts`](../../../packages/app/src/stores/contacts/contactStore.deferredSelfAcknowledgment.test.ts) |
| Container mutation queue | Explicit online work is serialized apart from ordinary folder writes; never-synced folder deletion stays local; system-folder probes watch only their slot. | [`containerLocalWritesDuringProbe.test.ts`](../../../packages/client-sdk/src/stores/container-contents/containerLocalWritesDuringProbe.test.ts), [`ensureSystemContainerDeviceFirst.test.ts`](../../../packages/client-sdk/src/stores/container-contents/ensureSystemContainerDeviceFirst.test.ts) |
| System bootstrap | System-folder creation and icon correction go through the local queue. | [`systemContainerBootstrap.offline.test.ts`](../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.offline.test.ts) |
| Document rotation | One remote operation runs per live document lane, the local queue is held only for the checked installation, and generation guards exclude replaced runtimes and database resets. | [`rotationCoordinatorLiveness.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationCoordinatorLiveness.test.ts), [`rotationConcurrentEdits.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationConcurrentEdits.test.ts), [`rotationRecoveryGuards.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationRecoveryGuards.test.ts) |
| Offline edit then Trash | Rotation repeats the full raw-history proof for a changed queue, at most three attempts per invocation, and retains durable work for a later retry. | [`rotationConflictRetry.test.ts`](../../../packages/client-sdk/src/stores/documents/documentStore/rotation/rotationConflictRetry.test.ts) |
| Share racing a rename | Serialized, guarded metadata writes preserve both the rename and the grant. | [`shareRenameRace.test.ts`](../../../packages/app/src/stores/containers/shareRenameRace.test.ts) |

[`DeviceFirstOfflineRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/DeviceFirstOfflineRequestVolume.test.tsx)
registers online, caches a note, disconnects, and requires zero requests to
create a folder, edit the cached note and navigate away and back, and move the
note to Trash. After reconnect it requires the remote folder creation and the
queued link and unlink, with the edited note in Trash.

## Privacy-safe reconciliation diagnostics

The System Monitor clipboard allowlist exposes only bounded states and counts
for this recovery path: `interest declaration acknowledged`, revalidation
scheduled for `startup` or `reconnect`, and revalidation result `applied` with
incoming-update/attachment-slot counts or `unavailable`. It deliberately omits
document and attachment identifiers, titles, names, structured fields, blob
bytes, keys, and all decrypted customer content.
