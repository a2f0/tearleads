# Page WASM callers

The browser page originally loaded full `tearleads_wasm_bg.wasm` although the
engine worker runs its own engine; slice B6c switched the shipped web,
Capacitor, and Electrobun renderers to the slim `page-only` WASM
(`pkg/page/tearleads_page_wasm_bg.wasm`). This page lists every function that
production page code still uses to reach the page WASM, with the main callers
of each, and proposes an order for removing them. It is the audit for step 5.1
of [#4060](https://github.com/a2f0/tearleads/issues/4060) and slice B3 of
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
- Most remaining callers are small UI helpers that need a synchronous answer,
  so they cannot become worker calls as they are. Root-key unlock and
  derivation now run in `EngineIdentityService` on the engine side, leaving
  only the synchronous seed-phrase syntax check on the page.
- Dropping the page WASM altogether still depends on Phase 4 and on replacing
  or moving the remaining UI helpers. See
  [what must go first](#before-the-page-can-drop-the-file).

## How the page loads the file

- In the production web app, `@tearleads/core/wasm` resolves to a module that
  downloads the slim `page-only` WASM (`pkg/page/tearleads_page_wasm_bg.wasm`)
  as a [file of its own](../../../packages/app-web/README.md#the-page-core) and
  compiles it before any of the app's modules run. Slice B8 of #4105 split out
  the asset and slice B6c switched it to the `page-only` build.
- Capacitor ([`vite.config.ts`](../../../packages/app-capacitor/vite.config.ts))
  and Electrobun
  ([`rendererEnvironment.ts`](../../../packages/app-electrobun/src/rendererEnvironment.ts))
  alias `@tearleads/core/wasm` to `@tearleads/core/page-wasm`
  (`pkg/page/inline.js`), which
  [`emitInlineWasm.ts`](../../../packages/core/scripts/emitInlineWasm.ts)
  writes with the slim `page-only` WASM inside it as base64. Everywhere else
  (Node, Bun, tests, and the published `@tearleads/client-sdk` npm package) it
  resolves to full `pkg/inline.js`, and [`packages/api`](../../../packages/api/)
  imports full `pkg/tearleads_wasm_bg.wasm` statically. Nothing is fetched for
  `inline.js`; the module is compiled synchronously on the first call, not on
  import.
- At the audited commit the full WASM was 1,526,178 B (559,552 B gzip) and
  `inline.js` was 2,036,836 B (746,644 B gzip). After pruning unused RPCs and
  non-`State` document projection modes from `page-only`, the shipped
  `page-only` WASM is 282,467 B (105,665 B gzip, ≤ 118,000 B budget) compared
  with 1,283,519 B (436,654 B gzip) for the full core WASM (-75.8% gzip).
- The worker does not load it. Nor do `website`, `ui` or `windowing`. The
  Capacitor and Electrobun renderers load only the slim `page-only` build while
  their engine is native.
- `import type` adds nothing to the page. Slice B6c split pure constants and
  helpers out of WASM-importing modules in `@tearleads/crypto` and marked
  `@tearleads/crypto`, `@tearleads/core`, `@tearleads/api-client`,
  `@tearleads/app-domain`, and `@tearleads/client-sdk` with `sideEffects` so
  bundlers drop unused WASM clients when a module uses only plain helpers such
  as `toFingerprint`, `bytesToHex`, and `KeyingVerificationError`.

## Callers

"Sync" says whether the caller needs its answer in the same call. "RPC" names an
engine RPC that already does the job.

### Unlock only

Before B7 moved identity generation, seed-phrase derivation, and key-package
checks into `EngineIdentityService`, these unlock paths used `identityClient`,
`pqcClient`, and `envelopeClient` on the page. Only the synchronous seed-phrase
syntax check (`identityClient`) remains on the page.

Key packages no longer need the WASM. The engine checks one that comes from
outside, and every package before it is saved to the local identity registry
(`checkPackage` in
[`engineIdentityKeys.ts`](../../../packages/client-sdk/src/engine/engineIdentityKeys.ts)).
One that the device saved itself lies under AES-256-GCM, so loading it at the
start checks only its fingerprint. The same check in a worker at every start
would take 38 ms or more in place of 7 ms.

| Caller | Reached from | Sync | RPC |
| --- | --- | --- | --- |
| Seed phrase check | `useDevicePairingAndRecoveryActions.ts:354`, [`recoveryKeyScanPhrase.ts:7`](../../../packages/app/src/identity/recoveryKeyScanPhrase.ts) | scan only | partly: `RemoteAuthWorkflow`, recover with a seed phrase |

`EngineIdentityService` now answers identity creation, phrase derivation
(including manual dev/demo seeding in
[`engineSeedAccounts.ts`](../../../packages/app/src/providers/seed/engineSeedAccounts.ts)),
and key-package checks without an open database, leaving only the synchronous
phrase syntax check during QR/form input on the page.

### Can move to the worker

These run after the database opens and can wait for an answer.

| Caller | Reached from | RPC |
| --- | --- | --- |
| Backup file header | [`BackupRestoreController.ts:261`](../../../packages/app/src/mini-apps/backup-restore/BackupRestoreController.ts) | `InspectBackup`, but it takes the whole archive; the page wants one flag from the header |

Two-factor setup and enable in
[`useTwoFactorPanel.ts`](../../../packages/app/src/mini-apps/identity-manager/two-factor/useTwoFactorPanel.ts)
now require `EngineClient` (failing closed when the local engine is offline
instead of falling back to page-WASM `PqcService/MlDsa87Sign`), security
incident ids in
[`securityIncidents/index.ts`](../../../packages/client-sdk/src/client/securityIncidents/index.ts)
use WebCrypto (`toFingerprint`), and Continuity seeding digests/UUIDs in
[`continuityAssets.ts`](../../../packages/app-domain/src/document-types/continuity/continuityAssets.ts)
and
[`seedAccount.ts`](../../../packages/app-domain/src/providers/seed/seedAccount.ts)
now use WebCrypto SHA-256 and HMAC-SHA256 instead of page WASM.

### Small UI helpers

Nearly all of these need a synchronous answer: they run in a reducer, a render,
or a form check. The exceptions are the roster and metadata slots, whose callers
already wait.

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
| Pairing code check | `parseDevicePairingToken` | [`useApproveDevicePairingActions.ts:22`](../../../packages/app/src/components/identity/device-pairing/useApproveDevicePairingActions.ts) | both | `RemoteAuthWorkflow`, inspect device pairing |

### Phase 4

These come through `engine-workflows`. They are Team A's, and this audit
proposes no change to them.

| File | Reaches the WASM for |
| --- | --- |
| [`engineSessionRoot.ts:183,209,216`](../../../packages/client-sdk/src/engine-workflows/auth/engineSessionRoot.ts#L183) | database error class (`classifyDatabaseFailure` / `retryWhileDatabaseBusy`, already listed under Small UI helpers with a TS fallback) |

Three earlier Phase 4 rows are now gone:

- Attachment SHA-256 hashing moved into the Rust engine in `#4420`, and the
  remaining engine-loss recovery check in
  [`engineDocumentEditRecovery.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentEditRecovery.ts)
  now uses WebCrypto (`toFingerprint`).
- Artifact signer naming (`parseArtifactSigner` / `deviceSignerName`) no longer
  has any production page callers.
- Both `LoadDocumentSyncState` (`#4463`) and `ListItemWindow` now return the
  refusal `category` directly from Rust, and
  [`favoriteSyncState.ts`](../../../packages/app/src/mini-apps/favorites/hooks/favoriteSyncState.ts)
  forwards `PendingWriteQueueItem.category`, so
  [`createContainerDocumentObjectSyncState`](../../../packages/client-sdk/src/workflows/container-contents/syncState.ts)
  and [`engineContainerItemWindow.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineContainerItemWindow.ts)
  no longer call `ClientSyncService/ClassifySyncRefusal` (which is now excluded
  from the slim `page-only` WASM router).

## In the bundle but not called

A symbol-level search of every `packages/*/src`, then a text search of
`packages` and `scripts`, found page code with no production caller. Slice B6b
removed sign-in, the principal policy readers and manifest citations in the API
client, the sync refusal helpers in the SDK, and the contact projection and seed
helpers in the app domain. Slice B6c (`#4441`, `#4443`) then removed
`getProjectionPolicyHistoryPages`, `buildInitialGroupPolicyRequest`,
`projectStoredDocumentState`, `extractStoredDocumentSearchProjection`,
`extractStoredDocumentCalendarProjection`, and the per-definition `project`,
`extractSearchText`, and `extractCalendarItems` callbacks. Only this remains:

- SDK: `IdentityService.generate` and `importSeedPhrase`, which the
  [initialization guide](../client-sdk/sdk-initialization.md) documents.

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
5. **Pairing code checks.** Descriptor validation and canonical framing already
   run in TypeScript
   ([`userDeviceDescriptor.ts`](../../../packages/crypto/src/keying/userDeviceState/userDeviceDescriptor.ts))
   matching Rust byte for byte; only `parseDevicePairingToken` still calls page
   WASM.
6. **Slots and hashes.** Security incident ids and Continuity seeding
   ([`continuityAssets.ts`](../../../packages/app-domain/src/document-types/continuity/continuityAssets.ts),
   [`seedAccount.ts`](../../../packages/app-domain/src/providers/seed/seedAccount.ts))
   already use WebCrypto. Compute each organization's slots once with WebCrypto
   and keep them in a provider, since renders need them at once, and move the
   identity link fingerprint to WebCrypto as well (signed policy members use the
   link's fingerprint, so its framing must match the vector in
   [`identity.rs`](../../../packages/core/crates/tearleads-core/src/handlers/identity.rs)).
   Blocked only by the remaining callers becoming asynchronous where they are
   not.
7. **Two-factor fallback.** [`useTwoFactorPanel.ts`](../../../packages/app/src/mini-apps/identity-manager/two-factor/useTwoFactorPanel.ts)
   is now engine-only (failing explicitly when no `EngineClient` is open), so
   no production page code calls `PqcService/MlDsa87Sign`. Deleting the legacy
   signing in the SDK's
   [`twoFactor/index.ts`](../../../packages/client-sdk/src/client/twoFactor/index.ts)
   remains follow-up work once `bob-and-alice` and `chaos-monkey` scenarios
   stop calling `beginSetup` and `enable` directly (which changes the exported
   `TwoFactor` type in the [public API](../client-sdk/public-api.md)).
8. **Unlock paths for root-key identities.** Done in B7 (`EngineIdentityService`)
   and slice B6c (`engineSeedAccounts.ts`). Identity creation, seed-phrase
   derivation, and key-package checks run on the engine before a database opens;
   only the synchronous seed-phrase word check remains on the page.

## Before the page can drop the file

Steps 1 to 6 make the page start faster and reduce helper surface, while the
slim `page-only` WASM stays until its last importer is gone. All of these must
be true first:

- Steps 1 to 6 are done, plus removing the remaining seed-phrase syntax check.
- Phase 4 has moved the remaining `engine-workflows` callers above.
- The remaining unused paths (`IdentityService.generate` / `importSeedPhrase`)
  stay tree-shaken out of page bundles (done via `sideEffects` in slice B6c).

The WASM itself stays for [`packages/api`](../../../packages/api/), Node and Bun.

## A file with only the helpers

The UI helpers stay in Rust, and slice B6c shipped a slim `page-only` build of
`tearleads-wasm` (`pkg/page/tearleads_page_wasm_bg.wasm` and
`pkg/page/inline.js`) alongside the full `pkg/tearleads_wasm_bg.wasm` build.
Rather than altering `tearleads-proto/build.rs`, `tearleads-core`,
`tearleads-client`, `tearleads-viewmodels`, and `tearleads-ffi` expose static
`dispatch_page_request` routers that reference only the browser/renderer helper
handlers, so LTO and `wasm-opt -Oz` drop PQC, envelope, keying verification,
transparency, and stateful ViewModel sessions.

| Build | Raw bytes | WASM with gzip | Budget |
| --- | --- | --- | --- |
| Full core (`tearleads_wasm_bg.wasm`) | 1,283,519 B | 436,654 B | 540,000 B |
| Slim page helpers (`page/tearleads_page_wasm_bg.wasm`) | 282,467 B | 105,665 B | 118,000 B |

These RPCs are routed by `page-only`:

- `CoreService`: `Ping`.
- `SliceViewModelService`: all.
- `DocumentProjectorService`: all methods, with `ProjectDocument` restricted to
  `DocumentProjectionMode::State` (excluding `Search`, `Calendar`, and
  `Contact` extractors).
- `RuntimeViewModelService`: `ResolveAppHostProfile`,
  `TransitionDeviceResetGate`, `TransitionRootBootstrap`,
  `TransitionSeedRunner`, `TransitionProvisionedPull`,
  `TransitionSystemBootstrap`, `TransitionAppRuntime`.
- `ClientPersistenceService`: `ClassifyDatabaseErrorChain`.
- `ClientBackupService`: `ParseBackupFileHeader`.
- `HashService`: `Sha256`.
- `IdentityService`: `NormalizeSeedPhrase`, `ValidateSeedPhrase`,
  `UserIdentityBundleFingerprint`.
- `UserDeviceStateService`: `ParseDevicePairingToken`.

`PqcService`, `EnvelopeService`, `CanonicalService`,
`ContainerKeyingService`, `DocumentKeyingService`, `PrincipalKeyingService`,
`TransparencyService`, `HashService/Sha256StreamUpdate`,
`HashService/Sha256StreamFinalize`, `HashService/HmacSha256`,
`IdentityService/DeriveIdentityKeyPairs`, `IdentityService/CreateSeedPhrase`,
`UserDeviceStateService/FormatDevicePairingToken`, `ClientEngineService`,
`ClientStorageSessionService`, `ClientSubsystemsService`, `ClientSyncService`,
`ViewModelService`, and non-`State` `DocumentProjectorService/ProjectDocument`
modes are excluded and return `UNIMPLEMENTED` in the slim page build.
