# Client SDK: Public API

Part of the [client SDK guide](../client-sdk.md). See
[sign-in lifetime](runtime-behavior.md#sign-in-lifetime) for host cleanup.

`@tearleads/client-sdk` is a React-free typed facade over the Rust client engine
([`packages/core/crates/tearleads-engine`](../../../packages/core/crates/tearleads-engine/)).
SQLite persistence, Loro CRDT sync, keying verification, attachment encryption,
and local `.tbu` backup/restore execute inside the Rust engine; the SDK supplies
the worker and native transports, reactive `EngineClient`, runtime shell,
workflows, local keyring, encrypted blob stores, billing capabilities, and root
operator lookups.

## Public API Entry Points

Supported package entry points:

| Entry point | Use for |
| --- | --- |
| `@tearleads/client-sdk` | [`Tearleads`](../../../packages/client-sdk/src/Tearleads.ts) type contract, two-factor contracts (`TwoFactorStatus`, `TwoFactorSetup`, `TwoFactorAnswer`, and `TwoFactorRequestError`), [`createEngineRuntimeShell`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts), reactive Rust [`EngineClient`](../../../packages/client-sdk/src/engine/engineClientTypes.ts) (`createEngineClient`, `createBrowserRustEngineClient`, `createWorkerEngineTransport`, `createDirectEngineTransport`, `createRemoteEngineTransport`, `NativeSyncPushBatch`, `NativeSyncPushEvent`, `NativeSyncTransportSource`, `parseNativeSyncPushBatch`, `parseNativeSyncPushPayload`, `remoteEngineOpenParams`), database-free identity key factories (`createEngineIdentityKeys`, `createBrowserEngineIdentityKeys`, `createNativeEngineIdentityKeys`), local keyring factories (`createBrowserLocalKeyring`, `createPinCodeBrowserLocalKeyring`, `createNativeBridgeWrappingKeyKeystore`, `createNativeBridgeLocalKeyringManifestStore`, `localKeyringManifestScopeHash`), encrypted blob stores (`createBlobStore`, `createEncryptedBlobStore`, `createCoLocatedRustBlobStore`, `createMemoryBlobStore`), [`Thumbnails`](../../../packages/client-sdk/src/client/blobs/thumbnails.ts) facade and thumbnail helpers (`BLOB_THUMBNAIL_EDGES`, `BLOB_THUMBNAIL_MAX_SOURCE_BYTES`, `blobThumbnailSourceType`, `reportedThumbnailSourceType`, `reportedThumbnailRefusal`), account deletion facade (`getAccountDeletionStatus`, `deleteAccount`, `AccountDeletedError`, `AccountDeletionRequestError`, `AccountDeletionStatus`, `DeleteAccountInput`, `DeleteAccountResult`), billing/purchase capabilities, document/calendar/search/env-file contracts, backup header/conflict helpers, host file-saver contracts (`FileSaver`, `SaveFileRequest`, `SaveFileStreamOutcome`, `SaveFileStreamRequest`, `saveFileStreamToSaver`), and typed error contracts (`isDatabaseUnavailableError`, `isStorageFullError`) |
| `@tearleads/client-sdk/engine-workflows` | React-free typed workflow facades and stores over `EngineClient` ([`engine-workflows/index.ts`](../../../packages/client-sdk/src/engine-workflows/index.ts)): auth, registration, account deletion (`getAccountDeletionStatus`, `deleteAccount`), session renewal, the session's verified root folder, key rotation after a device removal, device pairing, two-factor (`getEngineTwoFactorStatus`, `getCachedEngineTwoFactorStatus`, `readCachedEngineTwoFactorStatus`, `subscribeEngineTwoFactorStatus`, `beginEngineTwoFactorSetup`, `enableEngineTwoFactor`, `disableEngineTwoFactor`, `regenerateEngineTwoFactorRecoveryCodes`), organization read models, display-identity resolution and canonical short-ID formatters (`resolveEngineDisplayIdentities`, `formatShortDisplayId`, `formatCompactDisplayId`), policy/group mutations, and pending blob deletion listings (`listEnginePendingBlobDeletions`, `listEngineAccessiblePendingBlobDeletions`), container sharing, document stores/queries/history/blame, store-subscription restore provisioning, purged-organization recovery, and the errors of an engine that stopped (`EngineLostError`) or was closed on purpose (`EngineClosedError`, `isEngineClosedError`) |
| `@tearleads/client-sdk/sqlite` | Co-located browser Rust engine coordinator ([`createBrowserRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts)), worker host and protocol ([`createCoLocatedRustEngineWorkerHost`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts)), host Loro crash-window marker cleanup (`clearLoroLifetimeMarkers`, `RemoteEngineLoroLifetimeOptions`), OPFS SAH-pool blob store ([`openOpfsSahPoolBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)), OPFS cleanup (`purgeOpfsSqliteDatabase`, `wipeOpfsStorage`), storage persistence policies, and database busy/unavailable/storage-full classification (`classifyDatabaseFailure`, `retryWhileDatabaseBusy`, `isDatabaseTransactionBusyError`, `isStorageFullError`) |
| `@tearleads/client-sdk/sqlite/engine-worker.js` | Self-contained co-located Rust engine Dedicated Worker module served by browser hosts |
| `@tearleads/client-sdk/sqlite/sqlite3.wasm` | SQLite3 Multiple Ciphers WebAssembly asset served beside `engine-worker.js` |
| `@tearleads/client-sdk/sqlite/sqlite3-licenses.md` | License notices distributed alongside `sqlite3.wasm` |
| `@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm` | Rust client engine WebAssembly asset served beside `engine-worker.js` |

`createBrowserRustEngineClient` and `createBrowserRustEngineCoordinator` take
`onEngineWait(reason)`, which tells the host why this tab has no engine
(`EngineWaitReason`, `null` once it has one):

- `busy`: another tab holds the database, or is handing it over.
- `other-version`: another tab holds it with a different engine. Edits wait until
  this tab can start its own.
- `stopped`: this tab's engine keeps failing. Edits are refused until it opens.

It replaces `onWaitingForAnotherTab(isWaiting)`.

## Package Contract

- Private workspace package (`"private": true`), ESM (`"type": "module"`),
  `sideEffects: false`, explicit `exports` map pointing at `./dist/*`.
- Workspace builds run `bun run --filter='@tearleads/client-sdk' build`
  (`tsc -p tsconfig.build.json`, `.js` specifier rewriting, and bundled
  `dist/sqlite/engine-worker.js` + WASM assets).
- Published npm tarballs bundle workspace dependencies under `internal/` and
  declare only external runtime dependencies (`@bufbuild/protobuf`, `zod`) with
  no `drizzle-orm` or `loro-crdt`.
- [`index.test.ts`](../../../packages/client-sdk/src/index.test.ts) pins the
  exact root value export inventory so public API changes stay explicit and
  reviewed.

## Document Identity

- [`deriveStableDocumentId`](../../../packages/client-sdk/src/data/documents/shared/stableDocumentId.ts)
  deterministically derives canonical document IDs for seeded/system documents
  (including self-contact documents prefixed with
  `SELF_CONTACT_DOCUMENT_ID_PREFIX`).
- [`deriveRegistrationOrganizationId`](../../../packages/client-sdk/src/workflows/registration/registrationIds.ts)
  and [`deriveContainerSystemSlot`](../../../packages/client-sdk/src/workflows/container-contents/systemSlot.ts)
  provide deterministic organization and system-container slot identifiers shared
  across hosts.
- Organization profile and roster profile metadata helpers live in
  [`organizationProfileMetadata.ts`](../../../packages/client-sdk/src/workflows/organizations/profiles/organizationProfileMetadata.ts)
  and
  [`rosterProfileMetadata.ts`](../../../packages/client-sdk/src/workflows/organizations/profiles/rosterProfileMetadata.ts).

## Document Lists

[`engineDocumentList.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentList.ts)
lists the documents that the device holds. Choose by what the caller shows:

- `listEngineAllDocuments` returns every matching document, once. Only a
  caller that states a `limit` gets a page.
- `createEngineDocumentList` holds every matching document of an open list, and
  reads again only what changed.
- `digestEngineDocumentFolders` says how many documents each container holds and
  whether they changed, without reading them
  ([fingerprints](device-first/architecture.md#layer-a--localprojectionview)).
- Projected list rows and document metadata carry an optional
  `avatar?: DocumentListAvatar`
  ([`documentSummary.ts`](../../../packages/client-sdk/src/data/documents/documentSummary.ts),
  re-exported from `@tearleads/client-sdk`) once the chosen avatar attachment's
  bytes are on this device: `DocumentSummary`, `ContainerItemRow`,
  `DocumentSearchDocumentRow`, and `DocumentInfo.local`. Document projector
  definitions set `readsAttachments?: boolean`
  ([`documentKindTypes.ts`](../../../packages/client-sdk/src/data/documents/documentKindTypes.ts))
  when projection needs attachment metadata (such as avatar slot selection).
- [`subscribeEngineSliceInvalidations`](../../../packages/client-sdk/src/engine-workflows/engineSliceUpdates.ts)
  (from `@tearleads/client-sdk/engine-workflows`, backed by
  `EngineClient.onSlicesInvalidated`) lets list, search, and info views observe
  canonical slice invalidation batches without forcing a `getSliceSnapshot`
  read, so document writes and hydrated attachments refresh views without
  triggering on thumbnail-only writes or empty sync status ticks.
- `EngineClient.onPolicyHistoryUpdated` observes progressive local organization
  policy-history commits (from `loadPolicyHistory` and background warming)
  without invalidating unrelated `"org-manager"` ViewModel snapshots; pair it
  with `loadLocalPolicyHistory(beforeVersion?)` of
  [`createEngineOrgManagerActions`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgManagerActions.ts)
  and
  `OrganizationPolicyGroupDetailsStatus` (`"ready" | "pending" | "unavailable"`)
  for local-first progressive policy-history rendering.

## Local Document Indexes

- Full-text search and calendar item indexing, backfill, and querying run inside
  the Rust engine (`tearleads-engine`) and are exposed through `EngineClient`
  commands and [`createEngineDocumentQueries`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentQueries.ts).
- Shared TypeScript contract types and pure validators live in
  [`documentCalendarProjection.ts`](../../../packages/client-sdk/src/data/documents/documentCalendarProjection.ts),
  [`documentSearchProjection.ts`](../../../packages/client-sdk/src/data/documents/documentSearchProjection.ts),
  [`calendarTypes.ts`](../../../packages/client-sdk/src/workflows/container-contents/calendar/calendarTypes.ts),
  and [`searchTypes.ts`](../../../packages/client-sdk/src/workflows/container-contents/search/searchTypes.ts).

## Host-Controlled Mutation Admission

- Document mutations, attachment uploads/detaches, and history restores accept
  [`DocumentMutationGuard`](../../../packages/client-sdk/src/stores/documents/types.ts)
  (`stillCurrent?: () => boolean`) so hosts can cancel or fence work across
  identity switches, logout, or scope changes.
- [`createEngineRuntimeShell`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts)
  and [`@tearleads/client-sdk/engine-workflows`](../../../packages/client-sdk/src/engine-workflows/index.ts)
  propagate session lifetime checks (`captureSignIn`) before mutating local or
  remote state.

## Who Can Open A Folder Or Document

[`runEngineReadFolderAccess`](../../../packages/client-sdk/src/engine-workflows/org/engineFolderAccess.ts)
returns the grants of a folder and of the folders above it, and the signed state
and key epoch of each.
[`runEngineReadDocumentAccess`](../../../packages/client-sdk/src/engine-workflows/org/engineDocumentAccess.ts)
returns a document's verified manifest, authorizing paths, content-key metadata,
and active attachment bindings. All of it is what the engine has checked
([forged grant views](../../security-guarantees/boundaries.md#forged-object-grant-view)),
and keying or attachment-verification refusals are persisted directly to the
engine's SQLite `security_incidents` ledger. A folder or document that the server
does not hand out is `unavailable`, and any other failure is thrown. So a caller
never mistakes a missing answer for an empty grant set or attachment list.

## Failed Shares

A container store's `shareWithUser` and `shareWithGroup` throw a failure that
the user can do something about, and
[`shareFailureReason`](../../../packages/client-sdk/src/engine-workflows/engineShareFailure.ts)
names it. Any other failure is logged, and they return `false`.
