# Device-First App Consumption And Contracts

Part of [device-first reads, writes, and background reconciliation](../device-first.md).

## App-side consumption ([`packages/app`](../../../../packages/app/))

The app subscribes rather than orchestrating network:

- [`DeviceFirstProvider.tsx`](../../../../packages/app/src/stores/device-first/DeviceFirstProvider.tsx)
  opens the shared device-first scope once, owns runtime propagation for its
  container store and local projection, and retains its `documentIndexes`.
- [`ExplorerProvider.tsx`](../../../../packages/app/src/stores/explorer/ExplorerProvider.tsx)
  consumes the shared store and view.
- [`useExplorerViewProjectionSync.ts`](../../../../packages/app/src/mini-apps/explorer/hooks/useExplorerViewProjectionSync.ts)
  calls `view.setActiveContainer(activeContainerId)`, which drives Layer B
  priority, and surfaces the active container's summaries from the
  [`LocalProjectionView`](../../../../packages/client-sdk/src/stores/local-projection/types.ts)
  snapshot into the Explorer view model. It opens no
  documents: the SDK's discovered-document primer does that whether or not
  Explorer is mounted.
- [`useExplorerInteractionState.ts`](../../../../packages/app/src/mini-apps/explorer/hooks/useExplorerInteractionState.ts)
  runs Refresh through `reconciler.catchUpNow()`, the catch-up a reconnect
  runs, and open-time catch-up through
  `reconciler.reconcileRootContainersNow()`, each with a signal. Rebuild Sync
  State, a toolbar action while the Sync Lanes view is open (so both the
  windowed and the routed shell offer it), runs `reconciler.reconcileNow()`:
  the folder tree re-listed from no watermark, every known lane listed and
  every registered document revalidated, a repair rather than a routine
  action. The Refresh button's context menu (or a long press) offers Cancel
  Refresh while one runs; cancelling withdraws Explorer from the shared
  refresh. In the Sync Lanes view the panel's own Refresh keeps the toolbar,
  so the hub's Sync tab shows Explorer's run there: its progress with Cancel
  Refresh, and its failure. Explorer
  keeps its run per reconciler, not per window
  ([`explorerRefreshRuns.ts`](../../../../packages/app/src/mini-apps/explorer/model/explorerRefreshRuns.ts)):
  every open Explorer window shows it and can cancel it, closing a window
  leaves it running, a broader run (root, then Refresh, then Rebuild)
  replaces a narrower one instead of joining it while a narrower request
  joins a broader run, and a scope change stops showing the old scope's run.

### Shared binding across mini-apps (explorer, contacts, org-manager)

[`DeviceFirstProvider.tsx`](../../../../packages/app/src/stores/device-first/DeviceFirstProvider.tsx)
opens the bundle and propagates runtime through `view` (and its underlying
container store). The provider shares it with
Explorer, Contacts, Org Manager, bootstrap, and Trash actions.

`open()` is cached per
[`DomainScope`](../../../../packages/client-sdk/src/data/shared/domainScope.ts);
consumers share one mutation store,
projection, reconciler, and active-container pointer. Only Explorer sets that
pointer. It reprioritizes work without changing idle/event coverage.

Persisted-document notifications repaint an open Contacts store after late
recovery. Root-set and organization-profile signals likewise refresh the open
organization switcher.

Personal Me bootstrap and self-import use the
[canonical contact identity](../../../../packages/app/src/document-types/contact/README.md#personal-me-identity).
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
([`persistRegistrationBootstrap`](../../../../packages/client-sdk/src/workflows/registration/persistRegistrationBootstrap.ts)),
so step 1 finds the root container; auth-gain
reconciles in place instead of wiping the projection; discovery for the active
container happens in the background.

Ordinary container write:

1. The mini-app calls `open().containerStore.moveContainer(...)`.
2. The store persists the change and its `local_intents` row, then notifies.
3. The promise settles without waiting for HTTP; the
   [sync lane](../../../glossary/sync.md#sync-lane) converges later.

A device-first document or folder whose whole content is one queued update
sends it with its create ([create seed](../../../sync/document-link-and-sync-protocol.md)).
An eager system-container create sends its first metadata update the same way;
once the seed commits, nothing is queued and no metadata sync follows unless a
peer's metadata hint arrived first: like a replayed create, it registers its
planned metadata document id until the created state is installed, and a read
that hint queued is synced then. It runs only for a slot with no local copy,
found by root and slot even when made before its root gained an organization;
that copy is promoted through its own create intent instead. Once sign-in or a
restore folds its root into the account root, the create waits for that root's
listing ([row 24](../../../sync/edge-cases.md)).

## Scope boundaries

- Layer A is cached per `DomainScope` in a `WeakMap` (like
  [`containerContentsStoresByScope`](../../../../packages/client-sdk/src/stores/container-contents/containerContentsStore.ts)),
  and the facade keeps one reconciler per
  scope until `dispose()`, so identity/db changes rotate cleanly.
- The instant document list relies on summaries being persisted on discovery
  (`upsertDiscoveredDocuments` writes `document_projection`); local-only
  documents land there via the documents store, so the cache is authoritative.
- Layer B's reconciler primes only remote system-container projections while
  reconciling trees and document summaries/links; the scope's
  [`discoveredDocumentPrimer.ts`](../../../../packages/client-sdk/src/client/deviceFirst/discoveredDocumentPrimer.ts)
  opens discovered remote documents in the background when sync-ready and unpaused.

## Offline contract and coverage

Local reads use persisted content. A remote document or attachment never
downloaded still needs connectivity for its bytes. Loading the application
bundle and initializing the platform's local database are separate from the
SDK's network-free read contract. Sharing,
[peer-key lookup/import](../trusted-user-identity.md), link/unlink of remotely
synced documents, organization provisioning, and permanent remote deletion are
explicit online operations; moving a document, including to Trash, queues its
remote [link-set](../../../glossary/access.md#document-link-set-manifest) work durably.
Background reconciliation can issue requests when online, but local first paint
and ordinary persistence never wait for it. A failed SQLite or blob write is
still an operation failure.

| Seam | Invariant | Enforced by |
| --- | --- | --- |
| Local document projection | Persisted creations and edits reload affected local views from SQLite without remote reconciliation; reopening a folder refreshes its cache. | [`client/deviceFirst/offline.test.ts`](../../../../packages/client-sdk/src/client/deviceFirst/offline.test.ts) |
| Local read completion | Reads superseded by deletion or reconciliation are discarded; ordinary reads publish before a coalesced trailing refresh, so autosaves cannot starve the view. | [`localProjectionStore.races.test.ts`](../../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Database replacement | Replacing the adapter or domain resets summary caches and pending reads; an old read cannot publish into the replacement. | [`localProjectionStore.races.test.ts`](../../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Projection notification | Change detection covers links and every summary field. | [`localProjectionStore.races.test.ts`](../../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.races.test.ts) |
| Self-contact bootstrap | Self-key resolution stays local; bootstrap and self-import use canonical Me without adopting or deleting distinct documents. A deferred retry acknowledges dirty identity only after persistence. | [`ContactsProvider.rustEngine.integration.test.tsx`](../../../../packages/app/src/stores/contacts/ContactsProvider.rustEngine.integration.test.tsx), [`DualPaneProvider.selfContactAddresses.test.tsx`](../../../../packages/app/src/shell/pane/tests/DualPaneProvider.selfContactAddresses.test.tsx) |
| Container mutation queue | Explicit online work is serialized apart from ordinary folder writes; never-synced folder deletion stays local; system-folder probes watch only their slot. | [`containerLocalWritesDuringProbe.test.ts`](../../../../packages/client-sdk/src/stores/container-contents/containerLocalWritesDuringProbe.test.ts), [`ensureSystemContainerDeviceFirst.test.ts`](../../../../packages/client-sdk/src/stores/container-contents/ensureSystemContainerDeviceFirst.test.ts) |
| System bootstrap | System-folder creation and icon correction go through the local queue. | [`SystemBootstrapProvider.rustEngine.integration.test.tsx`](../../../../packages/app/src/providers/system-bootstrap/SystemBootstrapProvider.rustEngine.integration.test.tsx), [`systemContainerBootstrap.test.ts`](../../../../packages/app/src/providers/system-bootstrap/systemContainerBootstrap.test.ts) |
| System folder slot move | `reslotLocalSystemContainer` moves a system folder this device has never uploaded onto another slot through the local queue, keeping its id and documents, or folds it into the account's folder when that already holds the slot; it refuses one with a remote identity, a queued create, or a local sibling on that slot. | [`systemContainerReslot.test.ts`](../../../../packages/client-sdk/src/stores/container-contents/systemContainers/systemContainerReslot.test.ts), [`systemContainerReslotFold.test.ts`](../../../../packages/client-sdk/src/stores/container-contents/systemContainers/systemContainerReslotFold.test.ts), [`systemSlotRace.test.ts`](../../../../packages/bob-and-alice/src/scenarios/systemSlotRace.test.ts) |
| Share racing a rename | Serialized, guarded metadata writes preserve both the rename and the grant. | [`engineContainerShareWorkflow.test.ts`](../../../../packages/app/src/providers/engine/engineContainerShareWorkflow.test.ts), [`DualPaneProvider.sharing.test.tsx`](../../../../packages/app/src/shell/pane/tests/DualPaneProvider.sharing.test.tsx) |

[`DeviceFirstOfflineRequestVolume.test.tsx`](../../../../packages/app/src/shell/pane/tests/DeviceFirstOfflineRequestVolume.test.tsx)
registers online, caches a note, disconnects, and requires zero requests to
create a folder, edit the cached note and navigate away and back, and move the
note to Trash. After reconnect it requires the remote folder creation and the
queued link and unlink, with the edited note in Trash.

## Privacy-safe reconciliation diagnostics

The System Monitor clipboard allowlist exposes only bounded states, counts, and
opaque protocol UUIDs for this recovery path: WebSocket `connected` /
`reconnected` (`containers`, `generation`, optional `refused`), `interest
updated`, disconnects, reconnect backoff, coalesced hint-burst counts,
low-volume control frames (`resync_required` and organization/membership
signals with container, organization, or user UUIDs), revalidation scheduled
for `startup` or `reconnect`, and revalidation result `applied` with
incoming-update/attachment-slot counts or `unavailable`. It deliberately omits
document and attachment identifiers from individual WebSocket hints, as well as
titles, names, structured fields, blob bytes, keys, and all decrypted customer
content.
