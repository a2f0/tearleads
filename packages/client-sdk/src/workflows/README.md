# Client SDK Workflows

Workflow facades compose API, storage, verification, and sync without React or
UI. Rust-engine hosts consume the React-free typed workflow facades exported at
`@tearleads/client-sdk/engine-workflows`
([`engine-workflows/index.ts`](../engine-workflows/index.ts)). Private leases
stay hidden; authority loaders take exact heads. See [history
recovery](../../../../docs/developer/principals/principal-history-recovery.md)
and [authored mutation
journals](../../../../docs/developer/principals/principal-policy-outcomes.md).

## Host Contract

Hosts implement interfaces directly. Scopes follow the [sign-in lifetime](../../../../docs/developer/client-sdk/runtime-behavior.md#sign-in-lifetime).
The [device-first tree](../../../../docs/developer/client-sdk/sdk-initialization.md)
returned by `deviceFirst.open()` reports local readiness and background folder
listings separately. Folder creation commits its metadata in the same request.
Create, document link/unlink, writer-projection, and sync adapters provide the
structured `Result` methods, including complete transport failures; nullable
mutation methods the SDK does not call are not required. Direct-user root
container plans ([`buildRootContainerCreatePlan`](containers/root/create.ts))
take a [`UserEncryptionKeyTarget`](../data/trustedUserIdentity/types.ts)
(`recipientUserEncryptionKey`) targeting the recipient's active user encryption
key epoch rather than a root recovery key. Container persistence provides atomic
`saveContainerWithPendingUpdate` and revision-checked create/move settlement and
error recording. Saving an accepted create or move settles its intent in the
same transaction; an acknowledgment without that settlement is rejected, and
settlement is never unconditional. Reconciliation takes container- or
document-scoped hints; `enqueueIdleBackfill()` only queues known containers for
catch-up.

Startup performs no schema upgrades: a local database whose document tables lack
the required columns must be reset. Principal-policy warming verifies and
durably caches evidence; there is no verify-without-persistence mode. Group
cache writes require an explicit organization owner in the public cache/save
TypeScript interfaces, pinned in the same transaction as current policies,
retained history, and checkpoint-only updates. Persisted group evidence without
an owner refuses scoped purge and requires a full local reset. Native purchase
providers invoke the supplied `onProviderPresented` callback exactly when their
UI becomes uncancellable; there is no capability-negotiation fallback. Native
desktop and mobile hosts construct their OS-keychain `WrappingKeyKeystore`
through
[`createNativeBridgeWrappingKeyKeystore`](../client/localKeyring/nativeBridgeKeystore.ts)
(with optional lazy `legacyKeystore` fallback and `needsRewrap` /
`cleanupMigratedWrappingKey` hooks on `WrappingKeyKeystore` so pre-existing
raw-bytes manifests migrate onto the OS keystore without exposing wrapping-key
bytes to WebView JS).

Membership writes bind `expectedGroupName` to decrypted group metadata before
recipient key use. Custom names require `readEncryptedName`; creation requires
`metadataAccess`. See the [SDK guide](../../../../docs/developer/client-sdk.md).

[`submitJournaledPrincipalMutation`](organizations/principalMutations/principalMutationJournalSession.ts)
saves exact principal requests before HTTP;
[`recoverJournaledPrincipalMutation`](organizations/principalMutations/principalMutationJournalSession.ts)
resolves saved work before authoring again. The [`Tearleads`](../Tearleads.ts)
runtime supplies this for compound and standalone organization policies, group
creation, and group deletion.
[`AuthoredPrincipalMutation`](../data/principals/principalMutationJournalShape.ts)
binds each operation kind and route;
[`PrincipalMutationResponse`](organizations/principalMutations/principalOperationReceipt.ts)
is the receipt union. Custom `submit` callbacks must dispatch every
authenticated kind to its matching route: `compound`, `organization`,
`group-create`, or `group-delete`. Missing kinds are invalid. Preserve
unreadable work until the host explicitly discards it. Both nullable and result
methods for all four operations may throw
[`PendingPrincipalMutationError`](../data/persistence/principalMutationJournalRepository.ts)
or
[`PrincipalMutationOutcomeUnknownError`](organizations/principalMutations/principalMutationJournalSession.ts).
Hosts inspect saved work with
[`readJournaledPrincipalMutation`](organizations/principalMutations/principalMutationJournalManagement.ts)
and explicitly stop its retries with
[`abandonJournaledPrincipalMutation`](organizations/principalMutations/principalMutationJournalManagement.ts),
acknowledging that it may have committed. `Tearleads.organizations` exposes
`readPendingPolicyMutation`, `retryPendingPolicyMutation`, and
`abandonPendingPolicyMutation` for host controls; Org Manager provides retry and
explicit stop-retrying actions. Unreadable inspection throws
[`UnreadablePrincipalMutationError`](../data/principals/principalMutationJournalRecord.ts)
with an opaque record identifier.
[`discardUnreadableJournaledPrincipalMutation`](organizations/principalMutations/principalMutationJournalManagement.ts)
and the facade's `discardUnreadablePolicyMutation` discard only those unchanged
local bytes after explicit unknown-outcome acknowledgement; they never submit
unreadable work.

## Facade Taxonomy

| Facade | Classification | Notes |
| --- | --- | --- |
| `backup` | Platform runtime | Streamed `.tbu` local SQLite and attachment backup export/restore, PBKDF2-SHA-256 + per-chunk AES-256-GCM authenticated framing (with optional synchronous `chunkCipher` [`BackupChunkCipher`](../data/backup/backupCrypto.ts) for native hosts), strict format-version refusal, DDL/principal validation, and terminal security-anchor merging. |
| `blobs` | Platform runtime | Encrypted blob upload, hydration, decryption, and local byte-store helpers. |
| `containers` | Platform runtime | Container mutation planning, remote operations via [`ContainerMutationService`](containers/containerMutationService.ts) (create/share/move/revoke/rekey; one per runtime snapshot), and KEK-history recovery: [`rebuildKeyringEntriesFromLog`](../data/documents/shared/containerKek/keyringLogWalk.ts) walks the kek-log bridge chain, [`recoverKeyringEntryFromWraps`](../data/documents/shared/containerKek/keyringRebuild.ts) recovers a severed epoch from a retained envelope, and `rekeyRemoteContainer` with `keyringEntriesOverride` seals the repaired keyring once ids match verified lineage (outdated overrides throw [`ContainerKeyringOverrideStaleError`](containers/child/rekey/keyringOverrideLineage.ts)). Principal rotations rematerialize group grants against the current head, wrapping only the current epoch (`principal-key-unreachable` for older epochs). Rotations refused with `container_descendant_rekeys_required` resubmit once carrying named descendant rekeys, signed parent-first; a share repairs a lazily stale chain first. [`classifyContainerWriteRefusal`](containers/writeRefusal.ts) separates retryable [`ContainerKekRepairRequiredError`](../data/documents/shared/containerKek/containerKekCurrency.ts) from [`ContainerKekRepairInaccessibleError`](../data/documents/shared/containerKek/containerKekCurrency.ts) and [`ContainerAuthorAccessError`](../data/containers/shared/authorAccess.ts). Local depth violations throw [`ContainerPathTooDeepError`](../data/containers/shared/containerPathLimits.ts) (`container_path_too_deep`); server depth or [`ContainerCarriedRekeyLimitError`](../data/containers/shared/containerPathLimits.ts) (`container_carried_rekey_limit_reached`) refusals abandon queued container moves. |
| `documents` | Platform runtime | Document creation, persistence, sync (including the headless `RemoteDocumentService.syncRemoteDocument` boundary, a service bound to one runtime snapshot's API client, executor, encapsulation secret key, and `isRemoteSyncBlocked`: require `validateIncomingUpdates`, normally backed by [`validateDocumentSyncUpdateImports`](../data/documents/shared/sync/documentSyncImportVerdicts.ts), before durably applying a page; the pass fails when it returns no verdicts (it returns [`DocumentSyncImportVerdicts`](../data/documents/shared/sync/documentUpdateVerdict.ts): the updates to void, which the pass skips and reports in `voidedUpdates`; the updates it deferred once its per-page rebuild budget was spent, which the pass leaves unapplied and pulls again by setting `hasIncompletePull` with no continuation; and, behind a Loro runtime failure (`runtimeFailures`, counted toward three process lifetimes), the held updates, which the pass leaves unapplied and reports with `hasHeldPull` and no continuation and no immediate pass; `knownVoids` maps updates this device already voided under the same judge and key to their void stage, and they stay void without a Loro call, while `runtimeAttempts` carries unsettled runtime failures; a caller that must apply every update fails on any void or unjudged update with [`assertNoVoidedDocumentSyncUpdates`](../data/documents/shared/sync/documentUpdateVerdict.ts), which returns the verdicts); repair ancestor KEKs parent-first before writes, using `rekeyContainer` for bounded prefixes beyond the inline limit; abandon as `inaccessible`, keeping the writes queued, when the stale ancestor is one the writer cannot re-key; `buildContainerRekeys` can override this planning; stale-policy retries rebuild signed material; schedule another bounded pass for `hasDeferredPendingUpdates` or `hasIncompletePull`; and use [`readPullContinuation(result.response)`](../data/documents/shared/sync/syncPagination.ts) as the next `pullContinuation`; built-in stores persist it), projection keys, document link-set helpers, local orphan/blob maintenance, and the discard-to-shell escape hatch for documents whose queued writes can never sync. |
| `container-contents` | Platform query and runtime | Container tree projections, encrypted primary-document preferences (`setContainerPrimaryDocument`), membership-aware primary lookup (`loadContainerDocumentSummary`), kind-filtered sidebar windows, [container-view contracts](../../../../docs/developer/client-sdk/container-views.md), document discovery, document links ([`DocumentContainerProjectionRepository(execSql, now?)`](../data/persistence/container-contents/documentContainerProjectionPersistence.ts), whose `ensureSchema()`, `listLinkedContainerIds(documentId)`, and `replaceDocumentLinks(documentId, containerIds, options?)` replaced the removed `initializeDocumentLinksSchema`, `listDocumentLinkedContainerIds`, and `replaceDocumentLinks`), client-side hybrid FTS5 local document and container search ([`searchLocalDocuments`](container-contents/search/searchDocuments.ts), [`ensureContainerSearchSchema`](../data/persistence/container-contents/containerSearchIndexPersistence.ts), and [`syncContainerSearchIndex`](../data/persistence/container-contents/containerSearchIndexPersistence.ts), exposed through `containerContents.searchDocuments` and `containerContents.ensureDocumentSearchIndex`), client-side local calendar projection indexing, range queries, and hybrid FTS5 item search ([`listLocalCalendarSources`](container-contents/calendar/queryCalendar.ts), [`queryLocalCalendarItems`](container-contents/calendar/queryCalendar.ts), and [`searchLocalCalendarItems`](container-contents/calendar/searchCalendar.ts), exposed through `containerContents.ensureDocumentCalendarIndex`, `containerContents.listCalendarSources`, `containerContents.queryCalendarItems`, and `containerContents.searchCalendarItems`), identity-wide pending-write diagnostics, compact attribution diagnostics, lazy paginated attribution ranges, and sync-state helpers, including [`ContainerSyncWatermarkRepository(execSql, now?)`](../data/persistence/container-contents/containerSyncWatermarkPersistence.ts), whose `loadWatermark(lane)` and `saveWatermark(lane, watermark)` replaced the removed `loadContainerSyncWatermark` and `saveContainerSyncWatermark`. Product UI routes, panels, menus, and selection state belong in [`packages/app`](../../../app/). |
| `organizations` | Platform organization administration | Transactional local directory, group-summary, group-membership, grant, policy-head, user-detail, and separately reconciled durable data-usage projections; a read-only on-device data-usage measurement; [admin-only pending blob deletion snapshots](../../../../docs/developer/client-sdk/public-api.md#pending-blob-deletion-snapshots); opaque feed cursors; exact-head history from verified principal-policy storage; ID-only user membership mutations; the session user's own membership list and per-organization sync pauses, which hold a paused organization's uploads and downloads and keep its local copy until the user resumes; verified principal-policy mutation helpers; organization-scoped system-container slot helpers; sync-billing reads; direct Stripe checkout; server-authoritative native-purchase eligibility; and verified, explicitly organization-scoped native-subscription claims chosen after receipt verification by the atomic `PurchasesCapability.moveNativeSubscription` flow. Its destination-preparation callback runs outside the bounded server-claim deadline and durably replays one fresh restore organization across reloads until completion. Org Manager screens and labels belong in [`packages/app`](../../../app/). |
| `principals` | Platform runtime | Verified online/offline policies with durable identity trust and [history recovery](../../../../docs/developer/principals/principal-history-recovery.md). |
| `registration` | Platform runtime | Atomic bootstrap. A provisioned container’s `slotNamespace` and organization ID determine its system slot. `RegistrationApi.registerUser` requires the organization metadata container at argument 13; omitted roster arguments 11–12 and arguments 14–15 are `undefined`; argument 16 is the agreed `acceptedLegalTermsVersion`, and a refused revision throws `LegalTermsOutdatedError` when the optional `getRequestFailure` reports it. |
| `root` | Platform operator administration | Root-only identity lookups for internal staff: identities by fingerprint prefix, user ID, or root flag, identity detail with live sessions and device chain size, each identity's organizations, organizations by exact ID, organization detail with persisted billing/provider state and the latest 50 billing events, paged organization rosters linking back to identities, synced data usage and organization usage reports, [pending blob deletion snapshots](../../../../docs/developer/client-sdk/public-api.md#pending-blob-deletion-snapshots), a cross-organization ops-health report of seat-sync, trial-expiry and purge trouble, scheduled jobs with their schedules, run history, and each run's steps and captured output (`listRootJobs`, `listRootJobRuns`, `loadRootJobRun`), each organization's stored RevenueCat webhook deliveries and a report of unmatched or ignored ones, the paged root audit trail, optionally narrowed to one identity or organization, and suspending or lifting a non-root identity (`suspendRootIdentity`, `liftRootIdentitySuspension`). Locally gated on the session's server-reported root flag; the API enforces access. Root console screens belong in [`packages/app`](../../../app/). |
| `sync` | Platform runtime | Shared sync coordinator helpers and organization-scoped remote-state reset/recovery inputs. `SyncLaneConfig.priority()` ranks eligible work within a phase: lower finite values first, default zero, with fair rotation among ties. A throw or nonfinite result uses zero. |

Name SDK facades after platform state; keep product names in the app. For
example, the SDK exports [`workflows/organizations`](organizations/), while the
app keeps `OrgManager` provider, route, and screen names in
[`packages/app`](../../../app/).

`bun run lint:architecture` guards this taxonomy by rejecting product window
vocabulary in SDK TypeScript source and by checking that this table lists every
workflow facade aggregated by the root SDK entry point once.

## Containers

Container mutation API implementations must provide
[`ContainerReciteApi`](../data/containers/shared/reciteApi.ts). Acknowledged
mutations schedule a bounded, best-effort pass over already-held verified
descendants: eight attempts per pass, spaced 250 ms apart, with no fetches,
retries, or blocking of the original operation. A re-cite advances the manifest,
not key material or grants. The pass is process-local and cancellation-aware.
Container mutation facades require `reportSecurityIncident` for contradictory
background acknowledgements. Re-citation stops at prior epoch 512, reserving
half of the API's 1,024-entry same-KEK history for ordinary writes. Organization
grant revocation requires a live `stillCurrent` guard. The client facade binds
it, and group rematerialization cascades, to the captured session, organization,
signing identity, and database lifetime.

Container purge and Empty Trash first wait for the container and document moves
this device queued inside their scope: until the server accepts a move, the
scope cannot prove what it would destroy. The store requests a structural sync
pass and waits until the moves settle, a pass it requested leaves one queued or
parked, a 30-second ceiling passes, or `signal` aborts. `onMoveSettlement`
reports `"waiting"`, then `"unsettled"` if the wait ends with a move still
queued; that purge resolves `false` without deleting anything. Each unsettled
ending, and each accepted container move that a replay leaves queued, reports
through `util.logError` with a fixed message and no identifiers.

A queued container move settles even when the server accepted it and this
device lost the result: a stale pass, a failed acknowledgement, or a failed
local settlement reports and asks the lane for another pass after 1, 5, then 30
seconds. Its replay verifies the folder's writer projection first; when the
verified head already sits under the destination, it settles the intent from
that head and posts nothing, so a lost response costs no second key rotation
and does not wait for a reload.
[`formal/tla/local-trust/ContainerMoveReplay.tla`][file-1] models the replay.

Custom hosts that construct a container-contents store directly must pair
`createContainerContentsStoreWorkflowRuntime(...)` with a
[`ContainerContentsRootAdopter`](container-contents/runtime.ts). The narrower
store runtime keeps stale-root recovery capability compile-time required;
general query workflows use `createContainerContentsWorkflowRuntime(...)`.

The device-first read/write/reconcile seam lives outside the workflow facades.
`tearleads.deviceFirst.open()` binds the locally durable per-scope container
mutation store to [`src/stores/local-projection`](../stores/local-projection/)
(synchronous reads) and [`src/sync/reconciliation`](../sync/reconciliation/)
(background remote discovery). Product UIs consume that unified handle rather
than owning those modules or reopening the tree store independently. See
[device-first reads and writes](../../../../docs/developer/client-sdk/device-first.md).
Its `documentIndexes` runs the search and calendar backfills above whenever a
scope document is saved or deleted; see
[local document indexes](../../../../docs/developer/client-sdk/public-api.md#local-document-indexes).

### Retained folder recovery

`ContainerDocumentQueries.listRecoveryFolders` exposes the names and queued-work
counts of dormant metadata in the selected organization. `discardRecoveryFolder`
requires its exact revision token and returns false after concurrent edits or
rehydration. This explicit local action never deletes remote documents, and
unsigned discovery never calls it.
[`RecoveryFolder`](container-contents/recovery/folderRecovery.ts) is exported
from the SDK root.

`ContainerDocumentQueries.listRecoveryFolderMoveIds` lists queued folder moves
whose local destination parent is unavailable. Recovery uses it to distinguish
local work from shared folders with inaccessible parents.

`ContainerDocumentQueries.recordContainerDocumentListing` replaces
`saveContainerDocumentWatermark`: it stores a listing's cursor and settled mark
([`ContainerDocumentListingRecord`](container-contents/documentDiscovery/documentDiscoveryTypes.ts),
a root export) in one statement, so a lane a reload cut short stays
[owed](../../../../docs/developer/client-sdk/device-first/architecture.md#owed-document-lanes).

### Explorer hydration and pending downloads

Explorer queries omit remote document shells until content is present, including
paginated counts. Explorer requests direct summaries with
`loadDocumentSummary(id, { requireHydrated: true })`; ordinary identity reads
still include shells. Orphan-route identity checks use the scoped
`loadOrphanedDocumentSummary` read before requesting `requireHydrated: true`
content. `ContainerNode.metadataReady` is false for remote folders awaiting
metadata; consumers can hide these nodes without removing their sync
registrations. `containerContents.documentQueries()` exposes
`listPendingDownloads()`
([`PendingDownloadQueueItem`](container-contents/documentQueries/pendingDownloads.ts))
for known document and folder metadata pulls with durable errors, and first file
downloads: a slot a synced document records with no local row or pending upload
(`objectKind: "attachment"`), which `documents.retryDownload` retries. The queue
does not estimate undiscovered objects or blob reads.

## Documents

[`deriveStableDocumentId(localId)`](../data/documents/shared/stableDocumentId.ts)
derives the first-creation ID, and `SELF_CONTACT_DOCUMENT_ID_PREFIX` names the
shared canonical prefix for personal "Me" contact local IDs. Persisted remote
and recovery IDs take precedence. See
[document identity](../../../../docs/developer/client-sdk/public-api.md#document-identity).
[`loadPersistedDocumentContent`](documents/historyContent.ts) returns a detached
document for inspection.
[`openDocumentHistory`](documents/history/documentHistory.ts),
`readFoundingUpdate`, `verifyHistory`, and
[`verifyDocumentHistorySnapshots`](documents/history/documentHistoryVerification.ts)
read [history](../../../../docs/developer/client-sdk/document-history.md). Views
displaced by a relink go read-only (`relinkedElsewhere`) until reopened.

The documents facade supports client-local `historyVerification: true` reads
via `RemoteDocumentService.syncRemoteDocument`. Consumers must start at a null
version vector, send no writes, validate each bounded page in scratch state,
and publish only after the retained frontier validates. History verification
and founding-update inspection are the reference consumers; ordinary sync omits
the flag. Callers can handle
[`DocumentRawHistoryUnavailableError`](documents/syncPlan/syncContentKeys.ts)
by its stable code and numeric epoch without parsing an integrity message.

Hosts creating `.env` file documents use the SDK-owned `ENV_FILE_*` kind and
field names with [`parseEnvFileText`](../data/documents/envFile.ts), so the app
and CLI write one shape.

Document stores and container metadata report incoming-update quarantines
through the optional `util.logError(message, error)` callback after recording
the durable failure. The `Tearleads` client supplies its host logger; direct
runtime consumers can provide their own. Preserve the original `Error` for host
diagnostics and apply privacy filtering there. Identical repeats within a live
document do not call the host again. Stale generations do not report, and
logger throws or rejections do not replace the quarantine.

Document stores report failed local writes through the same callback. The write
chain swallows its errors so an un-awaited edit cannot reject, which would
otherwise leave a failed content, row, or attachment persist invisible; the
store passes the original `Error` to `logError`, suppressing an identical repeat
per store and treating a vanished database as teardown rather than a fault. A
text, structured-field, or row persist that the SQLite worker refused behind
another tab's transaction is logged locally instead and queued again on a
timer; other write sites still report the refusal. The
container-contents local refresh and the link/unlink/move/purge choke point
report the same way, alongside their local log line and without changing their
failure contract. A thrown container share reports before it rethrows. Hosts
filter their own catches with the documents facade's
[`isDatabaseUnavailableError`](../data/sqlite/availability/databaseUnavailable.ts)
and the containers facade's
[`isProjectionVerificationCancelledError`](../data/keyingProjectionVerification/types.ts),
both exported from the SDK root.

### Persistence adapters

Custom [`DocumentsPersistence`](../data/persistence/documents/types.ts) adapters
implement the atomic create, enqueue, queue-merge, commit, snapshot-load,
hydration, removal-marker settle, and orphan-blob contract in
[custom document persistence](../../../../docs/developer/client-sdk/custom-document-persistence.md).
Create and commit store supplied `attachmentNames` with the document projection.
Maintenance uses `orphanBlobs` to retain bytes until their last reference is
removed;
[`reclaimDocumentOrphanBlobs(runtime, persistence)`](documents/attachments/orphanBlobReclaims.ts)
awaits the run. An adapter that implements the optional `installPeerRebase` lets
the document store recover from a peer or dependency refusal by a rebase onto a
fresh peer or a relay of lost operations; else the refusal is terminal. A host's
own [`DocumentPeerRebaser`](documents/sync/remoteDocumentSyncPass.ts) receives
the refusal as a
[`PeerRefusal`](../data/documents/shared/sync/peerRefusalRecovery.ts), whose
`kind` is a
[`PeerRefusalKind`](../data/documents/shared/sync/peerRefusalRecovery.ts).

### Deferred initial update

Explorer sets `DocumentStoreOpenOptions.deferInitialUpdate` to queue an empty
marker and carry the birth in the first attachment update. A failed attach
queues the birth. Advancing the marker, reset, failed initialization, or
`attachFiles([])` releases the hold. Store factories take these options
and `remoteSyncMode` in the trailing
[`DocumentStoreOpenOptions`](../stores/documents/types.ts). Seed within the
active organization. A verified purge returns `"purged"`.
`documents.createSeeded` commits fields, rows and attachment metadata together.
Upload with [`resolveDocumentCreateAuthor(runtime)`](documents/author.ts) and a
null expected binding to require a vacant slot at commit.
[`createDocumentHeadLinkSetLoader(runtime)`](container-contents/tombstones/documentTombstoneEvidence.ts)
verifies placement by document ID.

### Queued local writes

Unguarded, non-deferred field writes coalesce once later patches cover every
field; text writes coalesce to the newest value. See
[`hasPendingLocalDocumentWrites`](../../../../docs/developer/client-sdk/public-api.md#unsaved-document-writes)
and [`stillCurrent` admission](../../../../docs/developer/client-sdk/public-api.md#host-controlled-mutation-admission).

### Runtime restart

[`prepareRuntimeRestart`](documents/sync/runtimeRestart.ts) drains Loro read
windows before a host's reload. See
[runtime restart](../../../../docs/developer/client-sdk/runtime-behavior.md#runtime-restart).

### Persistence notifications

[`PersistedDocumentListener`](../stores/documents/types.ts) supplies a summary
and `placementChanged` flag. Creates, identity changes, and structural relinks
set it and invalidate in-flight reads. Ordinary content saves allow an initial
read before the trailing refresh. See
[document links](../../../../docs/developer/client-sdk/document-links.md).

### Remote deletion

Remote document deletion commits its verified terminal purge checkpoint in the
same local transaction as the matching document teardown. An interruption,
stale store generation, or identity replacement leaves both operations
uncommitted so the current generation can retry the retained proof. The public
entry point is `tearleads.containerContents.documentLinks().purgeDocument({
note })`. A remote document must have exactly one remaining container link;
recursive container purge unlinks any additional in-subtree links before
calling it. `null` means the purge was refused or could not be verified, and
callers must retain the local document. Recorded readers get signed genesis
history and its container/policy dependencies; purge-path access alone reveals
a terminal snapshot. The SDK authenticates before enforcing local pins, then
reuses the proof without a checkpoint-floor retry. Deletion requires an exact
pin or signed transitions from a pin or genesis. Missing history without a pin
defers deletion without an incident; snapshots cannot advance existing pins.
Later container pins fail closed because ancestry cannot order the separate
purge signature. Lost-response purge retries use this same flow.

Principal dependencies arrive as `policyEvidence` sources and signed directory
bindings. Built-in purge and remote deletion handlers use the private paged
resolver. Baseline recovery can retain checkpoint inclusion proofs but does not
compare or advance trust until the complete terminal proof authenticates. The
final transaction pins those verified observations and registers the
identity/database lease through the outer commit, including when a caller
performs document teardown after the nested proof commit. Hosts supplying
standalone purge handlers must forward the same resolver and `stillCurrent`
predicate used by their sync workflows. When local policy pins are newer than
the purge sources, the resolver's `resolveReference` capability connects their
ancestry with `preferLocalHistory`. It reuses private local proofs before
authorized online paging. Those recovered heads are checked for currency and
never admitted by the purge.

## Sync

The `sync` facade exposes read-only snapshots of the scope's coordinator lanes
([`getDomainSyncCoordinatorSnapshot`](../data/sync/syncCoordinator.ts),
[`subscribeToDomainSyncCoordinator`](../data/sync/syncCoordinator.ts)) and
finished downloads, newest first, recorded whether or not a view is open
([`getDomainDownloadHistorySnapshot`](../data/sync/downloadHistory.ts),
[`subscribeToDomainDownloadHistory`](../data/sync/downloadHistory.ts),
[`clearDomainDownloadHistory`](../data/sync/downloadHistory.ts)), for host
diagnostics and UI that must not touch coordinator internals or policy.
[`getOrCreateDomainDownloadHistory`](../data/sync/downloadHistory.ts) mirrors
[`getOrCreateDomainSyncCoordinator`](../data/sync/syncCoordinator.ts), and
[`getRuntimePeerSeed`](../data/sync/crdtPeerSeed.ts) supplies the device-scoped
CRDT peer seed shared between document stores and co-located Rust engine hosts,
and [`rotateRuntimePeerSeed`](../data/sync/crdtPeerSeed.ts) rotates it whenever
a scope's local database is wiped so a recreated database never reuses an old
CRDT peer ID from counter 0.

[`clearRemoteSyncState(execSql, { organizationId })`](sync/remoteReset.ts)
clears remote-derived rows, child/document cursors, and the global root-list
cursor while retaining local Loro history, principal-policy checkpoints, and
access-manifest checkpoints. A post-purge reset takes replacement org/root ids
and `idDerivationSecret` via `replacement` to derive fresh container/document
ids across owner devices. `session.recoverPurgedOrganization` verifies signed
replacement intent, surfaces
[`PurgedOrganizationRecoveryBillingRequiredError`](../client/session/sessionRecoveryErrors.ts)
until billing is sync-eligible, rebinds retained data, and finalizes the
default org pointer.

Workflow code consumes the resolved `runtime.state.online` value. Host-level
network detection and any manual online/offline override belong to the SDK
`tearleads.network` runtime state, not individual workflow facades.

## Blobs, Keys, and Identity

Document stores use the `blobs` facade's
[`BlobAttachmentService`](blobs/blobAttachmentService.ts) through
`runtime.blobAttachments`. Its `withExpectedDownloads(documentId, sizesBySlot)`
bounds verification reads to known file sizes. The facade also exports
[`createCoLocatedRustBlobStore`](../data/blobs/coLocatedRustBlobStore.ts) for
co-located Rust engine workers,
[`createLazyEncryptedBlobStore`](../data/blobs/encryptedBlobStore.ts) for async
keyring providers and [`wrapEncryptedBlobStore`](../data/blobs/encryptedBlobStore.ts)
with an optional synchronous `aead` ([`BlobChunkAeadCipher`](../data/blobs/encryptedBlobByteSource.ts))
backend for native hosts using a raw 32-byte key (call `blobStore.close?.()` on
teardown to wipe copied key bytes). Stores implement
[`BlobByteSource`](../data/blobs/blobContracts.ts) through `openByteSource` and
`writeByteSource` for replayable range reads and multipart uploads bounded by
the 5 MiB chunk size. Pass an abort signal to `withExpectedDownloads` to cancel
the verification transfers. Both `uploadDocumentAttachment` (reusing the
completed DEK-encrypted stage without re-uploading bytes, dropping any carried
`documentSync`, and firing `onAccessStateStaleRetry`) and
`detachDocumentAttachment` evict the cached writer projection, re-sign, and
retry up to `MAX_ACCESS_STATE_REFRESHES` times on
`409 attachment_access_state_stale`. Failed attachment binds emit
closed-vocabulary trace lines matching
[`BLOB_BIND_TRACE_PATTERN`](blobs/upload/bindTrace.ts) (composed via
`BLOB_BIND_TRACE_FRAGMENT`) through `BlobAttachmentCollaborators.log`.

The `blobs` facade exports the thumbnail contracts, and the
`documents` facade draws, reads, and backfills
[attachment thumbnails](../../../../docs/developer/client-sdk/thumbnails.md).

Local keyring variants, including WebView and PIN-code wrapping helpers, are
client-facade exports rather than workflow facades. Keep platform keychain
composition in [`client/`](../client/) so workflow modules stay focused on
domain operations. Hosts close a retired keyring through its optional `keyring.close?.()`
lifecycle contract so browser-backed variants can release their IndexedDB
connections; callers still dispose the sessions they own.

Seed phrase generation/import lives on the `tearleads.identity` client facade.
The phrase derives identity key pairs only; product backup/restore UX and any
session/container recovery metadata stay in host/app code.

The `tearleads.userIdentities` gateway's `createLink` encodes keys; `verifyLink`
checks before pinning as `link`; `resolveVerified` and `createLinkFor` require
direct `self`/`link` trust. Existing Members may use full-bundle
[roster vouching](../../../../docs/developer/client-sdk/trusted-user-identity.md#roster-vouching)
for group adds and read/write/admin shares, without pin promotion. New or
disabled enrollment still requires direct trust. Workflows use trusted bundles,
never raw API identities; `@tearleads/client-sdk/testing` is test-only.

Public founding-policy builders, `createOrganizationGroup`, and
`registerIdentity` require canonical `identityTrustDomain`; runtime services
supply it. [Identity contracts](../../../../docs/developer/client-sdk/public-api.md#principal-identity-contracts)
define full commitments, scoped pin reads (never admission), bounded vouching,
and reset-only deployment. Helpers stay private; policy signers stay staged.

Trust-boundary failures are terminal and feed the client-owned
`tearleads.securityIncidents` ledger. Workflow runtimes receive only its
internal reporter; they cannot clear the durable table. Equivalent detections
increment a repeat count, and each trust domain retains its 1,000 most recently
detected rows. Network and SQLite availability errors are not incidents.
Incident rows exclude exception messages, ciphertext, and decrypted values, and
remote-state reset does not erase them.

## Organizations

Organization billing views expose subscription ownership and direct
cancellation availability in the billing snapshot. The management URL read
returns only the native store link; it does not gate inline Stripe
cancellation. Provider-neutral purchase errors live in
[`client/billing/purchaseErrors.ts`](../client/billing/purchaseErrors.ts),
outside the organization workflow facade; callers can distinguish retryable
identity races from provider stalls that require an app restart. Direct
checkout's form reports billing email, readiness, and load failure through
`mount`'s callbacks; its subscription starts at Pay via `session.confirm`.

Organization directory, group-summary, state-hash-bound membership, grant, and
policy-head rows are presentation projections. The SDK reconciles them through
the strict version 6 organization read-model feed, refusing any other version,
and keeps the opaque cursor in the same SQLite transaction as each applied
page. A retained-log cursor gap atomically replaces the affected organization's
projection from a new snapshot.

Organization data usage stays outside that feed because content and blob
writes do not share its administrative cursor. The SDK stores the strict
aggregate in a requester-scoped SQLite projection, paints it locally, and
single-flights canonical revalidation. Transient failures retain the
last-known-good projection; authoritative access loss purges it. If SQLite
rejects the purge transaction, the current executor still fails closed in
memory; physical rows can remain until a later successful canonical reconcile
replaces or removes them.

Grant lists, group containers, and user details are derived from this local
projection. User-detail group reachability is cycle-safe and traverses hidden
groups before filtering the displayed group catalog. Encrypted org/group labels
use a separate root with Admins/admin and Members/read grants. Container names
are joined from local encrypted metadata. Group containers repaint
independently from the local grants lane. State-hash and member-count checks
prevent torn local views, but do not make presentation rows authoritative.
`isSelf` is derived from the active user, while `isOrgAdmin` is
requester-scoped and UI-only. Members changes never touch the organization
profile; provisioning commits it. Directory users carry `twoFactorRequired`,
which an administrator sets with
[`setOrganizationRosterTwoFactorRequired`](organizations/readModel/index.ts).
The API enforces it: a session of that member without a second factor gets 403
`organization_two_factor_required` from the organization's routes. Unlike an
access denial, that keeps the projection, and refused writes and moves stay
queued; `twoFactor.enable` re-requests the scope's sync lanes. See
[two-factor sign-in](../../../../docs/developer/client-sdk/local-keyring.md).

On-device data usage
([`measureOrganizationDeviceDataUsage`](organizations/readModel/deviceDataUsage.ts),
exposed as `Organizations.loadDeviceDataUsage()`) is a read-only measurement,
not a projection: one SQL statement sums the stored bytes of the organization's
documents (record keys, history checkpoint and tail, projected text) and of the
files this device holds for them. Documents are attributed through their
container, or the projection's last-known organization, and folder metadata
through its container or dormant marker. Categories follow the server's
first-match rules, keyed by server document id. Files are pending uploads and
downloaded attachments, without detached rows, counted once per storage key.

Group mutations are authorized through the verified reserved `Admins` policy.
Before committing a principal rotation, the client derives the complete
container batch from verified writer projections; the API atomically rejects
any transition that leaves a stale principal pin. Policy mutation receipts name
the committed head; the client refuses any other head than its authored state's
and rebuilds the current artifacts from its request. Built-in member changes
and group revocation use bounded current evidence and atomically retain
authenticated progress. The public
[`OrganizationGroupMutationReceipt`](../client/organizations/organizationsTypes.ts)
is that head acknowledgement; standalone complete-bundle utilities keep their
own contracts. `addUserToGroup` and `removeUserFromGroup` return
[`OrganizationGroupMutationResult`](../client/organizations/organizationsTypes.ts):
that receipt as `.receipt`, plus `.directoryAndGroups`, the read model
reconciled after the commit (`undefined` when declined offline), which callers
apply instead of reading it again. See
[current mutations](../../../../docs/developer/principals/principal-current-mutations.md).

### Policy history

`loadGroupPresentationDetails(groupId, beforeVersion?)` combines local members
with up to 32 authenticated history entries on the first page; older-page calls
return `members: null` without a member read.
`policyHistory.nextBeforeVersion` is an exclusive cursor for older entries, or
null at genesis. Each page verifies index proofs against a privately
authenticated prefix and retains its real predecessor for membership diffs. The
projected head bounds the displayed history even when local recovery has
already verified a newer head. Group history requires private paged recovery;
without custody it is unavailable, and no complete-bundle fallback exists. Raw
responses are never rendered.

`Organizations.loadPolicyHistory(beforeVersion?)` likewise selects 32
organization entries and an authenticated predecessor. Compact roster-scoped
history sources prove the exact referenced group states, including deleted
groups, without importing complete group snapshots or admitting their
checkpoints. Its optional cursor is exclusive; older-page failures preserve the
visible rows. This organization view requires private paged recovery from the
host.

Organization policy history details are derived in memory from existing signed
records returned by `GET /organizations/:organizationId/policy-history`, bound
to the exact selected organization state hash. Historical directory payloads
are checked against their signed hashes, and group membership/grant snapshots
are verified against every referenced directory head. This read endpoint is
available to current organization members, including non-admin members.
`OrganizationPolicyHistoryEntry.groupChanges` describes group creation,
deletion, membership, grants, and key rotation; `null` means the additional
evidence is unavailable. The exported
[`OrganizationPolicyGroupChange`](organizations/policyHistory/policyHistoryTypes.ts)
and
[`OrganizationPolicyGrantChange`](organizations/policyHistory/policyHistoryTypes.ts)
types describe those details. They are not persisted: there are no database
columns, decrypted name snapshots, or stored summaries for them. A memory cache
reuses verified details at the same head within the current identity/database
scope; access-generation changes invalidate cached entries. The app resolves
current group names and roster profile names through existing local projections;
missing or deleted names fall back to identifiers. Offline history retains its
verified policy entries and reports unavailable group details explicitly.
Authoritative access denial purges organization presentation through the
access-revocation path.

## Registration

Registration validates local identity public keys before the API call and pins
only the server-confirmed user. The session facade returns
[`SessionRegistrationRefusal`](../client/session/sessionIdentityTrust.ts)
(`status: "identity-already-bound"`, `userId`) when the device already binds
that key, distinct from an unconfirmed `null` result. Hosts should try login,
and explain that an intentional environment reset requires clearing local app
data if that recovery cannot find the account.

## Principal History Recovery

Standalone document and container runtimes require private
`withPrincipalHistoryProtection: PrincipalHistoryProtectionLease` for built-in
history recovery. The view's `principalPolicies`
([`PrincipalPolicyService`](principals/principalPolicyService.ts)) holds it for
store and derived-document adapters without exposing the callback. This includes
[current group sharing](../../../../docs/developer/principals/principal-current-sharing.md).
Hosts own key cleanup and lease invalidation on authority/storage changes, as
specified in the principal-history recovery guide.

[`recoverProjectionPolicyHistory`](principals/publicHistory/recoverProjectionPolicyHistory.ts)
resolves compact projection sources into verified historical authorization
selections. Standalone hosts provide private local protection, the projection's
manifest references, trusted identity resolution, and a lifetime predicate.
Attach it through the policy warmer's `resolveProjectionHistory` capability and
return the same lifetime predicate with the selections. Projection verification
rechecks that lifetime and the latest local pins at final admission. Historical
selections never advance current-policy checkpoints or become current key
material. Attachment detach, hydration, retained-wrap checks, and relinking
accept the same private policy warmer and operation-lifetime guard; the document
store supplies both.

[`retainAcknowledgedPrincipalCurrents`](organizations/principalMutations/retainAcknowledgedPrincipalCurrents.ts)
atomically retains exact policy receipts, authenticated resumable progress,
checkpoints, and signed-grant retirements. It requires the captured predecessor
and a consistent durable pin. An `initialGroup: true` entry instead verifies a
genuine group genesis with version one and no predecessor, paired with its exact
signed directory successor. Both publish atomically, and existing checkpoint or
prefix conflicts still fail; see
[current mutation primitives](../../../../docs/developer/principals/principal-current-mutations.md).

[`captureAcknowledgedPrincipalPredecessor`](principals/acknowledgements/acknowledgedPrincipalPredecessor.ts)
captures sealed evidence before sending the mutation. Each acknowledgement
requires this
[`AcknowledgedPrincipalPredecessor`](principals/acknowledgements/acknowledgedPrincipalPredecessor.ts)
in `predecessor` (null only for a newly created group). A newer authenticated
prefix must prove the exact receipt belongs to its history; its progress and
checkpoint remain monotonic. Concurrent local publication retries retention
without resubmitting the request. The public
[`AcknowledgedPrincipalCurrentInput`](principals/acknowledgements/acknowledgedPrincipalCurrents.ts)
and
[`AcknowledgedPrincipalCurrentRetirement`](../data/persistence/principalCurrentAcknowledgementPersistence.ts)
types describe batch inputs and signed-grant retirements.

## Devices And Pairing

`tearleads.devices` manages the signed-in user's device chain (`list`, `rename`,
`updateDescriptor`, `remove`), public-key pairing approval (`inspectPairing`,
`approvePairing`), seedless pairing initiation (`startPairing`, `pollPairing`,
`finishPairing`, `cancelPairing`), and explicit seed-phrase cold recovery
(`recoverWithSeedPhrase`). Each device may carry a sealed `UserDeviceDescriptor`
(platform and operating system) that pairing reports, approval confirms, and
registration and recovery set for the install itself; any active device may
correct it later. Private device keys generated for pairing remain inside the
SDK; paired and recovered installs persist a v2 `DeviceBackedIdentityKeyPackage`
(`RootPublicIdentity`, `RootIdentityKeyPackage`,
`DeviceBackedIdentityKeyPackage`) with no root private keys or recovery phrase.
See [public API](../../../../docs/developer/client-sdk/public-api.md#devices).

## API Request Counts

`tearleads.apiRequests` exposes in-memory HTTP attempt counts by identity and
endpoint. Hosts can retain an `ApiRequestMetrics` store across client
lifetimes. See the
[SDK request-count contract](../../../../docs/developer/client-sdk/runtime-behavior.md#api-request-counts)
for snapshot, subscription, reset, lifetime, and transport-outcome semantics.
`tearleads.subscribeApiNetworkFailures(listener)` reports each request that got
no response, except plain cancellations, with the transport's secret-free
details and returns an unsubscribe handle; see
[API network failures](../../../../docs/developer/api/api-network-failures.md#reporting-to-sentry).

## Sync Refusal Classification

[`syncAttention.ts`](../data/sync/syncAttention.ts) defines the closed
`SyncAttentionCategory` (`SYNC_ATTENTION_CATEGORIES`) and `SyncRefusalCode`
(`SYNC_REFUSAL_CODES`) taxonomy plus `classifySyncRefusalCode`,
`isSyncRefusalCode`, `parseSyncRefusalCode`, and `LocalSyncNotice` /
`LocalSyncNoticeKind`. Durable refusal codes persist on
`documents.sync_failure_code` and `local_intents.failure_code`, while
device-local notices (`local_sync_notices`) record auto-reverted container
moves. Refusal state surfaces through `PendingWriteQueueItem` (`category`,
`primaryRefusalCode`), `PendingWriteQueueOperation` (`category`,
`refusalCode`), `ContainerDocumentObjectSyncState` (`status: "blocked"`,
`category`, `refusalCode`), `DocumentInfoLocalDetails`, and `RecoverySummary`
(including detached-organization orphans/folders and store-safe escape hatches
`discardOrphanedDocument`, `discardLocalOnlyDocument`, `cancelDocumentMove`,
`cancelContainerMove`, `discardBlockedContainerCreate`, and
`copyDocumentToContainer`).

## Rust Engine Client

The root entry point also exports the host-agnostic reactive
[`EngineClient`](../engine/engineClientTypes.ts) (`createEngineClient`,
`createBrowserRustEngineClient`, `createWorkerEngineTransport`,
`createDirectEngineTransport`, `createRemoteEngineTransport`,
`deriveRemoteEngineBlobKey`) over the Rust engine ViewModel slice protocol,
keeping worker, remote native bridge, and in-process native hosts behind one
command and slice-subscription contract — including device-first container and
document mutations (`createChildContainer`, `ensureSystemContainer`,
`renameContainer`, `setContainerIcon`, `moveContainer`, `cancelContainerMove`,
`discardBlockedContainerCreate`, `deleteContainer`, `purgeContainer`,
`emptyTrash`, `relinkDocument`, `restoreDocumentContent`), confirmed root
listing refresh (`syncRefreshRootLane`), and opt-in local seeding/verification
(`seedVerifyLocal`, plus `seedLocalContinuity` and `seedLocalSyncRefusals`,
disabled by default in direct/remote transports and Rust's non-escalatable
policy across hosts unless opened with `allowLocalSeeding: true`);
`@tearleads/client-sdk/sqlite`
exports `deleteBrowserRustEngineDatabase` (and
`DeleteBrowserRustEngineDatabaseOptions`) for unopened OPFS vault purges.

[file-1]: ../../../../formal/tla/local-trust/ContainerMoveReplay.tla
