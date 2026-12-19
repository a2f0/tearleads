# Page WASM callers

The browser page loads `tearleads_wasm_bg.wasm` although the engine worker runs
its own engine. This page lists every function that production page code still
uses to reach that file, with the main callers of each, and proposes an order
for removing them. It is the audit for step 5.1 of
[#4060](https://github.com/a2f0/tearleads/issues/4060) and slice B3 of
[#4105](https://github.com/a2f0/tearleads/issues/4105).

Line numbers are from `cdba601a7`. Re-check them before acting on any of it.

## Summary

- Twelve modules import `defaultCoreTransport`: ten clients in
  [`packages/crypto/src`](../../../packages/crypto/src/), plus
  [`rustClient.ts`](../../../packages/client-sdk/src/data/shared/rustClient.ts)
  and
  [`rustViewModels.ts`](../../../packages/app-domain/src/utils/rustViewModels.ts).
- The page compiles the file while its modules load, before the first render.
  The host profile asks for it.
- Most callers are small UI helpers that need a synchronous answer, so they
  cannot become worker calls as they are. The main exception is code for
  identities that hold root keys. It mostly runs before a database is open, and
  the worker cannot answer it today.
- Removing the file depends on Phase 4 and on an engine change that B6 may not
  make. See [what must go first](#before-the-page-can-drop-the-file).

## How the page loads the file

- In the production web app, `@tearleads/core/wasm` resolves to a module that
  downloads the WASM as a [file of its
  own](../../../packages/app-web/README.md#the-page-core) and compiles it before
  any of the app's modules run. Slice B8 of #4105 added this after the audit.
- Everywhere else it resolves to `pkg/inline.js`, which
  [`emitInlineWasm.ts`](../../../packages/core/scripts/emitInlineWasm.ts) writes
  with the WASM inside it as base64. Nothing is fetched. The module is compiled
  synchronously on the first call, not on import.
- At the audited commit the WASM was 1,526,178 B, or 559,552 B with gzip, and
  `inline.js` was 2,036,836 B, or 746,644 B with gzip.
- The worker does not load it. Nor do `website`, `ui` or `windowing`. The
  Capacitor and Electrobun renderers do, although their engine is native.
- `import type` adds nothing to the page. Any other import from
  `@tearleads/crypto` can keep the whole file: the package has one entry, which
  creates all ten clients with calls at module level, and neither it nor
  `@tearleads/core` sets `sideEffects: false`. Of the 60 page files that import
  it at run time (in `app`, `client-sdk`, `app-domain` and `api-client`), 22 use
  only exports that never reach the WASM, such as `toFingerprint`, `bytesToHex`
  and `KeyingVerificationError`. Whether the bundler would drop the clients for
  those alone was not measured.

## Callers

"Sync" says whether the caller needs its answer in the same call. "RPC" names an
engine RPC that already does the job.

### Unlock only

These handle identity keys before the database opens, while no database exists
yet, or while one identity replaces another. Between them they use
`identityClient`, `pqcClient` and `envelopeClient`; the seed phrase functions
use only `identityClient`.

Only identities that hold root keys (package version 1) need the WASM here.
Pairing and recovery set a device-backed identity (version 2), which holds none.
Importing or exporting its package calls only `toFingerprint`, so it already
skips the WASM.

| Caller | Reached from | Sync | RPC |
| --- | --- | --- | --- |
| `importKeyPackage`, version 1: checks both key pairs and the seed phrase | [`localIdentityPersistence.ts:91`](../../../packages/app/src/providers/identity/localIdentityPersistence.ts), on every start with a saved root-key identity; `localIdentityTransition.ts:97`; `identityPairingRollback.ts:97` | no | none |
| `parseIdentityKeyPackage`, `createIdentityKeyPackage`, version 1: check an imported package, or build one from a typed seed phrase and derive its key pairs again | [`localIdentitySwitching.ts:246`](../../../packages/app/src/providers/identity/localIdentitySwitching.ts), `localIdentitySeedPhraseRestore.ts:7` | no | none |
| `exportKeyPackage`, version 1: checks the seed phrase, if there is one, against the key pairs. During a switch the previous identity's database can be open | `localIdentityPersistence.ts:232`, `localIdentityTransition.ts:64`, `identityPairingRollback.ts:38` | no | none |
| New seed phrase and its key pairs | [`localIdentityGeneration.ts:39`](../../../packages/app/src/providers/identity/localIdentityGeneration.ts) | no | none |
| Key pairs from a typed seed phrase | [`localIdentitySeedPhraseRestore.ts:6`](../../../packages/app/src/providers/identity/localIdentitySeedPhraseRestore.ts), [`useDevicePairingAndRecoveryActions.ts:276`](../../../packages/app/src/providers/identity/useDevicePairingAndRecoveryActions.ts) | no | partly: `RemoteAuthWorkflow`, recover with a seed phrase |
| Seed phrase check | `useDevicePairingAndRecoveryActions.ts:372`, [`recoveryKeyScanPhrase.ts:7`](../../../packages/app/src/identity/recoveryKeyScanPhrase.ts) | scan only | partly: `RemoteAuthWorkflow`, recover with a seed phrase |
| Seed account key pairs (manual seeding) | [`engineSeedAccounts.ts:57`](../../../packages/app/src/providers/seed/engineSeedAccounts.ts) | no | none |

The worker cannot take these over yet, for two reasons:

- It refuses every RPC until a database is open. This stops all of them but the
  exports (`requireOpen` in
  [`coLocatedRustEngineWorker.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorker.ts)).
- The engine answers only `tearleads.engine.*` methods
  ([`proto_dispatch.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/proto_dispatch.rs)),
  and none of them returns identity keys or checks a key package. Recovery checks
  the phrase and derives the keys, but only as part of signing in. The page has
  to derive them first, because it opens the database by their fingerprint.

### Can move to the worker

These run after the database opens and can wait for an answer.

| Caller | Reached from | RPC |
| --- | --- | --- |
| Two-factor setup and enable signatures | [`useTwoFactorPanel.ts:82` and `:108`](../../../packages/app/src/mini-apps/identity-manager/two-factor/useTwoFactorPanel.ts), only when there is no engine client | `RemoteAuthWorkflow`, two-factor setup and enable; the panel already prefers it |
| Own identity link | [`useIdentityLinks.ts:55`](../../../packages/app/src/providers/identity-links/useIdentityLinks.ts), and `:38` only when there is no engine client; [`usePublishIdentityLink.ts:41`](../../../packages/app/src/shell/pane/dual-pane/usePublishIdentityLink.ts) | none; needs one fingerprint, a SHA-256 over a framed tuple |
| Security incident id | [`securityIncidents/index.ts:118`](../../../packages/client-sdk/src/client/securityIncidents/index.ts), from a failed check while document info loads | `RecordSecurityIncident` |
| Backup file header | [`BackupRestoreController.ts:261`](../../../packages/app/src/mini-apps/backup-restore/BackupRestoreController.ts) | `InspectBackup`, but it takes the whole archive; the page wants one flag from the header |
| Seeding digests and ids (demo and development) | [`engineSeedRunner.ts:116` and `:319`](../../../packages/app/src/providers/seed/engineSeedRunner.ts) | none; SHA-256 and HMAC only |

The last four need only a hash or a few header bytes. WebCrypto, which the page
already uses for `toFingerprint`, covers the hashes without an RPC.

### Small UI helpers

Nearly all of these need a synchronous answer: they run in a reducer, a render,
or a form check. The exceptions are `normalizeUserDeviceDescriptor` and the
roster and metadata slots, whose callers already wait.

| Group | Entry functions | Reached from | Database | RPC |
| --- | --- | --- | --- | --- |
| Host profile | `loadProfileFromRust` (three calls at module load), `resolveAppHostProfile` | [`AppHostProfile.ts:145`](../../../packages/app/src/host/AppHostProfile.ts), [`app-web/src/index.tsx:99`](../../../packages/app-web/src/index.tsx) | before | none |
| Runtime machines (6) | `transitionDeviceResetGate`, `transitionAppRuntimeState`, `transitionRootBootstrap`, `transitionSystemBootstrap`, `transitionProvisionedPull`, `transitionSeedRunner` | [`DeviceResetGate.tsx:48`](../../../packages/app/src/providers/device-reset/DeviceResetGate.tsx), [`useAppRuntimeEngineBridge.ts:320`](../../../packages/app/src/providers/engine/useAppRuntimeEngineBridge.ts), and the [providers](../../../packages/app/src/providers/) beside the other four | both: the device reset gate only before, and the runtime and bootstrap machines take events on either side of opening | none |
| Store machines (14) | `transition*` in the queue, history, attribution, summary, upload, roster and contact stores | [`packages/app/src/stores`](../../../packages/app/src/stores/) | after | none |
| Document view machines (5) | calendar, to-do, PDF preview, structured editing, primary save | [`packages/app/src/document-types`](../../../packages/app/src/document-types/) | after | none |
| Calendar and to-do dates, to-do order (12) | [`calendarRecurrence.ts`](../../../packages/app-domain/src/document-types/calendar/calendarRecurrence.ts), [`todoRecurrence.ts`](../../../packages/app-domain/src/document-types/todo-list/todoRecurrence.ts), [`todoOrder.ts`](../../../packages/app-domain/src/document-types/todo-list/todoOrder.ts) | [`calendarViewModel.ts:101`](../../../packages/app/src/mini-apps/calendar/model/calendarViewModel.ts) and the rest of the calendar and to-do views | after | none |
| Field readers and value checks | `readProjectedFieldsWithRust`, `validateDocumentValueWithRust` in [`rustDocumentProjector.ts`](../../../packages/app-domain/src/utils/rustDocumentProjector.ts) | document forms, such as [`contactDocumentModel.ts:133`](../../../packages/app/src/document-types/contact/contactDocumentModel.ts) | after | none |
| File and kind lookups | `inferFileMimeType`, `getDocumentFileImporter`, `isFileBackedDocumentKind` | [`importers.ts:57`](../../../packages/app/src/document-types/importers.ts), [`registry.ts:169`](../../../packages/app/src/document-types/registry.ts) | after | none |
| Database error class | `isDatabaseUnavailableError`, `isDatabaseTransactionBusyError` | 10 app files through [`databaseUnavailable.ts`](../../../packages/client-sdk/src/data/sqlite/availability/databaseUnavailable.ts), which already has a TypeScript fallback, and 7 more through `retryWhileDatabaseBusy` | both | none |
| System slots | `deriveOrganizationTrashSystemSlot` and the roster and metadata slots, each one SHA-256 | [`systemContainers.ts:250`](../../../packages/app-domain/src/stores/systemContainers.ts), [`ExplorerSystemContainers.ts:49`](../../../packages/app-domain/src/stores/explorer/ExplorerSystemContainers.ts), [`contactsSlotVersions.ts:23`](../../../packages/app-domain/src/stores/contactsSlotVersions.ts), and six files in [`packages/app/src`](../../../packages/app/src/) | after | none; rows carry `system_slot`, not the slot an organization should have |
| Device descriptor and pairing code | `userDeviceDescriptorRefusal`, `normalizeUserDeviceDescriptor`, `parseDevicePairingToken` | [`deviceDescriptorText.ts:62`](../../../packages/app/src/components/identity/device-descriptor/deviceDescriptorText.ts), [`deviceDescriptor.ts:63`](../../../packages/app/src/host/deviceDescriptor.ts), [`useApproveDevicePairingActions.ts:22`](../../../packages/app/src/components/identity/device-pairing/useApproveDevicePairingActions.ts) | both | pairing code only: `RemoteAuthWorkflow`, inspect device pairing |

### Phase 4

These come through `engine-workflows`. They are Team A's, and this audit
proposes no change to them.

| File | Reaches the WASM for |
| --- | --- |
| `auth/engineIdentityLinks.ts:99`, `:215` | identity bundle fingerprint |
| `auth/enginePairingAndDevices.ts:414` | key pairs from a seed phrase, for recovery |
| `documents/engineDocumentStoreHelpers.ts:140` | SHA-256 of an attachment |
| `documents/engineDocumentQueries.ts:187`, `:202`, `documents/engineDocumentQueryMappers.ts:226`, `:364`, `documents/engineContainerItemWindow.ts:104`, `:141` | sync refusal class |
| `org/engineLocalOrganizations.ts:133`, `org/enginePolicyMetadata.ts:122` | metadata slot |
| `org/engineOrgMutationEnv.ts:94`, `org/engineOrgPolicyWorkflows.ts:52` | artifact signer name |
| `org/enginePolicyResolution.ts:203` | identity bundle fingerprint |

The app also calls `createContainerDocumentObjectSyncState`, which can reach the
sync refusal class, but never with a refusal code or an error. Only
`engine-workflows` gets that far, so the class is not a B6 helper.

## In the bundle but not called

A symbol-level search of every `packages/*/src`, then a text search of
`packages` and `scripts`, found page code with no production caller. Slice B6b
removed most of it: sign-in and the principal policy readers in the API client,
the sync refusal helpers in the SDK, and the contact projection and seed helpers
in the app domain. These are left:

- Document projectors: `extractStoredDocumentSearchProjection`,
  `extractStoredDocumentCalendarProjection` and `projectStoredDocumentState` in
  [`documentKindRegistry.ts`](../../../packages/client-sdk/src/data/documents/documentKindRegistry.ts),
  and with them every definition's `project`, `extractSearchText` and
  `extractCalendarItems`. The page reads only labels, titles and whether a kind
  has a calendar. The definition type is public.
- API client: `prepareHeldProjectionCitations`, whose source
  (`setVerifiedManifestCitations`) is only set in tests, and
  `getProjectionPolicyHistoryPages`, which only the API's tests call.
- SDK: `IdentityService.generate` and `importSeedPhrase`, which the
  [initialization guide](../client-sdk/sdk-initialization.md) documents, and
  `buildInitialGroupPolicyRequest`.

`projectStoredDocumentState` and `buildInitialGroupPolicyRequest` are public SDK
exports, so removing them changes the [public API](../client-sdk/public-api.md).

## Not page callers

- [`packages/api`](../../../packages/api/) uses `@tearleads/crypto` on the
  server, through its own
  [transport](../../../packages/api/src/worker/core/index.ts).
- [`packages/performance`](../../../packages/performance/),
  [`packages/bob-and-alice`](../../../packages/bob-and-alice/),
  [`packages/chaos-monkey`](../../../packages/chaos-monkey/),
  [`packages/test-utils`](../../../packages/test-utils/) and
  `*.testFixtures.ts` run in tests and tools.
- The native transport override in
  [`nativeCore.ts`](../../../packages/core/src/nativeCore.ts) works only on Bun.

## Proposed order for B6

B6 covers unlock paths and small UI helpers, and may not change the engine's
WASM file. Until B7 that leaves TypeScript as the only place a helper can go.

**Decide first.** Most of these helpers were TypeScript until December 8, 2026.
Then PRs #3720, #3721, #3724, #3725 and #3726 moved them to Rust to have one
source. Steps 1 to 5 reverse that. The repository owner should agree before
step 1 starts. In the Rust crates, the functions sampled from each group are
used only by the crate that defines them, except the date arithmetic, which the
engine also uses. Deleting the Rust copies would be Team A's work.

1. **Host profile and device reset gate.** One fixed table and a five-state
   machine. Safe: no storage, keys or network. Afterwards the page no longer
   compiles the WASM before its first render. The runtime machine, or a
   saved root-key identity, still compiles it soon after.
2. **Classifiers and lookups.** Database error class (keep the fallback that
   exists), backup header flag, MIME type and document kind.
   Safe: pure functions over short inputs, and the Rust answers can be recorded
   as test vectors first.
3. **Runtime, store and view machines.** The remaining 24, one area per PR. Safe
   when each keeps its tests and is compared with the Rust transition over every
   state and event. `transitionAppRuntimeState` goes last and needs a fresh
   port: it never had a TypeScript version.
4. **Dates, to-do order, field readers and value checks.** The riskiest helpers:
   time zones, recurrence and order keys have many edge cases, and the engine
   computes some of the same dates. Needs shared vectors that both sides run.
5. **Descriptor and pairing code checks.** Small, but the sealed form must stay
   byte for byte what Rust accepts.
6. **Slots and hashes.** Compute each organization's slots once with WebCrypto
   and keep them in a provider, since renders need them at once. Use WebCrypto
   for seeding, incident ids and the identity link too. Signed policy members
   use the link's fingerprint as well, so its framing must match the vector in
   [`identity.rs`](../../../packages/core/crates/tearleads-core/src/handlers/identity.rs).
   Blocked only by the callers becoming asynchronous where they are not.
7. **Two-factor fallback.** Let the panel use only the engine client, and delete
   the signing in the SDK's
   [`twoFactor/index.ts`](../../../packages/client-sdk/src/client/twoFactor/index.ts),
   which no other production code calls. That changes the exported `TwoFactor`
   type, so it changes the [public API](../client-sdk/public-api.md). Scenarios
   in `bob-and-alice` and `chaos-monkey` call `beginSetup` and `enable` too and
   have to keep working. Safe once the step has shown that the panel never needs
   to work without an engine client.
8. **Unlock paths for root-key identities.** Blocked. They need an engine RPC
   that derives and checks identity keys and, for all but the exports, a worker
   that answers it before a database is open. The RPC changes the engine's WASM
   file, so they wait for B7 or for Team A. They should not be ported to
   TypeScript: they handle private keys.

## Before the page can drop the file

Steps 1 to 7 make the page start faster but save no download: the file stays
whole until its last importer is gone. All of these must be true first:

- Steps 1 to 8 are done, including the unlock paths. This depends on an engine
  change, so on B7.
- Phase 4 has moved the `engine-workflows` callers above.
- The unused paths above are deleted, because they still import the clients.
- The 22 files that need only plain helpers stop pulling in the clients, through
  a separate entry in `@tearleads/crypto` or `sideEffects: false`.
- The Capacitor and Electrobun renderers have the same unlock RPC from their
  native engine.

The WASM itself stays for [`packages/api`](../../../packages/api/), Node and Bun.

## A file with only the helpers

The UI helpers stay in Rust, so after Phase 4 the page can load a smaller build
that answers only their calls. A scratch build measured it. It changed
[`tearleads-proto/build.rs`](../../../packages/core/crates/tearleads-proto/build.rs)
to leave every stateless RPC that is not on a list out of the generated
dispatcher, and the linker then dropped the code behind those RPCs.

| Build | WASM with gzip |
| --- | --- |
| All RPCs | 525,517 B |
| Helpers and unlock | 194,712 B |
| Helpers only | 148,391 B |

These RPCs are on the list for the helpers:

- `SliceViewModelService` and `DocumentProjectorService`: all.
- `RuntimeViewModelService`: `ResolveAppHostProfile`,
  `TransitionDeviceResetGate`, `TransitionRootBootstrap`,
  `TransitionSeedRunner`, `TransitionProvisionedPull`,
  `TransitionSystemBootstrap`, `TransitionAppRuntime`.
- `ClientPersistenceService`: `ClassifyDatabaseErrorChain`.
- `ClientBackupService`: `ParseBackupFileHeader`.
- `HashService`: `Sha256`, `HmacSha256`.
- `CanonicalService`: `KeyingDomainFrame`, `KeyingDomainHash`,
  `CanonicalizeJson`.
- `UserDeviceStateService`: `ParseDevicePairingToken`,
  `FormatDevicePairingToken`, `NormalizeUserDeviceState`.

The [unlock paths](#unlock-only) need these as well, until a worker can answer
them:

- `IdentityService`: all.
- `PqcService`: `MlDsa87Keygen`, `MlDsa87Sign`, `MlDsa87Verify`,
  `MlKem1024Keygen`, `MlKem1024ValidatePublicKey`.
- `EnvelopeService`: `WrapDek`, `UnwrapDek`, `WrapContentKey`,
  `UnwrapContentKey`.
