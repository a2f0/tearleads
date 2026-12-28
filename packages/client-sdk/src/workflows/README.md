# Client SDK Workflows

Workflow facades compose API, engine commands, verification, and sync without
React or UI. Rust-engine hosts consume the React-free typed workflow facades
exported at `@tearleads/client-sdk/engine-workflows`
([`engine-workflows/index.ts`](../engine-workflows/index.ts)) together with the
runtime shell created by
[`createEngineRuntimeShell`](../client/runtime/engineRuntimeShell.ts).

Local SQLite persistence, Loro CRDT editing and sync, cryptographic keying
verification, attachment encryption, and `.tbu` backup/restore live in Rust
under [`packages/core/crates/tearleads-engine`](../../../core/crates/tearleads-engine/).
The modules remaining under `src/workflows/` provide platform-neutral contracts,
types, diagnostics, billing/root HTTP workflows, and pure metadata helpers.

## Host Contract

- Hosts construct an `EngineClient` (worker, direct, or native-bridge remote
  transport) and pair it with `createEngineRuntimeShell`.
- Scopes follow the [sign-in lifetime](../../../../docs/developer/client-sdk/runtime-behavior.md#sign-in-lifetime):
  every workflow checks `session.captureSignIn()` across async boundaries so a
  logout, account deletion (`deleteAccount`; read-only preflight via
  `getAccountDeletionStatus` does not end a sign-in), or identity switch never
  commits stale state.
- Native desktop and mobile hosts construct their OS-keychain
  `WrappingKeyKeystore` through
  [`createNativeBridgeWrappingKeyKeystore`](../client/localKeyring/nativeBridgeKeystore.ts)
  and their native app-data `LocalKeyringManifestStore` through
  [`createNativeBridgeLocalKeyringManifestStore`](../client/localKeyring/nativeBridgeManifestStore.ts),
  and decode `libtearleads_native` push-event batches through
  [`parseNativeSyncPushBatch`](../engine/nativeSyncPushParser.ts) /
  [`parseNativeSyncPushPayload`](../engine/nativeSyncPushParser.ts).
- See the [SDK guide](../../../../docs/developer/client-sdk.md) and
  [public API reference](../../../../docs/developer/client-sdk/public-api.md).

## Facade Taxonomy

`bun run lint:architecture` guards this taxonomy by rejecting product window
vocabulary in SDK TypeScript source and checking that this table lists every
workflow facade area aggregated by the root SDK entry point once.

| Facade | Ownership | Responsibility |
| --- | --- | --- |
| `blobs` | Platform storage diagnostics | Closed-vocabulary blob bind trace telemetry constants ([`bindTrace.ts`](blobs/upload/bindTrace.ts)). |
| `container-contents` | Platform container contracts | Container info types ([`containerInfoTypes.ts`](container-contents/info/containerInfoTypes.ts)), document info types ([`documentInfoTypes.ts`](container-contents/info/documentInfoTypes.ts)), system-container slot derivation ([`systemSlot.ts`](container-contents/systemSlot.ts)), sync-state helpers ([`syncState.ts`](container-contents/syncState.ts)), and query/search/calendar/pending-write type contracts. |
| `documents` | Platform document diagnostics | History change helpers ([`documentHistoryChange.ts`](documents/history/documentHistoryChange.ts)), raw history unavailability error ([`documentRawHistoryError.ts`](documents/syncPlan/documentRawHistoryError.ts)), document sync trace allowlists ([`syncTrace.ts`](documents/sync/syncTrace.ts)), thumbnail draw logging ([`thumbnailDrawLog.ts`](documents/attachments/thumbnailDrawLog.ts)), and history type contracts. |
| `organizations` | Platform organization administration | Organization sync-billing HTTP workflows and view resolution ([`billing.ts`](organizations/billing.ts)), organization and roster profile document metadata helpers ([`organizationProfileMetadata.ts`](organizations/profiles/organizationProfileMetadata.ts), [`rosterProfileMetadata.ts`](organizations/profiles/rosterProfileMetadata.ts)), policy history type contracts ([`policyHistoryTypes.ts`](organizations/policyHistory/policyHistoryTypes.ts), including `OrganizationPolicyGroupDetailsStatus` and `isComplete`), and typed org read-model contracts. |
| `registration` | Platform runtime | Deterministic registration organization ID derivation ([`registrationIds.ts`](registration/registrationIds.ts)) and legal-terms outdated refusal errors ([`legalTermsOutdatedError.ts`](registration/legalTermsOutdatedError.ts)). |
| `root` | Platform operator administration | Root-only HTTP lookups for identities, organizations, billing, data usage, ops health, scheduled jobs, RevenueCat webhook deliveries, pending blob deletions, audit trails, and identity suspension ([`root/index.ts`](root/index.ts)). Locally gated on the session's server-reported root flag; the API enforces access. |

Name SDK facades after platform state; keep product names in
[`packages/app`](../../../app/).
