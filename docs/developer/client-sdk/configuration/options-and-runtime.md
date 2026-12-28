# Client SDK: Runtime And Constructor Options

Part of [client SDK configuration](../configuration.md).

## Runtime input

Runtime input snapshots expose only these capability groups:

| Group | Fields |
| --- | --- |
| `auth` | `userId`, `defaultOrganizationId`, `organizationId`, `rootContainerId`, `isAuthenticated`, `isRoot` |
| `crypto` | `signingKeyPair`, `signingFingerprint`, `encapsulationKeyPair`, `userEncryptionSecretKeys` |
| `infra` | `dbStatus`, `execSql`, `blobStore`, `documentProjectors` |
| `state` | `containerId`, `domainScope`, `events`, `online`, `serverEventsConnected`, `serverEventsConnectionGeneration`, `serverEventsPendingConnectAttempt`, `peerScope` |
| `util` | `log`, `logError`, `isRemoteSyncBlocked`, `reportSecurityIncident` |

`util.logError` is optional for document/container runtimes. Quarantines, failed
local writes, failed lane runs, and thrown container shares retain the original
`Error` for the host's [private diagnostics](../../operations/sentry.md), and never
change an outcome. Hosts filter their own catches with the exported
[`isDatabaseUnavailableError`](../../../../packages/client-sdk/src/data/sqlite/availability/databaseUnavailable.ts)
and
[`isProjectionVerificationCancelledError`](../../../../packages/client-sdk/src/data/keyingProjectionVerification/cancellation.ts).

`auth.defaultOrganizationId` moves after local reset and finalization in
[billing-purge recovery](../../billing/billing-purge-recovery.md).
Hosts catch
[`PurgedOrganizationRecoveryBillingRequiredError`](../../../../packages/client-sdk/src/client/session/sessionRecoveryErrors.ts)
to activate it
without early local rebind.

`tearleads.containerContents.workflowRuntime()` gives advanced host stores a
runtime that includes root adoption. Custom hosts assembling a store directly
must use `createContainerContentsStoreWorkflowRuntime(input, adopter)`; the
adopter atomically validates and updates the session root. The general workflow
factory has no root-adoption capability. Product code should use the
higher-level helpers.

## Pending writes and diagnostics

`tearleads.containerContents.documentQueries().listPendingWrites()` returns an
identity-wide, locally derived view of durable writes that have not converged.
Pass `{ withLeavers: true }` only when the caller displays what has to leave a
folder before its move goes out (the write queue); leaving it unset defaults to
`false` (`leaver: null`) so always-mounted status indicators and contact guards
avoid that extra scan. Rows are grouped by logical container, document, or
unknown document namespace and include safe navigation metadata plus aggregate
operation counts, attachment bytes, move targets, status, and persisted intent
errors. A document whose read-only revalidation was refused surfaces as a
diagnostic `revalidation` item even with zero queued writes, so a document that
can never refresh is visible; such items carry no local data and never offer the
destructive discard. Serialized Loro updates, local blob storage keys, and
upload cryptographic material stay private. This view answers what remains
pending; sync snapshots show scheduler work and `blobStorageKey` navigation into
Blob Browser.

Two per-row recovery actions pair with that view.
`documentQueries().retryPendingWriteItem(...)` resets the item's parked retry
state (for documents, the durable re-key budget; the recorded terminal failure
clears only alongside queued work — a failure-only revalidation row survives as
the priming ticket and clears on the next clean pass) before the caller re-arms
the sync lanes and, for documents, requests a priming pass. Discarding local
edits on a remote-backed document
([`engineDocumentStoreOps.ts`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentStoreOps.ts),
[`documents.rs`](../../../../packages/core/crates/tearleads-client/src/repos/documents.rs))
is the give-up path when a queue can never converge: one transaction converts
the local record to the freshly-discovered-share shell (queued updates, staged
uploads, durable history, kind projections, and the failure row dropped;
identity, title, placement, and links kept) and the store re-pulls the server
copy. Local-only, unlinked, and move-pending documents are refused. Priming
and container sync re-arming run through the engine sync coordinator
([`coordinator.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/coordinator.rs)).

Document diagnostics keep the default read bounded:
`loadDocumentEditAttribution(...)` uses at most 2,000 compact effective
attribution intervals for contributor and local blame derivation (paired with
`runEngineReadDocumentAccess(...)` in the Rust engine for verified remote
security and attachment details). An explicitly `truncated` result disables
partial blame.
Per-upload provenance is lazy through `loadDocumentAttributionRanges(...)`;
follow `nextCursor` only while a view that needs every range is open (Edit
Ranges, or History, which reads when each change was uploaded). Each range
carries its upload's `createdAt` (when the server stored it) and `signedAt`
(the time its writer signed). Cursors bind the document incarnation and
attribution revision, so stale pages fail instead of mixing histories. Both
reads leave out the updates this device voided for good, so a page may hold
fewer ranges than its limit (see
[edit attribution](../../../sync/advisory-op-spans.md#edit-attribution)).

## Device-first reads, writes, and background reconciliation

`tearleads.deviceFirst.open()` returns one shared scope containing the locally
durable `containerStore`, the synchronously readable `view`, and the background
`reconciler`. Ordinary tree writes persist and update subscribers locally, then
converge through durable sync lanes without blocking on the network. The view's
`ready` reflects **local** hydration only (never auth/network), while the
reconciler owns remote discovery and prioritizes the active container.
Permanently destroy with `documentLinks().purgeDocument` (passing
`expectedContainerId` and `expectedTrashId` pins the menu's folder and Trash
root against concurrent background hydration); remote
purge requires one link and verifies its
[signed proof](../../../sync/document-purge-verification.md). It, and a container
store's `purgeContainer` and `emptyTrash`, delete only what is still in the
selected folder [by its signed
path](../../../sync/document-purge-verification.md#before-a-purge-is-signed). What
was moved out elsewhere is kept: `purgeDocument` then resolves to `null`, and the
other two to `false`. One call deletes everything that was selected when it was
made, [in as many runs as that
takes](../../../sync/document-purge-verification.md#a-deletion-in-several-runs).
`onProgress` reports each run, and `signal` stops the call before the next one,
which then resolves to `false`. `onUnanswered` says that a run took too long to
wait for: it may still delete what it has begun, and no other run follows.
See [device-first.md](../device-first.md).

## Constructor Options

`new Tearleads(options)` accepts a
[`TearleadsOptions`](../../../../packages/client-sdk/src/TearleadsOptions.ts)
object of host adapters
and initial runtime state; its `database` field is `TearleadsDatabaseOptions`:

```ts
const tearleads = new Tearleads({
  apiBaseUrl, apiRequestMetrics, automaticSessionRenewal,
  blobStore, blobStoreFactory, database, documentProjectors, events,
  identity, identityTrustDomain, logger, onSecurityIncident, online,
  peerScope, probeApiNetworkFailures, requestSignal, streamingDownloads,
  thumbnailRenderer, thumbnailsEnabled, verificationDeadline,
});
```

All options are optional: defaults are same-origin API paths, anonymous memory
blob storage (OPFS after identity setup), no identity, ignored `log` messages,
`console.error` errors, and an idle database.

`documentProjectors` takes a prebuilt
[`DocumentProjectorRegistry`](../../../../packages/client-sdk/src/data/documents/documentKindTypes.ts)
or a readonly
array of `DocumentProjectorDefinition` values; prefer definitions for an
app-owned document type list, and the SDK normalizes and caches the registry.
`peerScope` gives each pane distinct Loro peer ids (within a pane, each document
and container uses its own peer id for the signed-in user).
`probeApiNetworkFailures` is covered in
[API network failures](../../api/api-network-failures.md), `thumbnailRenderer` and
`thumbnailsEnabled` in [thumbnails](../thumbnails.md). `requestSignal` stops
command work while allowing authenticated remote logout to finish.

HTTP uses `apiBaseUrl` ([SDK hosting](../sdk-hosting.md));
`identityTrustDomain` overrides it for identity pins, links, and member bundle
commitments and must match the API's configured domain
([trust domain](../trusted-user-identity.md#trust-domain-configuration)).
Pass `database.client`
([`ExecSqlClientLike`](../../../../packages/client-sdk/src/data/sqlite/sqlExec.ts))
so the SDK builds the canonical
`ExecSql` adapter, or `database.execSql` when the host owns it.

`onSecurityIncident` fires after a typed keying-verification failure is durably
appended. Read rows with `await tearleads.securityIncidents.list()`, watch them
with `subscribe(listener)`, and append a host-found failure (such as two purge
proofs in a backup merge) with `record(error, context)` given a
[`KeyingVerificationError`](../../../../packages/crypto/src/keying/core/verificationError.ts)
and
[`SecurityIncidentContext`](../../../../packages/client-sdk/src/data/shared/securityIncidents.ts)
(`"recorded"` once
durable, else `"buffered"` or `"failed"`). Incidents hold code, operation,
timestamps, repeat count, protocol hashes, and object identity/trust domain;
repeats coalesce, the newest 1,000 per trust domain are kept, and no error text
or content is stored. `list()` returns `null` while the database is unavailable;
startup detections wait in a bounded buffer and transport errors add none.

For SQLite initialization, lifecycle methods, identity generation, and blob
storage, see [SDK initialization](../sdk-initialization.md). For disposable
verifiers, `verificationDeadline` bounds API calls across discovery and caps
document writer projections at 8 MiB (logout still revokes the session);
`automaticSessionRenewal: false` keeps one sign-in for a bounded command, and
`streamingDownloads` controls streaming attachment downloads.
