# Client SDK: Public API

Part of the [client SDK guide](../client-sdk.md).
See [sign-in lifetime](runtime-behavior.md#sign-in-lifetime) for host cleanup.

## Pending blob deletion snapshots

The SDK exposes read-only root and organization-admin queues through
`tearleads.root.listPendingBlobDeletions` and
`tearleads.organizations.listPendingBlobDeletions`. See
[pending-deletion SDK queries](../../sync/attachment-retention.md#sdk-queries)
for arguments, exported types, pagination, and outcome handling.

## Root scheduled jobs

`tearleads.root.listJobs`, `listJobRuns(jobId, query?)`, and
`loadJobRun(jobId, runId)` read the API's scheduled jobs, their run history,
and one run's steps and captured output for a root session. The root entry
exports the same reads as the
[`listRootJobs`, `listRootJobRuns`, and `loadRootJobRun`](../../../packages/client-sdk/src/workflows/root/jobs.ts)
workflows with their `RootJob*` types. See
[scheduled jobs](../operations/root-operator-api.md#scheduled-jobs) for
recording, health, and retention.

## Container primary documents

`ContainerContentsStore.setContainerPrimaryDocument(containerId, documentId)`
sets the optional canonical primary id; pass `null` to clear it. It returns the
updated
[`ContainerNode`](../../../packages/client-sdk/src/stores/container-contents/types.ts)
after durable persistence, `null` on refused or stale operations, and may throw
on persistence failure or a target that becomes unavailable during commit.
Callers must handle both refusal and rejection. The node exposes
`primaryDocumentId` from its encrypted metadata document.

`ContainerDocumentQueries.loadContainerDocumentSummary({ containerId,
documentId })` resolves hydrated direct/secondary membership by canonical id,
returning the current device's
[`DocumentSummary`](../../../packages/client-sdk/src/data/documents/documentSummary.ts)
or `null`. Hidden tombstone holds are excluded.
`listContainerDocumentSidebarWindow` accepts an optional `documentKind` filter
applied before counting and paging. Drafts without a canonical id cannot be
selected as primary until their first sync. Hosts implementing
[`ContainerDocumentQueries`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/index.ts)
themselves, including test doubles, must implement
`loadContainerDocumentSummary`, a source-level change.
`saveContainerDocumentWatermark` became `recordContainerDocumentListing`: its
root-exported
[`ContainerDocumentListingRecord`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryTypes.ts)
holds the next cursor (`null` keeps the stored one) and `settled`, written
together; a lane never settled is
[listed again](device-first/architecture.md#owed-document-lanes) at the next start.
`listCompletedDownloads(refs)` gave way to the
[download history](runtime-behavior.md#explorer-hydration-and-pending-downloads)
(including
[`clearDomainDownloadHistory`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts)).

See [container views](container-views.md) for the app extension point,
read-only behavior and fallback rules. These methods use existing root-exported
store/query contracts; there is no new package entry point or schema column.
[`buildRootContainerCreatePlan`](../../../packages/client-sdk/src/workflows/containers/root/create.ts)
takes `recipientUserEncryptionKey`
([`UserEncryptionKeyTarget`](../../../packages/client-sdk/src/data/trustedUserIdentity/types.ts))
for the recipient's active user encryption key epoch instead of the removed
`recipientEncapsulationPublicKey` option.

## Document history restore

`DocumentRestoreContent`
([`documentRestore.ts`](../../../packages/client-sdk/src/data/documents/documentRestore.ts))
accepts an optional `attachments` inventory (as returned by
`DocumentHistory.viewAt(index)`). `restoreDocumentContent` writes text,
structured fields, and rows synchronously, while `DocumentStore.restoreContent`
accepts `DocumentRestoreOptions` (extending `DocumentMutationGuard` with
`attachmentStillCurrent` and `onAttachmentsRestored`, reporting
`DocumentAttachmentRestoreResult`) and awaits best-effort recovery of missing or
replaced attachments from `content.attachments` before resolving (using verified
local blob bytes first and, while online, the API's document-scoped retention
grace-period endpoints `/documents/:documentId/attachments/recoverable`),
re-attaching verified plaintext under fresh post-revocation DEKs without
deleting unrelated live attachments. Callers that want text-only restore without
waiting on network recovery can omit `attachments`.

## Document icons

`DocumentStore.setIcon(icon, options)` sets or clears the optional icon id
(`<pack>:<name>`; bare slugs read as none) in Loro `metadata` (`null` deletes
the key: defaults are never stored) and projects it onto
`document_projections.icon` (local SQLite migration v19). `DocumentSnapshot.icon`,
`DocumentSummary.icon`,
[`ContainerItemRow`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/types.ts),
[`ContainerDocumentSidebarRow`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/types.ts),
[`DocumentSearchResultRow`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts),
`DocumentInfo.local`, and
[`BlobInfoDocumentReference`](../../../packages/client-sdk/src/workflows/container-contents/info/blobInfoTypes.ts)
expose the projected icon. Adding required `setIcon` on
[`DocumentStore`](../../../packages/client-sdk/src/stores/documents/types.ts)
and `icon` on
[`DocumentSnapshot`](../../../packages/client-sdk/src/stores/documents/types.ts)
is a source-level change for host-implemented stores and test doubles.
[`OpenContainerDocumentInput`](../../../packages/client-sdk/src/client/containerContents/types.ts)
also forwards optional `createIfMissing` and `remoteSyncMode` to the document
store opener.

## Thumbnails

`TearleadsOptions.thumbnailRenderer` (`BlobThumbnailRenderer`,
`BlobThumbnailRefusal`, `BlobThumbnailRefusalReason`),
`TearleadsOptions.thumbnailsEnabled`, and `tearleads.thumbnails`
(`Thumbnails`, `ThumbnailBackfillPhase`, `AttachmentThumbnail`,
`ThumbnailDraw`, `ThumbnailDrawTrigger`, `ThumbnailDrawStage`,
`ThumbnailNotDrawnReason`) draw, serve, and log a local cache of attachment
thumbnails. [Attachment thumbnails](thumbnails.md) describes them.

## Public API Entry Points

Supported package entry points:

| Entry point | Use for |
| --- | --- |
| `@tearleads/client-sdk` | [`Tearleads`](../../../packages/client-sdk/src/Tearleads.ts), zero-Loro [`createEngineRuntimeShell`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts) (`EngineRuntimeShellOptions`, `EngineShellSessionRenewer`, `EngineShellSessionRenewalResult`), [`documentReadPersistence`](../../../packages/client-sdk/src/data/persistence/documents/documentReadPersistence.ts), and key-package helpers (`createIdentityKeyPackage`, `parseIdentityKeyPackage`), host-agnostic Rust ViewModel [`EngineClient`](../../../packages/client-sdk/src/engine/engineClientTypes.ts) (`createEngineClient`, `createBrowserRustEngineClient`, `createWorkerEngineTransport`, `createDirectEngineTransport`, `createRemoteEngineTransport`, `deriveRemoteEngineBlobKey`, `RemoteEngineChannel`, `CreateRemoteEngineTransportOptions`; `EngineClientCommand` covers queries, device-first container/document mutations, `syncRefreshRootLane`, `seedVerifyLocal`, and opt-in local seeding (`seedLocalContinuity`/`seedLocalSyncRefusals`, disabled unless `allowLocalSeeding: true`)), [`getRuntimePeerSeed`](../../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts), [`rotateRuntimePeerSeed`](../../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts), [`verifyDocumentHistorySnapshots`](../../../packages/client-sdk/src/workflows/documents/history/documentHistoryVerification.ts) (`CreditedHistoryUpdate`), SDK service types, local keyring helpers (including [`createNativeBridgeWrappingKeyKeystore`](../../../packages/client-sdk/src/client/localKeyring/nativeBridgeKeystore.ts) and its `NativeBridgeKeystoreTransport` / `LegacyWrappingKeyKeystoreFallback` contracts for OS-keychain hosts with lazy legacy manifest migration), document contracts, sync diagnostics, stores, purchase capabilities, [`BlobAttachmentService`](configuration/services.md#blob-attachment-service) (`uploadDocumentAttachment` requires `verifiedDocumentVersion` and `detachDocumentAttachment` requires `documentVersionVector`, the version the caller checked the slot at; the service adds the document's processed cursor itself; use `withExpectedDownloads(documentId, sizesBySlot)` for bounded fixture verification; the service replaced the free `uploadDocumentAttachment`, `hydrateDocumentAttachmentBlobs`, and `decryptDocumentAttachmentBlob` exports; both `uploadDocumentAttachment` (reusing any completed stage without re-uploading bytes, dropping any carried `documentSync`, and calling optional `onAccessStateStaleRetry`) and `detachDocumentAttachment` evict the cached projection, re-wrap/re-sign, and retry up to three times on `409 attachment_access_state_stale`; failed attachment binds emit closed-vocabulary telemetry matching [`BLOB_BIND_TRACE_PATTERN`](../../../packages/client-sdk/src/workflows/blobs/upload/bindTrace.ts), composed into host report allowlists via `BLOB_BIND_TRACE_FRAGMENT`), the [`PrincipalPolicyService`](../../../packages/client-sdk/src/workflows/principals/principalPolicyService.ts) type of workflow runtime views' `principalPolicies` field, [`ContainerMutationService`](configuration/services.md#container-mutation-service) (which replaced the free `createRemoteContainer`, `shareRemoteContainer`, `moveRemoteContainer`, `rekeyRemoteContainer`, and `revokeRemoteContainer` exports), [`RemoteDocumentService`](configuration/services.md#remote-document-service) (which replaced the free `syncRemoteDocument` and `createRemoteDocument` exports, with [`SyncRemoteDocumentRequest`](../../../packages/client-sdk/src/workflows/documents/sync/remoteDocumentSyncPass.ts) in place of `SyncRemoteDocumentInput` using client-local `historyVerification` without wire `historyMode`, 1-arg [`readPullContinuation`](../../../packages/client-sdk/src/data/documents/shared/sync/syncPagination.ts) without `baselineGroupRun`, and direct-only attribution in [`summarizeDocumentContributors`](../../../packages/client-sdk/src/data/documents/editAttribution.ts) and [`summarizeCharacterBlame`](../../../packages/client-sdk/src/data/documents/editAttributionBlame.ts); [`validateDocumentSyncUpdateImports`](../../../packages/client-sdk/src/data/documents/shared/sync/documentSyncImportVerdicts.ts) returns [`DocumentSyncImportVerdicts`](../../../packages/client-sdk/src/data/documents/shared/sync/documentUpdateVerdict.ts) instead of throwing, now with `heldUpdateIds` and `runtimeFailures` and taking `knownVoids` as a map from update id to void stage, [`SyncRemoteDocumentResult`](../../../packages/client-sdk/src/data/documents/shared/sync/documentSyncTypes.ts) reports `voidedUpdates` and `hasHeldPull`, a `validateIncomingUpdates` that returns no verdicts fails the pass, and [`assertNoVoidedDocumentSyncUpdates`](../../../packages/client-sdk/src/data/documents/shared/sync/documentUpdateVerdict.ts) with [`VoidedDocumentSyncUpdate`](../../../packages/client-sdk/src/data/documents/shared/sync/documentUpdateVerdict.ts) restores a fail-on-void pass and returns the verdicts), [`ContainerSyncWatermarkRepository`](../../../packages/client-sdk/src/data/persistence/container-contents/containerSyncWatermarkPersistence.ts) (which replaced `loadContainerSyncWatermark(execSql, lane)` and `saveContainerSyncWatermark(execSql, lane, watermark)` with `new ContainerSyncWatermarkRepository(execSql, now?)` and its `loadWatermark(lane)`, `saveWatermark(lane, watermark, { stillCurrent }?)` returning whether it committed, `loadWatermarkRecords`, `loadCheckRecords`, `markChecked`, `recordLaneFetch`, and `listSettledContainerDocumentLaneIds`), [`DocumentContainerProjectionRepository`](../../../packages/client-sdk/src/data/persistence/container-contents/documentContainerProjectionPersistence.ts) (which replaced the free `initializeDocumentLinksSchema`, `listDocumentLinkedContainerIds`, and `replaceDocumentLinks` exports), and public workflow symbols. `containerContents.discoverContainerDocuments` accepts an `onPendingDiscovery` callback with the retry delay in milliseconds. A disposable client can set `verificationDeadline` when constructed, pass `requestSignal` to cancel command work while still allowing logout, or set `automaticSessionRenewal` to false to use one sign-in for a bounded command. |
| `@tearleads/client-sdk/engine-workflows` | React-free typed Rust-engine workflow facades and stores over [`EngineClient`](../../../packages/client-sdk/src/engine/engineClientTypes.ts) ([`engine-workflows/index.ts`](../../../packages/client-sdk/src/engine-workflows/index.ts)) for auth, device pairing, two-factor, verified identity links, organization read models and policy mutations, container tree/sharing/links, documents, and purged-organization recovery |
| `@tearleads/client-sdk/sqlite` | Executor contracts, [co-located Rust engine worker](../../../packages/client-sdk/src/sqlite/engine-worker/README.md) host/coordinator/OPFS blob primitives ([`createBrowserRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts), [`deleteBrowserRustEngineDatabase`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts), [`DEFAULT_RUST_ENGINE_WORKER_URL`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts), [`createCoLocatedRustEngineWorkerHost`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts), [`createCoLocatedRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineCoordinator.ts) (with `subscribePushEvents` and [`CoLocatedRustWorkerPushHandlers`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustWorkerClient.ts)), [`openOpfsSahPoolBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts), [`deleteOpfsSahPoolBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts), [`deriveOpfsBlobScopeDirName`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts), [`OPFS_BLOB_STORE_ROOT_DIR`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts), [`ClosableEngineBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineProtocol.ts), [`CoLocatedSyncNetworkOptions`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts), [`CoLocatedSyncWebSocketLike`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts), [`adaptCoLocatedSqliteDatabase`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts), [`createInMemoryEngineBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts), [`isCoLocatedRustEngineRequest`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineProtocol.ts), [`isCoLocatedRustEnginePushEvent`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineProtocol.ts), [`INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineProtocol.ts), [`transitionCoLocatedRustEngineWorkerState`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineProtocol.ts), [`INITIAL_ENGINE_WORKER_LEADER_STATE`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerLeaderMachine.ts), [`transitionEngineWorkerLeader`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerLeaderMachine.ts)), OPFS cleanup helpers ([`purgeOpfsSqliteDatabase`](../../../packages/sqlite-worker/src/purgeOpfsDatabase.ts), [`wipeOpfsStorage`](../../../packages/sqlite-worker/src/wipeOpfsStorage.ts)), opt-in measurement observers ([`observeClientSqlStatements`](../../../packages/client-sdk/src/data/sqlite/observer/sqlObserver.ts), [`observeClientSqlMutations`](../../../packages/client-sdk/src/data/sqlite/observer/sqlObserver.ts), reporting SQL text, bind counts without values, durations, and mutation-lock waits/holds), [`isDatabaseTransactionBusyError`](../../../packages/client-sdk/src/data/sqlite/availability/databaseUnavailable.ts), [`classifyDatabaseFailure`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts) ([`DatabaseFailureKind`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts)) and [`retryWhileDatabaseBusy`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts) ([`DATABASE_BUSY_RUN_LIMIT`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts) runs), adapter helpers, and [local schema migration](../../../packages/client-sdk/src/data/sqlite/migrations/README.md) ([`ensureLocalSchemaMigrated`](../../../packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts) at boot; [`withLocalSchemaMigrationLock`](../../../packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts), [`migrateLocalSchema`](../../../packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts), [`LocalSchemaMigrationLockTimeoutError`](../../../packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts) / [`isLocalSchemaMigrationLockTimeoutError`](../../../packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts), and the ledger check in a backup restore) |
| `@tearleads/client-sdk/sqlite/engine-worker.js` | The co-located Rust engine Dedicated Worker module a host serves for `createBrowserRustEngineCoordinator` |
| `@tearleads/client-sdk/sqlite/sqlite3.wasm` | The SQLite WebAssembly the host serves beside `engine-worker.js` |
| `@tearleads/client-sdk/sqlite/sqlite3-licenses.md` | The licenses that ship with the SQLite files |
| `@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm` | The compiled Rust `tearleads-engine-wasm` WebAssembly module served for `createCoLocatedRustEngineWorkerHost` |
| `@tearleads/client-sdk/testing` | Nominal trusted-identity fixtures for lower-level repository integration tests; never production code |

Each module export maps `types` to an emitted `.d.ts` file and `default` to an
emitted ESM JavaScript file under `dist`; each `sqlite/` file export names the
built file itself. Host code reaches document contracts, store facades, and
public workflow symbols through the root entry point; the SQLite entry point
owns its runtime adapter boundary, and production source never imports the
testing entry point.

Do not import `@tearleads/client-sdk/data/*` from host code. The root entry
point aggregates documented public facades;
[`data/`](../../../packages/client-sdk/src/data/) internals, deep workflow
files, and store implementation files stay private. To make a contract public,
promote it through the root entry point.

`ContainerContentsSnapshot.ready` reports local readiness. Its optional
`hydrating` flag is true during background folder listings. Hosts can display
cached rows immediately. Root and workflow types have distinct names when
their meanings differ, as with the high-level `ContainerDocumentLinkInput`
and the query's `ContainerDocumentQueriesLinkInput`.

Container KEK-history recovery is public workflow surface:
`ContainerMutationService.rekeyRemoteContainer` performs an explicit rotation
(and, with `keyringEntriesOverride`, the repair that replaces a poisoned
[keyring snapshot](../../glossary/keys.md#container-kek-keyring)),
[`rebuildKeyringEntriesFromLog`](../../../packages/client-sdk/src/data/documents/shared/containerKek/keyringLogWalk.ts)
reconstructs history from the `GET /containers/:id/kek-log` [bridge
log](../../glossary/keys.md#container-kek-predecessor-bridge), and
`recoverKeyringEntryFromWraps` recovers a bridge-severed epoch from the caller's
retained recipient envelope. An override must name exactly the epoch ids of the
container's verified signed lineage: a foreign id is refused as
`object_mismatch`. An omitted one throws
[`ContainerKeyringOverrideStaleError`](../../../packages/client-sdk/src/workflows/containers/child/rekey/keyringOverrideLineage.ts),
not a verification error, since that is how a rebuild that predates a concurrent
rotation fails: rebuild and retry.

Document sync automatically plans ancestor KEK repairs before a queued write.
It repairs parent-first, shares repaired ancestors across linked paths, and
commits the signed [rekeys](../../glossary/keys.md#rekey) with the content update.
Planning does not advance checkpoints before acknowledgement; read-only sync
does not rotate keys. Child-only writers use authenticated parent public keys.
Up to 16 repairs fit inline; larger sets first commit bounded prefixes through
`rekeyContainer`, validate each acknowledgement, and refetch before planning the
next batch. Interrupted prefixes remain recoverable from the server's retained
keys. Custom sync adapters must supply `rekeyContainer` as well as document
methods. Stale ancestors remain forbidden for new ciphertext, including when a
valid recovery projection is available.

A writer whose only grant sits below a stale intermediate cannot re-key it, and
is never given its key: a stale container's KEK may be held by a revoked
ancestor member. Such a writer must never wait on another device, so a rotation
may not leave those levels stale. The API refuses a rekey, revoke, or move that
strands a descendant above a direct grant or a multi-linked document container
with `container_descendant_rekeys_required` and parent-first
`requiredContainerIds`. `ContainerMutationService` (`rekeyRemoteContainer`,
`revokeRemoteContainer`, `moveRemoteContainer`) and document sync's standalone
repairs sign those rekeys against the path the batch leaves behind, resubmit
once with `containerRekeys`, and pin the batch together. Access inherits down
only while authority remains: a self-revoke losing write access on an owed
level fails with `container_descendant_rekeys_inaccessible` (SDK reports and
returns null; another authorized member completes it), and proactively carried
rekeys remain subject to batch authorization checks. Most rotations carry
nothing. Share, move, and multi-container link enforce the 256-rekey cap
(`container_carried_rekey_limit_reached`, never revoke/rekey/unlink/purge),
leaving no lazy remainder: direct user shares and container moves throw
[`ContainerCarriedRekeyLimitError`](../../../packages/client-sdk/src/data/containers/shared/containerPathLimits.ts)
(abandoning queued moves); queued document moves park until freed.
Custom adapters supply `rekeyContainerResult`, `revokeContainerResult`, or
`moveContainerResult` and `getContainerWriterProjection`.

A user share whose path advanced in flight, most often under this device's own
held-descendant re-citation, is planned once more from a fresh projection that
is held to the same pins. Adapters opt in with `shareContainerResult`; without
it a stale share fails as any other refusal does. A group policy batch whose
served heads the re-citation pins past is likewise planned once more.

Principal-policy writes
[acknowledge](../../principals/principal-history-transport.md#mutation-acknowledgements)
the committed head, its server-assigned `createdAt`, and container results,
never an echo of the submitted state. The SDK refuses a head other than the one
its authored request commits to and rebuilds the current artifacts from that
request. Group revocation returns
[`OrganizationGroupMutationReceipt`](../../../packages/client-sdk/src/client/organizations/organizationsTypes.ts),
that acknowledgement; `addUserToGroup` and `removeUserFromGroup` return
`OrganizationGroupMutationResult`, that receipt plus the read model the SDK
reconciled after the commit, which a caller applies instead of reading it again;
`createGroup` adds the same field to its group. Each atomically retains current
artifacts and authenticated progress. Built-in workflows require private paged
recovery; standalone full-bundle utilities keep their explicit complete-history
contracts. See [current
mutations](../principals/principal-current-mutations.md). Missing or substituted
receipts cannot advance the local checkpoint. The runtime journals compound
policies, standalone organization policies, group creation and group deletion
before HTTP. Pending work shares one organization lane and blocks another
mutation.
[`AuthoredPrincipalMutation`](../../../packages/client-sdk/src/data/principals/principalMutationJournalShape.ts)
records the kind and route;
[`PrincipalMutationResponse`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalOperationReceipt.ts)
covers the exact receipt variants. Advanced hosts use
[`submitJournaledPrincipalMutation`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalSession.ts)
and
[`recoverJournaledPrincipalMutation`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalSession.ts)
with durable SQLite, the actor's signing key and a current-lifetime guard. Their
`PrincipalMutationJournalContext.submit` callback must dispatch every `kind` to
its matching API route: `compound`, `group-create`, `group-delete`, or
`organization`. Missing or unsupported kinds are rejected. A compound-only
adapter cannot recover the other kinds. Keep unreadable pending bytes until the
host explicitly acknowledges the unknown outcome and discards that exact row. An
unknown result remains pending even if a later retry receives 403 or 409. A
recovered receipt acknowledges a past request without advancing current pins.
`Organizations.loadPolicyHistory(beforeVersion?)` displays verified organization
history in pages of 32 entries. The API supplies only their directory payloads,
one boundary predecessor and compact public group sources. Historical group
proofs do not admit current checkpoints. Custom hosts need private paged
recovery; older-page errors remain retryable without clearing visible entries.
Both runtime policy API variants may throw
[`PendingPrincipalMutationError`](../../../packages/client-sdk/src/data/persistence/principalMutationJournalRepository.ts)
or
[`PrincipalMutationOutcomeUnknownError`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalSession.ts).
[`readJournaledPrincipalMutation`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalManagement.ts)
inspects saved work.
[`abandonJournaledPrincipalMutation`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalManagement.ts)
stops retries only after an explicit choice accepting its unknown outcome and
matching that exact inspected request; it does not undo a remote commit. Later
mutations still verify current policy. The organization facade exposes
`readPendingPolicyMutation(organizationId)`,
`retryPendingPolicyMutation(organizationId)` and `abandonPendingPolicyMutation`,
whose
[`AbandonOrganizationPolicyMutationInput`](../../../packages/client-sdk/src/client/organizations/principalMutationRecovery.ts)
includes the inspected request. Org Manager shows saved work and requires
confirmation before stopping retries. Unreadable inspection throws
[`UnreadablePrincipalMutationError`](../../../packages/client-sdk/src/data/principals/principalMutationJournalRecord.ts),
distinguishing authentication and format failures. Advanced hosts can use
[`discardUnreadableJournaledPrincipalMutation`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/principalMutationJournalManagement.ts);
the facade exposes `discardUnreadablePolicyMutation` with
[`DiscardUnreadableOrganizationPolicyMutationInput`](../../../packages/client-sdk/src/client/organizations/principalMutationRecovery.ts).
Both require the inspected opaque record identifier and explicit unknown-outcome
acknowledgement. They clear only unchanged unreadable bytes, without HTTP or pin
changes. Org Manager offers the same confirmed discard action. See
[principal policy outcomes](../principals/principal-policy-outcomes.md) for
scope and limits.

`session.registerIdentity(options)` requires `acceptedLegalTermsVersion`: the
root [`LEGAL_TERMS_VERSION`](../../../packages/validators/src/legalTerms.ts),
once the person agrees to the documents at `LEGAL_DOCUMENT_URLS`. The API
records the revision and registration time on the identity. It refuses other
revisions with 409 and code `legal_terms_outdated`, which registration throws as
`LegalTermsOutdatedError`. `session.boundUserId()` reads, from local state only,
the account this device already binds the current key to; registration declines
such a key, so a host signs it back in without asking for an agreement.

Ordinary `session.createOrganization` calls durably coalesce unresolved attempts
for the same identity and full inputs, including concurrent calls and retries
after reopening SQLite. A retry can adopt an earlier committed organization;
successful local acknowledgement permits a later identical call to create anew.
Only a validated, request-bound irreversible-purge refusal releases a failed
attempt, without automatically issuing a fresh create. Ambiguous failures retain
it. Unlike pending policy mutations, creation has no public abandon/discard API;
an unusable attempt can block identical inputs indefinitely. See
[organization creation retries](../../sync/request-budgets.md#organization-creation-retries).

A container's first direct grant has the matching precondition: the chain above
it must be current, since its new grantee could not repair it; the API refuses
one below a stale chain with `container_ancestor_rekeys_required`.
A group policy change rematerializes the group's granted containers, and a
rekey or revoke among them is a rotation like any other:
[`addOrganizationGroupUser`](../../../packages/client-sdk/src/workflows/organizations/principalPolicy/index.ts),
`removeOrganizationGroupUser`, and the other group mutations answer the same
refusal through the prepared batch's `carry` step, which re-signs the whole
batch parent-first with the named rekeys woven in (a named container the batch
already rotates is re-planned beneath them, never rotated twice), and retry
once, acknowledging every response with the batch. The batch also carries, on
its own, any level its rotations strand between two of its own containers.
Custom adapters opt in with `commitOrganizationGroupPolicyResult`; a group share
commits only grants, which rotate nothing, so it has nothing to carry. A
container that already carries a grant has had its chain kept current by every
rotation above it, so further grants and group rematerialization refreshes owe
nothing more. `ContainerMutationService.shareRemoteContainer` and
`shareRemoteContainerWithGroup` re-key a lazily stale path first, the container
included, because a grant cites the parent's current epoch and the container's
key epoch must pin it. An adapter without `rekeyContainer` cannot make that
repair and gets a plain error, not one that names another member; a sharer who
cannot reach a stale level gets
[`ContainerKekRepairInaccessibleError`](../../../packages/client-sdk/src/data/documents/shared/containerKek/containerKekCurrency.ts).
Under this rule a stale container is never above a granted or multi-linked
container, so an honest inline repair never strands anything. The API still
checks: a document write refused that way fails with
`document_sync_descendant_rekeys_required`, and the sync pass retries with its
repairs committed standalone, where each carries its own descendants. A blob
bind or detach refused that way is an uncoded 409; the document's next sync pass
makes the path current.

If a writer still meets a stale ancestor it cannot re-key (a dishonest server or
a race), its pass refetches once, then abandons with the `inaccessible` trace
reason and reports `document_ancestor_repair_inaccessible` to
`onTerminalSubmitFailure` instead of failing the sync lane; built-in stores keep
its message, not the code, on the
[write-queue row](../../sync/edge-cases/model-and-statuses.md#queue-statuses).
Its writes stay queued, and built-in stores re-run the pass on the next
`container_path_changed` hint. Hosts that author container-scoped writes
directly can call
[`classifyContainerWriteRefusal`](../../../packages/client-sdk/src/workflows/containers/writeRefusal.ts)
on a thrown error: `repair-required` is retryable, `repair-inaccessible` waits
on another member and names the container, and `unauthorized` is a
[`ContainerAuthorAccessError`](../../../packages/client-sdk/src/data/containers/shared/authorAccess.ts).
[`ContainerKekRepairRequiredError`](../../../packages/client-sdk/src/data/documents/shared/containerKek/containerKekCurrency.ts)
and its subclass `ContainerKekRepairInaccessibleError` are exported for
`instanceof` checks. A local create or move whose path would exceed the readable
length throws
[`ContainerPathTooDeepError`](../../../packages/client-sdk/src/data/containers/shared/containerPathLimits.ts)
(`code` `container_path_too_deep`) before anything is queued; hosts can map that
code to a specific message. A queued move the API refuses with that code is
abandoned and its previous placement restored.

Principal rotations and membership changes rematerialize every retained group
grant against the new current principal head in the same transaction, so
[`recoverKeyringEntryFromWraps`](../../../packages/client-sdk/src/data/documents/shared/containerKek/keyringRebuild.ts)
resolves group-addressed anchors through current verified principal policies.
Rematerialization wraps only a container's current epoch: an older epoch whose
only anchor is a group wrap from before a principal key rotation fails with
`HistoricalWrapUnavailableError` (`principal-key-unreachable`). See
[keying-design.md](../../keying-design/container-keks.md#container-key-epoch-database-row).

### Principal identity contracts

Each principal projection member, including genesis and historical evidence,
requires a lowercase SHA-256 `identityBundleFingerprint`. It commits the full
identity-link tuple: the `tearleads.identity-link.v1` separator, exact trust
domain, user ID, signing algorithm and encoded key, and encapsulation algorithm
and encoded key. `projectionRoot` authenticates that field; `membershipRoot`
remains a user-ID set, and member envelopes retain their KEM fingerprints.
Continuing members cannot change that identity bundle through a policy
transition; role changes and principal-key rotation do not replace user keys.
See the [signed projection contract](../../protocol-specification/identity-and-policy.md).

The following root exports require `identityTrustDomain: string` in their
input. Supply the already-canonical domain used by the identity gateway, not an
invented default or a request origin with the API base path stripped:

| Root export | Identity material used by the writer |
| --- | --- |
| [`buildInitialGroupPolicyRequest`](../../../packages/client-sdk/src/data/principals/principalPolicyRequest.ts), [`buildInitialMemberGroupPolicyRequest`](../../../packages/client-sdk/src/data/principals/principalPolicyRequest.ts) | `signerUserId`, `signingKeyPair`, and `creatorEncapsulationKeyPair` for the founding member |
| [`buildInitialOrganizationPolicyRequest`](../../../packages/client-sdk/src/data/principals/organizationPolicyRequest.ts) | `userId`, `signingKeyPair`, and `encapsulationPublicKey` |
| `createOrganizationGroup` | Forwards the domain with the creator's signing and encapsulation keys to group-policy construction |
| `registerIdentity` ([`RegisterIdentityInput`](../../../packages/client-sdk/src/workflows/registration/registerIdentity.ts)) | The local root’s [`deriveRegistrationOrganizationId(rootContainerId)`](../../../packages/client-sdk/src/workflows/registration/bootstrapRootContainer.ts) fixes the personal organization ID before registration. Newly generated user ID with `signingKeyPair` and `encapsulationKeyPair`, before the first local self pin |

`TearleadsOptions.identityTrustDomain` remains an optional host override. The
client canonicalizes it; otherwise it canonicalizes an absolute `apiBaseUrl` or
resolves a relative base against the browser URL. It supplies that domain to
registration, organization provisioning, and group creation. Session and
organization service callers do not add a per-call domain argument. A
non-browser host with a relative API URL needs an absolute override.
The resolved domain includes any API base path and must exactly equal the API's
canonical `API_IDENTITY_TRUST_DOMAIN`, or its `API_PUBLIC_ORIGIN` fallback.
See [trust-domain configuration](trusted-user-identity.md#trust-domain-configuration).

Retain `currentProjection` in complete policy bundles: internal signer
collection checks its identity commitments along with historical projections
against gateway-resolved bundles. This structural verification is not recipient
admission. Shared provisioning orchestration, signer collection,
identity-commitment helpers, and roster-admission evidence remain
package-private; this change adds no root export or deep-import entry point.

The existing callable
[`TrustedUserIdentityResolver`](../../../packages/client-sdk/src/data/trustedUserIdentity/types.ts)
may expose `withPinnedIdentities(ids, verify, { publish })` for structural
commitment checks. The built-in gateway batch-reads immutable pins, revalidates
both keys and their fingerprints, and passes a scoped resolver to `verify`; self
identity retains ordinary resolution. A missing pin yields the endpoint's
validated candidate without pinning it. The gateway pins those candidates as
`observed` only when `verify` succeeds with `publish` set, which callers set
only after the projection's signed state verified. The callback must not retain
its resolver for later work. Plain callable resolvers remain valid and use the
ordinary per-user path. This capability does not admit recipients, raise
provenance, or change direct resolution and signer-refetch conflict checks. A
changed database, account, or runtime generation invalidates the scoped
operation.

### Recipient admission

`organizations.addUserToGroup` and a container store's `shareWithUser` first
require direct `self`/`link` trust, then allow bounded Members-chain admission
for an existing member. It covers read, write, and admin shares, not just read
access. The complete bundle must match, not merely the recipient's KEM key.
New or disabled Members enrollment still requires direct trust. A group-add
proof is bound to the exact Members head and identity/database lifetime; a
retry that finds the target absent must recheck direct trust before enrollment.

Admission traces the target's current unbroken membership through strictly
earlier signer admissions to a direct anchor. A directly trusted signer needs
no Members entry. Other signers may have departed Members, even before a later
externally authorized action, but both their historical identity binding and
admin authority for that action must verify. The shared history scan admits at
most 64 pages of at most 32 entries and visits at most 64 non-anchor identities;
these are not a total network-request budget. Missing evidence, exhausted
bounds, self-admission, cycles, and forward-only chains cannot establish trust.

An otherwise valid but unauthenticated target raises
[`UnverifiedUserIdentityError`](../../../packages/client-sdk/src/data/trustedUserIdentity/admission.ts)
before the mutation; availability errors propagate separately. For group adds,
Members advancing between proof and mutation raises retryable
[`ProjectionDependencyUnavailableError`](../../../packages/client-sdk/src/data/shared/dependencyUnavailable.ts);
the caller must retry against the new head. Share admission is checked against
the head current at admission and is not rechecked before the share. Bundle and
current or signed-root-verified historical envelope contradictions raise
`hash_mismatch`. Signer-pin conflicts remain hard verification failures; policy
verification may reject them earlier as `signer_mismatch`. Chain admission never
promotes a pin to `self` or `link`: `userIdentities.resolveVerified` and
`createLinkFor` still require direct trust. Contacts and roster-profile creation
do not gain chain-based admission. A valid chain trusts each authenticated
administrator's vouch and cannot establish administrator honesty. No
anchor-exchange, cold-start rollback, or global fork/currentness guarantee is
added; see [roster vouching](trusted-user-identity.md#roster-vouching).

### Identity-format reset boundary

Identity-unbound principal evidence is not supported: there is no backfill,
legacy-envelope fallback, or mixed-format rollout. Existing server data and
client databases require a separately authorized reset before deploying this
format; old principal caches, saved progress, pending mutations, provisioning
attempts, and backups cannot simply be resumed or relabeled. Merging the change
neither performs nor authorizes a deployed-data reset. Follow the
[identity-bound reset requirements](../operations/greenfield-reset.md#identity-bound-principal-format);
do not silently clear pins or checkpoints to make obsolete data load.

### Document identity

[`deriveStableDocumentId(localId)`](../../../packages/client-sdk/src/data/documents/shared/stableDocumentId.ts)
plans a remote ID, and `SELF_CONTACT_DOCUMENT_ID_PREFIX` (`"self_contact_v1_"`)
exports the shared canonical prefix for personal "Me" contact local IDs. Sync
prefers a stored `DocumentRecord.documentId` or
`DocumentRecord.recoveryDocumentId`.
[`createDocumentHeadLinkSetLoader(runtime)`](../../../packages/client-sdk/src/workflows/container-contents/tombstones/documentTombstoneEvidence.ts)
verifies a known ID's signed links. Seed within the active organization. A
verified purge returns `"purged"`. `documents.createSeeded` commits the initial
content, including attachment metadata, in one online request and returns its
verified placement.
[`resolveDocumentCreateAuthor(runtime)`](../../../packages/client-sdk/src/workflows/documents/author.ts)
returns the blob writer or `null`.

First-birth persistence returns a timestamp, `null` for an existing local row,
or a `remote-alias` when another row owns the remote identity. A remote alias
refuses duplicate creation. Reopen its persisted local ID without creation
seeds, using the scoped workflow runtime and its readiness and access checks.
[`loadPersistedDocumentContent`](../../../packages/client-sdk/src/workflows/documents/historyContent.ts)
returns a detached Loro document or `null` for an unhydrated shell. Call
`free()` after inspecting the document. See [custom document
persistence](custom-document-persistence.md) and [history,
`documents.readFoundingUpdate`, and
`documents.verifyHistory`](./document-history.md).

`documents.retryDownload({ localId, documentId })` pulls a synced document again
to re-list its attachment bindings, resolving `false` when the record no longer
carries that `documentId`. A view a relink displaces goes read-only
(`relinkedElsewhere`) until reopened.

### Unsaved document writes

[`hasPendingLocalDocumentWrites(domainScope)`](../../../packages/client-sdk/src/stores/documents/registry.ts)
synchronously reports whether any open document store in that domain scope holds
local edits that are not durable in SQLite yet: queued writes, and applied edits
whose save failed and that no later save or sync has covered. A store reports
the two through `hasQueuedWrites()` and `hasUnsavedLocalEdits()`. Hosts can
check it before an unload that would terminate the SQLite worker. A typing burst
keeps at most one write in flight and one queued: a queued `setText` superseded
by a newer `setText`, or an unguarded, non-deferred `setStructuredFields` patch
whose every field newer unguarded, non-deferred patches set again, never
persists on its own.

### Runtime restart

[`getRuntimeHealth`](../../../packages/client-sdk/src/workflows/documents/sync/runtimeRestart.ts),
[`subscribeRuntimeHealth`](../../../packages/client-sdk/src/workflows/documents/sync/runtimeRestart.ts),
and
[`prepareRuntimeRestart`](../../../packages/client-sdk/src/workflows/documents/sync/runtimeRestart.ts)
(with `RuntimeHealthStatus`) let a host offer a reload after a Loro runtime
failure ([runtime restart](runtime-behavior.md#runtime-restart)).

### Host-controlled mutation admission

[`DocumentMutationGuard`](../../../packages/client-sdk/src/stores/documents/types.ts)
and
[`DocumentMutationOptions`](../../../packages/client-sdk/src/stores/documents/types.ts)
are named SDK root types. Pass `{ stillCurrent: () => current }` as the optional
final argument to `addRow(fields, options)`,
`updateRowFields(id, patch, options)`, `removeRow(id, options)`, or
`setIcon(icon, options)`. `setStructuredFields` takes the same guard with
`deferRemoteSync`; the others take only the guard.

`stillCurrent` must be synchronous and side-effect-free. The store checks it
after readiness and when the local write queue admits the operation, before
Loro mutation or a pending-delta flush, including an empty structured patch.
False makes that operation a no-op; a thrown predicate refuses and reports via
write-failure diagnostics while leaving the queue usable. `addRow` resolves
`null` when refused or unready (a save failure after applying still returns the
id and sets `hasUnsavedLocalEdits()`), `setIcon` resolves `boolean`, and the
remaining methods resolve `void`. Store facades forward the guard unchanged.

Guarded structured writes neither publish optimistically nor participate in
field-write coalescing: a later refused write cannot suppress an earlier valid
one. Omitting the guard preserves existing behavior. This is not cancellation
or rollback: initialization may run before admission, and an edit already
admitted can finish persisting even if the predicate later becomes false.
Existing unsaved edits remain available for a separately admitted retry.

### Queued document updates

The store merges queued updates under a fresh id. Adapters implement
`replaceQueuedPendingUpdates` (a
[`QueuedPendingUpdateRecord`](../../../packages/client-sdk/src/data/persistence/documents/records/documentPersistenceTypes.ts)
keeps its `origin`) and `settleAttachmentRemovalMarker`
([`SettleAttachmentRemovalMarkerInput`](../../../packages/client-sdk/src/data/persistence/documents/attachmentRecords.ts),
[`AttachmentRemovalMarkerObservation`](../../../packages/client-sdk/src/data/persistence/documents/attachmentRecords.ts),
[`AttachmentRemovalMarkerSettlement`](../../../packages/client-sdk/src/data/persistence/documents/attachmentRecords.ts),
[`AttachmentRemovalMarker`](../../../packages/client-sdk/src/data/documents/attachmentRemovalMarkerMachine.ts));
create and commit persist `attachmentNames`. See
[custom document persistence](custom-document-persistence.md).

### Peer rebase

`SyncRemoteDocumentRequest.rebaseOntoFreshPeer` takes a
[`DocumentPeerRebaser`](../../../packages/client-sdk/src/workflows/documents/sync/remoteDocumentSyncPass.ts),
receiving a
[`PeerRefusal`](../../../packages/client-sdk/src/data/documents/shared/sync/peerRefusalRecovery.ts)
(`kind`:
[`PeerRefusalKind`](../../../packages/client-sdk/src/data/documents/shared/sync/peerRefusalRecovery.ts),
`peerFrontiers`) and resolving to a `DocumentPeerRebaseOutcome`
([sync](configuration/services.md#sync-and-container-recitation),
[peer ownership](../../sync/peer-ownership.md#billing-purge-recovery)).
`DocumentsPersistence.installPeerRebase` takes a
[`DocumentPeerRebaseInstall`](../../../packages/client-sdk/src/data/persistence/documents/records/peerRebaseInstall.ts)
(`"fork"` with
[`DocumentPeerRebaseRecord`](../../../packages/client-sdk/src/data/persistence/documents/records/peerRebaseInstall.ts),
or `"relay"`) with ordered `pendingUpdates` segments
([custom document persistence](custom-document-persistence.md)).
`DocumentRecord.peerSalt` and `committedVersion` persist the rebased peer and
acknowledged plus causally closed pulled spans.

### Organization data usage

`Organizations.loadDataUsage()` returns the active organization's synced usage
as the server counts it, and `loadLocalDataUsage()` the last copy of it cached
on this device. `loadDeviceDataUsage()` instead measures what this device
stores for the active organization and resolves
[`OrganizationDeviceDataUsage`](../../../packages/client-sdk/src/workflows/organizations/readModel/deviceDataUsage.ts),
or null when no organization runtime is active; it rejects if the local read
fails. Its fields mirror `OrganizationDataUsage` without update counts:
`documents.breakdown` holds one
`OrganizationDeviceDocumentUsageCategoryBreakdown` per category, zero-filled and
in
[`ORGANIZATION_DOCUMENT_USAGE_CATEGORIES`](../../../packages/validators/src/response/organizationDataUsage.ts)
order, classified by the server's rules. Document bytes are the stored sizes of
each document's keys, history, and projected text; `blobs` counts each
downloaded attachment or pending upload once by its recorded plaintext size. The
figures are logical sizes, so they exclude SQLite page overhead and blob
encryption envelopes and are not comparable one-to-one with synced usage.

### Purchase capabilities

[`OrganizationBillingView`](../../../packages/client-sdk/src/workflows/organizations/billing.ts)
carries `subscriptionSource` and `canCancelDirectly` from the server billing
snapshot. Use that snapshot to choose purchase controls and inline Stripe
cancellation; a native owner can still have a quarantined Stripe subscription to
cancel. Fetch the management URL separately for a native store link. A URL
lookup failure must not hide cancellation.

Org sync billing exposes two provider-neutral capabilities:

| Capability | Who owns the payment UI | Injected by |
| --- | --- | --- |
| [`PurchasesCapability`](../../../packages/client-sdk/src/client/billing/purchases.ts) | App Store or Play via RevenueCat; web and desktop use the stub | `AppHostConfig.createPurchases` |
| [`DirectCheckoutCapability`](../../../packages/client-sdk/src/client/billing/directCheckout.ts) | The app around Stripe's mounted element | `AppHostConfig.createDirectCheckout` |

Both have unavailable stubs. Web loads no RevenueCat SDK and purchases only
through direct checkout. `mount` takes the price the form shows, not a client
secret: nothing exists on the server until `session.confirm(startPayment)`,
which validates the form, calls `startPayment` for the client secret of the
subscription the server starts at Pay, and confirms it.
`session.updatePrice(price)` re-prices the open form when the buyer switches
plans; `startPayment` must then start that plan. The provider form collects the
billing email above the card fields and reports it through `mount`'s
`onBillingEmailChange`. The form keeps loading after `mount` resolves: `onReady`
reports it usable and `onLoadError` reports a form that never loads.
`organizations.loadStripeCheckoutOptions()` lists every plan that covers the
roster, and `organizations.createStripeCheckout(priceId)` is the usual
`startPayment` for the chosen one;
`createStripeCheckoutSession(priceId, returnUrl)` opens Stripe's hosted page for
it instead. A refusal throws with the server's billing `code`, and
`billing_checkout_plan_unavailable` means the plans must be reloaded. For a
subscribed organization the same options list the plans it can change to, and
`organizations.changeStripePlan(priceId, currentSeatCount)` (the capacity the
admin chose against) returns `upgraded` (charged now and applied), `scheduled`
(at renewal), or `kept`; it throws `billing_plan_change_payment_failed` for a
declined upgrade and `billing_plan_change_unavailable` for a plan it cannot
change to now, including when the current plan changed meanwhile. Native
purchases are personal-org only. Handle
[`PurchaseAlreadyOwnedError`](../../../packages/client-sdk/src/client/billing/purchaseErrors.ts)
with `purchases.moveNativeSubscription`: verify the receipt, prepare a fresh org
outside the claim deadline, claim it, then publish attribution. Identity pending
means retry; provider stalled means restart. Before purchase or restore, use
`checkNativePurchaseEligibility(organizationId, store)` to block a second
subscription; claims and webhooks still recheck ownership and conflicts. Native
providers must invoke the supplied `onProviderPresented` callback exactly when
their store sheet becomes uncancellable. Before that notification, cancellation
must prevent later presentation; there is no capability flag or conservative
provider-start fallback. Keep restore/claim/bind atomic. See
[revenuecat-billing.md](../billing/revenuecat-billing.md).

### Local document search

`tearleads.containerContents.ensureDocumentSearchIndex(options?)` initializes
the encrypted SQLite search backing tables (`document_search_content` and
`container_search_content`) and their external-content hybrid FTS5 virtual
tables (`document_search_fts_word` / `container_search_fts_word` with
`unicode61` and `document_search_fts_trigram` / `container_search_fts_trigram`
with `trigram`), reconciling container names via
[`syncContainerSearchIndex`](../../../packages/client-sdk/src/data/persistence/container-contents/containerSearchIndexPersistence.ts)
(and [`ensureContainerSearchSchema`](../../../packages/client-sdk/src/data/persistence/container-contents/containerSearchIndexPersistence.ts))
and incrementally syncing hydrated local documents whose `snapshot_end_version`
or index version changed in bounded batches and single-flighting per database: a
caller joins a run in progress unless it passes `fresh: true`, which waits out a
run begun before the call and shares only a later one (as does
`ensureDocumentCalendarIndex`).
`tearleads.containerContents.searchDocuments(input)` (and the lower-level
[`searchLocalDocuments`](../../../packages/client-sdk/src/workflows/container-contents/search/searchDocuments.ts)
workflow) searches hydrated local documents and visible containers (folders)
globally or within a folder subtree (excluding the currently scoped folder
itself), ranking word/prefix matches ahead of mid-token trigram substring
matches, returning discriminated
[`DocumentSearchResultRow`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts)
rows ([`DocumentSearchDocumentRow`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts)
with `itemKind: "document"` and
[`DocumentSearchContainerRow`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts)
with `itemKind: "container"`), supporting `itemKinds`
([`DocumentSearchItemKind`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts))
and `documentKinds` filtering, optionally returning all visible hydrated items
in scope when `allowEmptyQuery: true` is paired with a blank `query` (non-blank
punctuation-only queries still return no matches), and excluding hidden
document kinds, hidden tombstone holds, and unhydrated remote discovery shells
(reported in `unhydratedDocumentCount`). Document projector definitions may
supply `extractSearchText` returning
[`DocumentSearchContentProjection`](../../../packages/client-sdk/src/data/documents/documentSearchProjection.ts)
to exclude sensitive fields from indexed text and snippets, and optional
`searchAliases` indexed alongside `label` in `document_search_content.type_text`
(capped to `DOCUMENT_SEARCH_MAX_TYPE_CHARS`, with `"folder folders"` in
`container_search_content.type_text`, local SQLite migration v26) in the
`unicode61` word FTS5 indexes only so typing a type string matches matching
kinds without substring trigram false positives (queries combining a type word
with a mid-word substring, such as `"todo rocer"`, match neither tier).
[`DocumentSearchProjection`](../../../packages/client-sdk/src/data/documents/documentSearchProjection.ts)
now requires `typeText` (a source-level change for callers building projections
directly).

### Local calendar index

`tearleads.containerContents.ensureDocumentCalendarIndex(options?)` (and the
lower-level
[`backfillDocumentCalendarIndex`](../../../packages/client-sdk/src/workflows/documents/calendar/documentCalendarBackfill.ts)
/
[`ensureDocumentCalendarSchema`](../../../packages/client-sdk/src/data/persistence/documents/internal/documentCalendarIndexPersistence.ts)
workflows) initializes the local SQLite calendar tables
(`document_calendar_index`, `document_calendar_items`, and the external-content
FTS5 virtual tables `document_calendar_items_fts_word` and
`document_calendar_items_fts_trigram`) and incrementally backfills hydrated
documents whose projector definition supplies `extractCalendarItems` whenever
`snapshot_end_version` or index version changes, single-flighting per database.
`tearleads.containerContents.listCalendarSources(input)` (and
[`listLocalCalendarSources`](../../../packages/client-sdk/src/workflows/container-contents/calendar/queryCalendar.ts))
lists visible hydrated calendar documents,
`tearleads.containerContents.queryCalendarItems(input)` (and
[`queryLocalCalendarItems`](../../../packages/client-sdk/src/workflows/container-contents/calendar/queryCalendar.ts))
queries non-repeating items and active recurring series overlapping
`[rangeStart, rangeEnd]`, and
`tearleads.containerContents.searchCalendarItems(input)` (and
[`searchLocalCalendarItems`](../../../packages/client-sdk/src/workflows/container-contents/calendar/searchCalendar.ts))
runs hybrid `unicode61` + `trigram` FTS5 search across `title`, `location`, and
`notes` for all dates, supporting `excludedSourceLocalIds` to hide calendar
sources in SQL without dropping enabled vault overlays (`expiration`,
`birthday`, `todo_due`) and returning `<mark>`-ready highlight segments
([`CalendarSearchResultRow`](../../../packages/client-sdk/src/workflows/container-contents/calendar/calendarTypes.ts),
[`SearchCalendarItemsInput`](../../../packages/client-sdk/src/workflows/container-contents/calendar/calendarTypes.ts),
[`SearchCalendarItemsResult`](../../../packages/client-sdk/src/workflows/container-contents/calendar/calendarTypes.ts)).
All three honor the same Trash, ancestor-visibility, hidden-kind, and
tombstone-hold rules as document search. Pass `documentKinds` to scope
`unhydratedDocumentCount` to calendar-capable kinds; when omitted, it counts all
unhydrated visible documents in scope.

Document projectors supply `extractCalendarItems` returning source metadata and
items, normalized by
[`normalizeDocumentCalendarProjection`](../../../packages/client-sdk/src/data/documents/documentCalendarProjection.ts)
(also invoked by
[`extractStoredDocumentCalendarProjection`](../../../packages/client-sdk/src/data/documents/documentCalendarExtractor.ts)).
Root exports also expose `DOCUMENT_CALENDAR_CATEGORIES`,
`DOCUMENT_CALENDAR_RECURRENCES`, `isDocumentCalendarCategory`,
`isDocumentCalendarRecurrence`, `isValidIsoCalendarDate`, and
`isValidCalendarClockTime`. Normalization drops items with invalid dates,
unknown categories, or empty/`>256`-char `itemKey`s, clamps
`endDate`/`repeatUntil` earlier than `startDate` up to `startDate`, caps each
document at 5,000 deduplicated items (last `itemKey` wins even past the cap),
and canonically sorts `exdates`.

### Local document indexes

`tearleads.deviceFirst.open().documentIndexes`
([`DocumentIndexes`](../../../packages/client-sdk/src/client/deviceFirst/documentIndexes.ts))
keeps both indexes above current in the background for its domain scope.
`retain()` starts it and returns a release; retains nest, and the last release
stops indexing and cancels a running pass. While retained, it runs one pass per
index once the scope's database is ready, and another after each document of the
scope is saved or deleted locally, whether by a local edit or a synced update;
changes during a pass fold into one follow-up pass. A pass rebuilds each changed
document from its durable history, so the indexes match the saved documents
whichever write path saved them; a write that bypasses the document stores, and
so sends no notification, reaches them at the next pass. `getSnapshot()` returns
a `DocumentIndexesSnapshot` holding a `search` and a `calendar`
[`DocumentIndexSnapshot`](../../../packages/client-sdk/src/client/deviceFirst/documentIndexMachine.ts):
a
[`DocumentIndexState`](../../../packages/client-sdk/src/client/deviceFirst/documentIndexMachine.ts)
(`idle`, `indexing`, `ready`, or `error`) and a `revision` that advances when a
finished pass may have changed query results, so hosts re-run their queries when
it moves. An index becomes `ready` only when a pass completes, in the same
snapshot as that pass's revision. `subscribe(listener)` reports snapshot
changes, and `requestRefresh()` re-runs both passes and advances both revisions
for writes this process cannot hear about, such as another tab's. Retiring the
scope stops it. Its passes call `ensureDocumentSearchIndex` and
`ensureDocumentCalendarIndex` with `fresh: true`, so a pass never shares a run
that began before the save that requested it; hosts can still call either for
one pass on demand.

### Local backup

[`exportLocalBackupToSink`](../../../packages/client-sdk/src/workflows/backup/exportBackup.ts),
[`exportLocalBackupBytes`](../../../packages/client-sdk/src/workflows/backup/exportBackup.ts),
[`restoreLocalBackupFromSource`](../../../packages/client-sdk/src/workflows/backup/restoreBackup.ts),
[`restoreLocalBackupBytes`](../../../packages/client-sdk/src/workflows/backup/restoreBackup.ts),
[`backupFileRequiresPassword`](../../../packages/client-sdk/src/data/backup/backupFileHeader.ts),
[`readBackupFileHeader`](../../../packages/client-sdk/src/data/backup/backupFileHeader.ts),
[`inspectBackupManifest`](../../../packages/client-sdk/src/data/backup/backupStreamDecoder.ts),
and
[`createBackupFileName`](../../../packages/client-sdk/src/data/backup/backupStreamEncoder.ts)
(along with constants
[`BACKUP_FORMAT_VERSION`](../../../packages/client-sdk/src/data/backup/backupConstants.ts),
[`BACKUP_FILE_EXTENSION`](../../../packages/client-sdk/src/data/backup/backupConstants.ts),
[`BACKUP_HEADER_SIZE`](../../../packages/client-sdk/src/data/backup/backupConstants.ts),
[`BACKUP_MIME_TYPE`](../../../packages/client-sdk/src/data/backup/backupConstants.ts),
and the `Backup*`, `ExportLocalBackup*`, and `RestoreLocalBackup*` types)
implement the streamed `.tbu` local backup format (currently version `19`).
Pre-v19 backups are strictly refused without legacy conversion.
Password-protected exports derive a 256-bit AES-GCM key with PBKDF2-HMAC-SHA-256
(`600,000` rounds) and authenticate the 56-byte file header and each 12-byte
chunk header as AES-256-GCM AAD with per-chunk derived IVs. Native hosts may
pass an optional synchronous `chunkCipher`
([`BackupChunkCipher`](../../../packages/client-sdk/src/data/backup/backupCrypto.ts))
to run per-chunk IV derivation, AAD framing, and AES-256-GCM directly in native
Rust; on that path raw key bytes briefly live in JS memory instead of a
non-extractable `CryptoKey`, are wiped on completion or failure, and must not be
retained by the cipher. Restore
authenticates the full stream through its `END` chunk, validates DDL and
principal identity tables, and runs a dry-run security-anchor preflight before
writing attachment bytes or replacing SQLite tables; a purge checkpoint conflict
records an incident and throws
[`BackupRestoreConflictError`](../../../packages/client-sdk/src/data/backup/backupRestoreConflict.ts)
(wrapping
[`DocumentPurgeCheckpointConflictError`](../../../packages/client-sdk/src/data/backup/terminalSecurityAnchorBackupMerge.ts)).
See [backup-and-restore.md](../../backup-and-restore.md).

### Two-factor sign-in

The root entry point exports the `tearleads.twoFactor` facade's types
([`TwoFactor`](../../../packages/client-sdk/src/client/twoFactor/twoFactorTypes.ts),
[`TwoFactorStatus`](../../../packages/client-sdk/src/client/twoFactor/twoFactorTypes.ts),
[`TwoFactorSetup`](../../../packages/client-sdk/src/client/twoFactor/twoFactorTypes.ts),
[`TwoFactorAnswer`](../../../packages/client-sdk/src/client/twoFactor/twoFactorTypes.ts)),
its refusal `TwoFactorRequestError`, the sign-in refusal
[`TwoFactorLoginError`](../../../packages/api-client/src/twoFactorLogin.ts) with
[`TwoFactorLoginErrorCode`](../../../packages/api-client/src/twoFactorLogin.ts),
and
[`SessionTwoFactorCode`](../../../packages/client-sdk/src/client/session/sessionTypes.ts),
the code `session.login` takes. `SessionSnapshot.twoFactorDeviceToken` is the
remembered device a host persists with the session. See
[two-factor sign-in](local-keyring.md) for the flow.

### Devices

`tearleads.devices` lists, renames, pairs, recovers, and removes the devices of
the signed-in user's [device chain](../user-device-state.md): `list()` returns
each active device as a
[`UserDeviceSummary`](../../../packages/client-sdk/src/client/session/deviceManagement.ts)
(`deviceId`, `addedAt`, `isThisInstall`, `label`, and a `descriptor` of
`UserDevicePlatform` and operating system, or null), `rename(deviceId, label)`
returns a
[`RenameUserDeviceOutcome`](../../../packages/client-sdk/src/client/session/deviceRename.ts),
`updateDescriptor(deviceId, descriptor)` corrects or clears any active
device's descriptor and returns an
[`UpdateUserDeviceDescriptorOutcome`](../../../packages/client-sdk/src/client/session/deviceDescriptorUpdate.ts),
and `remove(deviceId)` returns a `RemoveUserDeviceOutcome` (`removed` with
`thisInstall` and optional `personalOrgRotated`, `not_active`, or
`unavailable`). To approve a new device via public-key pairing, an existing
signed-in install calls `inspectPairing(rawToken)` and
`approvePairing(candidate, options)`; the candidate's `reportedDescriptor` is
what the new device said it is, for the user to confirm or correct as
`ApproveDevicePairingOptions.descriptor`
([`DevicePairingCandidate`](../../../packages/client-sdk/src/client/session/devicePairing.ts),
[`InspectDevicePairingOutcome`](../../../packages/client-sdk/src/client/session/devicePairing.ts),
[`ApproveDevicePairingOutcome`](../../../packages/client-sdk/src/client/session/devicePairing.ts)).
A new device initiates seedless pairing with `startPairing(options)`, whose
`StartDevicePairingOptions.descriptor` it seals for the approver,
`pollPairing(pairingId)`, `finishPairing(pairingId, options)`, and
`cancelPairing(pairingId)` (`StartedDevicePairing`,
`StartDevicePairingOutcome`, `PollDevicePairingOutcome`,
`FinishDevicePairingOptions`, `FinishDevicePairingOutcome`), keeping private
device keys inside the SDK. Explicit cold recovery runs
`recoverWithSeedPhrase(seedPhrase, options)` (`RecoverWithSeedPhraseOptions`,
`RecoverWithSeedPhraseOutcome`), enrolling a new device and discarding the root
private keys. Registration (`RegisterIdentityOptions.deviceDescriptor`) and
recovery (`RecoverWithSeedPhraseOptions.descriptor`) describe the install
itself. The SDK trims the operating system; for a descriptor it still cannot
seal, pairing, recovery, and `updateDescriptor` return `unavailable` and
registration rejects with a `RangeError`, each before any request.
`tearleads.identity` also supports seedless device-backed identities
(`RootPublicIdentity`, `Identity.rootIdentity`,
`IdentitySnapshot.rootIdentity`, the v1/v2 `IdentityKeyPackage` union of
`RootIdentityKeyPackage | DeviceBackedIdentityKeyPackage`,
`setDeviceBackedIdentity`, and `discardRootSecrets`). The root entry point
exports those types and the facade's type,
[`UserDevices`](../../../packages/client-sdk/src/client/session/installDevice.ts).
Sessions report the device that opened them as `UserSession.deviceId`, expose
`SessionSnapshot.pendingInitialSignIn` (and `Session.pendingInitialSignIn`)
between `session.registerIdentity()` committing an account and its first
completed sign-in so hosts can resume an interrupted first sign-in without
undoing explicit logouts, and expose
`SessionSnapshot.signInRefusal` (`"device_removed" | null`) and
`Session.deviceSignInRemoved` when sign-in was refused because this install's
device was removed from the user's device chain. Sign-in fails closed without
falling back to the root key whenever the local database is not ready, the
identity trust domain is unset, or the local enrollment lookup fails or reports
`removed`.

## Sync Refusal Classification

The root entry point exports the closed attention taxonomy from
[`syncAttention.ts`](../../../packages/client-sdk/src/data/sync/syncAttention.ts):
`SYNC_ATTENTION_CATEGORIES`, `SYNC_REFUSAL_CODES`, `SyncAttentionCategory`,
`SyncRefusalCode`, `LocalSyncNotice`, `LocalSyncNoticeKind`,
`classifySyncRefusalCode`, `isSyncRefusalCode`, and `parseSyncRefusalCode`.
`ContainerDocumentQueries` exposes `getRecoverySummary`, `listLocalSyncNotices`,
`dismissLocalSyncNotice`, and `accessibleOrganizationIds`-aware recovery
queries (`RecoverySummary`, `RecoveryOrganizationQueryInput`).
`ContainerDocumentLinks` adds store-safe `discardOrphanedDocument`,
`discardLocalOnlyDocument`, `cancelDocumentMove` (`CancelDocumentMoveInput`,
`CancelDocumentMoveResult`), and `copyDocumentToContainer`
(`CopyDocumentToContainerInput`, `CopyDocumentToContainerResult`), and
`ContainerContentsStore` adds `cancelContainerMove`,
`discardBlockedContainerCreate` and `reslotLocalSystemContainer`.

## Encrypted Blob Storage

The root entry point exports
[`wrapEncryptedBlobStore`](../../../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts),
[`createEncryptedBlobStore`](../../../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts),
[`createLazyEncryptedBlobStore`](../../../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts),
and
[`createCoLocatedRustBlobStore`](../../../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts),
together with `EncryptedBlobStoreOptions`, `WrapEncryptedBlobStoreOptions`,
`CreateCoLocatedRustBlobStoreOptions`, and
[`BlobChunkAeadCipher`](../../../packages/client-sdk/src/data/blobs/encryptedBlobByteSource.ts).
Native hosts with a raw 32-byte key may pass `EncryptedBlobStoreOptions.aead`
to delegate per-chunk AES-256-GCM sealing and opening outside WebCrypto while
preserving the exact encrypted blob envelope format; call `blobStore.close?.()`
when shutting down to zeroize the copied raw key bytes.
`createLazyEncryptedBlobStore` accepts an optional third `createBackingStore`
factory so native shells (such as Electrobun and Capacitor) can plug in a
persistent disk backing store while keeping lazy local-keyring key derivation
and AES-256-GCM chunk encryption.

## Package Contract

The package is `private: true` and consumed across the monorepo by build output.
The build emits ESM JavaScript, inline-source source maps, and declaration files
from [`tsconfig.build.json`](../../../packages/client-sdk/tsconfig.build.json),
replacing any previous `dist`:

```sh
bun run --filter='@tearleads/client-sdk' build
```

`bun run lint:architecture` enforces the package-consumption contract:

- `@tearleads/client-sdk` is private, ESM, side-effect-free, and backed by
  build-output package exports.
- Local `@tearleads/*` package dependencies use `workspace:*` ranges.
- The package export map matches the
  [entry-point table](#public-api-entry-points) exactly and points at `dist`
  JavaScript/declaration files.
- [`data/`](../../../packages/client-sdk/src/data/), document, store, workflow,
  and deep implementation package exports are rejected.
- App code uses SDK root services instead of importing SDK workflow or store
  facades directly.
- Product window vocabulary such as
  [`OrgManager`](../../../packages/app/src/mini-apps/org-manager/OrgManager.tsx)
  and `mini-app` stays in [`packages/app`](../../../packages/app/); SDK source
  uses platform workflow names.
