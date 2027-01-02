# Client SDK Seams: Design And Composition

Part of [client SDK seams](../client-sdk-seams.md).

## Seams

`bun run lint:doc-links` fails when a linked file stops declaring its port.

| Seam | Port or singleton | Production adapter | Other implementations |
| --- | --- | --- | --- |
| Reactive Rust engine transport | [`EngineTransport`](../../../../packages/client-sdk/src/engine/engineClientTypes.ts) (`dispatch`, `subscribe`, `close`) | [`workerEngineTransport.ts`](../../../../packages/client-sdk/src/engine/workerEngineTransport.ts) (browser worker), [`remoteEngineTransport.ts`](../../../../packages/client-sdk/src/engine/remoteEngineTransport.ts) (native IPC) | [`directEngineTransport.ts`](../../../../packages/client-sdk/src/engine/directEngineTransport.ts) in-process host for tests |
| Engine runtime shell | [`createEngineRuntimeShell`](../../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts) | Wires `EngineClient` into `tearleads.*` facades via [`engineRuntimeShellFacades.ts`](../../../../packages/client-sdk/src/client/runtime/engineRuntimeShellFacades.ts) | In-memory engine hosts in [`engineClient.test.ts`](../../../../packages/client-sdk/src/engine/engineClient.test.ts) |
| Domain download history | [`CompletedDownloadHistory`](../../../../packages/core/crates/tearleads-runtime/src/sync/sync_download_history.rs) + [`getOrCreateEngineDownloadHistoryStore`](../../../../packages/app/src/providers/sdk/domainDownloadHistory.ts) | Engine-owned bounded history read/cleared via `listDownloadHistory` / `clearDownloadHistory` (`sync-queues` slice) | Snapshot types in [`downloadHistory.ts`](../../../../packages/client-sdk/src/data/sync/downloadHistory.ts) |
| Identity change preparation | [`IdentityChangePreparation`](../../../../packages/client-sdk/src/client/identity/index.ts) | [`Blobs`](../../../../packages/client-sdk/src/client/blobs/index.ts) prepares a store and returns a commit that only assigns state | No-op preparation in identity/session tests |
| Engine document write probes | [`registerEngineDocumentWriteProbe`](../../../../packages/client-sdk/src/engine-workflows/engineDocumentWritesRegistry.ts) | WeakMap per `EngineClient`, queried by [`hasPendingEngineDocumentWrites`](../../../../packages/client-sdk/src/engine-workflows/engineDocumentWritesRegistry.ts) before restart | None |
| Rust Sans-I/O host ports | [`ports.rs`](../../../../packages/core/crates/tearleads-client/src/ports.rs) (`StoragePort`, `BlobStorePort`, `HttpPort`, `ClockPort`, `RngPort`, `BulkCryptoPort`) | Native [`tearleads-sqlite`](../../../../packages/core/crates/tearleads-sqlite/src/storage_port.rs) & [`tearleads-host`](../../../../packages/core/crates/tearleads-host/), browser [`host_bridge.rs`](../../../../packages/core/crates/tearleads-runtime/src/host_bridge.rs) | Deterministic `SimClock`, `SimRng`, and `SimServer` in [`tearleads-sim`](../../../../packages/core/crates/tearleads-sim/src/lib.rs) |
| Reconciliation & sync lanes | [`reconciliation.rs`](../../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs), [`lane.rs`](../../../../packages/core/crates/tearleads-client/src/sync/lane.rs), [`catchup.rs`](../../../../packages/core/crates/tearleads-client/src/sync/catchup.rs) | [`SyncEngine`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs) + [`coLocatedRustSyncRunner.ts`](../../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts) | Seeded simulation and step-machine tests in [`sync_coordinator_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_coordinator_tests.rs) |
| Local document index maintenance | [`backfill.rs`](../../../../packages/core/crates/tearleads-engine/src/editing/backfill.rs) | Driven per open engine scope for search and calendar projections by [`engineDocumentIndexes.ts`](../../../../packages/app/src/providers/engine/search/engineDocumentIndexes.ts) | Backfill tests in [`editing_backfill_projection_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/editing/tests/editing_backfill_projection_tests.rs) |
| Principal policy & history workflows | [`policy_history.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/policy_history.rs), [`group_commit.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/group_commit.rs), [`policy_mutations.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/policy_mutations.rs), [`policy_journal.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/policy_journal.rs) | Invoked through [`engineOrgGroupCommit.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineOrgGroupCommit.ts), [`engineOrgPolicyWorkflows.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineOrgPolicyWorkflows.ts) and [`engineOrgPolicyHistory.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineOrgPolicyHistory.ts) | Scripted HTTP tests in [`admin_policy_history_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_tests.rs) |
| Blob attachment I/O | [`attachments/upload.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs), [`hydrate.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs), [`detach.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/attachments/detach.rs) | Step-driven attachment lanes in [`step_attach.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach.rs) | Scripted upload/hydrate tests in [`sync_attachments_upload_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_tests.rs) |
| Remote container & document workflows | [`mutations/workflows.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows.rs), [`executor_doc.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc.rs), [`step_doc.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc.rs) | Dispatched through [`engineContainerRemoteWorkflow.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineContainerRemoteWorkflow.ts) and [`engineDocumentStore.ts`](../../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentStore.ts) | Scripted sync and security tests in [`sync_document_flow_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_document_flow_tests.rs) |
| SQLite repositories | [`tearleads-client/src/repos/`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs) (`checkpoints`, `containers`, `device_enrollments`, `document_listing_revalidations`, `document_projections`, `document_runtime`, `documents`, `history`, `identity_pins`, `incidents`, `intents`, `org_data_usage`, `org_ops`, `org_read_model`, `principal_history`, `principal_policy`, `principal_policy_journal`, `search`, `verdicts`, `verified_manifests`, `watermarks`) | Synchronous `SAVEPOINT`-scoped SQL over [`StoragePort`](../../../../packages/core/crates/tearleads-client/src/ports.rs) | Native SQLite repo tests in [`tearleads-sqlite`](../../../../packages/core/crates/tearleads-sqlite/src/repo_runtime_tests.rs) |
| Organization sync pauses | `OrganizationPauseGate` in [`coordinator_types.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_types.rs) | Persisted per organization and read by [`engineOrgQueries.ts`](../../../../packages/client-sdk/src/engine-workflows/org/engineOrgQueries.ts) and `SyncEngine` | Coordinator tests in [`sync_coordinator_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_coordinator_tests.rs), and the scenarios in [`organizationSyncPause.test.ts`](../../../../packages/bob-and-alice/src/scenarios/organizations/organizationSyncPause.test.ts) |

## Where code goes

[`data/`](../../../../packages/client-sdk/src/data/),
[`workflows/`](../../../../packages/client-sdk/src/workflows/), and
[`client/`](../../../../packages/client-sdk/src/client/) hold folders (not loose
modules) mapped to [subsystems](../../../subsystems.md) in
[`scripts/architecture/subsystems.ts`](../../../../scripts/architecture/subsystems.ts)
or one shared role. In [`data/`](../../../../packages/client-sdk/src/data/), the
root
holds only its [`README`](../../../../packages/client-sdk/src/data/README.md)
(`bun run lint:files` rejects any other file there):

- Domain folders ([`backup/`](../../../../packages/client-sdk/src/data/backup/),
  [`blobs/`](../../../../packages/client-sdk/src/data/blobs/),
  [`containers/`](../../../../packages/client-sdk/src/data/containers/),
  [`documents/`](../../../../packages/client-sdk/src/data/documents/),
  [`principals/`](../../../../packages/client-sdk/src/data/principals/),
  [`sync/`](../../../../packages/client-sdk/src/data/sync/),
  [`trustedUserIdentity/`](../../../../packages/client-sdk/src/data/trustedUserIdentity/))
  hold contracts and helpers;
  [`keyingProjectionVerification/`](../../../../packages/client-sdk/src/data/keyingProjectionVerification/)
  holds cancellation contracts and Rust-engine regression tests
  ([`cancellation.ts`](../../../../packages/client-sdk/src/data/keyingProjectionVerification/cancellation.ts)),
  and [`keying/`](../../../../packages/client-sdk/src/data/keying/) holds shared
  [keying primitives](../../../keying-design.md).
- [`shared/`](../../../../packages/client-sdk/src/data/shared/) holds cross-layer
  helpers
  ([`DomainScope`](../../../../packages/client-sdk/src/data/shared/domainScope.ts),
  [`SecurityIncidentReporter`](../../../../packages/client-sdk/src/data/shared/securityIncidents.ts),
  [`rustClient.ts`](../../../../packages/client-sdk/src/data/shared/rustClient.ts)
  for synchronous `@tearleads/core` `tearleads-client` RPCs, `errorMessage`,
  record readers, User Timing marks); single-subsystem helpers stay in their
  folder.
- [`blobs/`](../../../../packages/client-sdk/src/data/blobs/),
  [`sqlite/`](../../../../packages/client-sdk/src/data/sqlite/), and
  [`sync/`](../../../../packages/client-sdk/src/data/sync/) support local blob
  storage, SQLite transport/availability, and sync telemetry, while canonical
  SQLite repositories live in Rust under
  [`tearleads-client/src/repos/`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs).
- Top-level runtime folders sit alongside `data/`, `workflows/`, and `client/`:
  [`engine/`](../../../../packages/client-sdk/src/engine/) holds the reactive
  `EngineClient` and its worker, direct, and remote transports;
  [`engine-workflows/`](../../../../packages/client-sdk/src/engine-workflows/)
  holds thin TypeScript adapters dispatching commands to the Rust engine;
  [`stores/`](../../../../packages/client-sdk/src/stores/) holds shared store
  type contracts; and
  [`sqlite/engine-worker/`](../../../../packages/client-sdk/src/sqlite/engine-worker/)
  holds the co-located browser Rust engine Dedicated Worker and dual-pack OPFS
  blob store.

In [`workflows/`](../../../../packages/client-sdk/src/workflows/), the root
holds only
its [`README`](../../../../packages/client-sdk/src/workflows/README.md); each folder
is a workflow facade except [`shared/`](../../../../packages/client-sdk/src/workflows/shared/)
(runtime input contracts). In [`client/`](../../../../packages/client-sdk/src/client/),
the root holds only [`index.ts`](../../../../packages/client-sdk/src/client/index.ts):

- Each `tearleads.*` facade with its own subsystem has a folder whose `index.ts`
  is the facade: [`blobs/`](../../../../packages/client-sdk/src/client/blobs/),
  [`containerContents/`](../../../../packages/client-sdk/src/client/containerContents/),
  [`deviceFirst/`](../../../../packages/client-sdk/src/client/deviceFirst/),
  [`documents/`](../../../../packages/client-sdk/src/client/documents/),
  [`identity/`](../../../../packages/client-sdk/src/client/identity/),
  [`organizations/`](../../../../packages/client-sdk/src/client/organizations/),
  [`root/`](../../../../packages/client-sdk/src/client/root/),
  [`securityIncidents/`](../../../../packages/client-sdk/src/client/securityIncidents/),
  [`session/`](../../../../packages/client-sdk/src/client/session/), and
  [`twoFactor/`](../../../../packages/client-sdk/src/client/twoFactor/). Helpers
  that
  only one facade uses sit beside it.
- [`runtime/`](../../../../packages/client-sdk/src/client/runtime/) holds live
  client state
  ([`Database`](../../../../packages/client-sdk/src/client/runtime/database.ts),
  [`Events`](../../../../packages/client-sdk/src/client/runtime/events.ts),
  [`Network`](../../../../packages/client-sdk/src/client/runtime/network.ts),
  [`ApiVersion`](../../../../packages/client-sdk/src/client/runtime/apiVersion.ts),
  [`SyncBillingGate`](../../../../packages/client-sdk/src/client/runtime/syncBillingGate.ts))
  and the workflow runtime with the adapters the composition root builds for it,
  such as principal mutation dispatch.
- [`host/`](../../../../packages/client-sdk/src/client/host/) holds contracts the
  embedding app implements, such as
  [`Logger`](../../../../packages/client-sdk/src/client/host/logger.ts) and
  [`FileSaver`](../../../../packages/client-sdk/src/client/host/fileSaver.ts),
  when no single
  facade owns them. Its
  [`README`](../../../../packages/client-sdk/src/client/host/README.md) lists them.
- [`billing/`](../../../../packages/client-sdk/src/client/billing/) and
  [`localKeyring/`](../../../../packages/client-sdk/src/client/localKeyring/) hold
  the purchase and local keyring adapters.

Inside a large folder, each feature gets a subfolder:

- A facade file beside a folder of the same name becomes that folder's
  `index.ts`, so import paths keep working.
- About four or more production files built around one behavior become a
  subfolder named for it, and a file named like that subfolder becomes its
  `index.ts`. Tests and fixtures move with their subjects.
- Other file names stay as they are, so searches keep finding them and no
  folder grows a set of ambiguous `types.ts` files.
- The folder root keeps its facade, its runtime, and the helpers several
  features share. An ls-lint budget pins the root's file count, so a new
  module goes into a feature folder or raises the budget on purpose. Aim for
  about 40 files directly in any folder.

## Ports and adapters

Name the port for the capability and the field for the role:
`historyReader: PrincipalPolicyPageReader`, not `apiClient`. Keep the name
`apiClient` only where the value really is a slice of the API client, such as
one that also recovers pending mutations.

Let the existing object be the adapter when its methods already match:
pass the object (`currentPolicyReader: input.apiClient`), not a lambda or a
`.bind` around one of its methods. A method called on the object keeps its
`this`; a detached method does not, and the rewrap hides that.
When the API client may lack a method (`Partial<…>` runtimes), a small
`api…Reader(apiClient)` function returns the port or `undefined`.

Declare the signature once, in the port, and have API slices extend it. Ten
copies of one signature drift independently; one port changes in one place.

A port changes where data comes from, never what is verified. Every page or
bundle a reader returns is untrusted input to the same verifier, whichever
adapter supplied it. Say so in the port's doc comment.

## When not to add a port

Add a port only for a collaborator that has, or a test needs, a second
implementation. Registration replays provisioned bundles and the
directory check serves pinned [heads](../../../glossary/sync.md#head), so the readers
earn their ports.

Do not wrap single-implementation code in an interface. Principal-policy
persistence spans about thirteen modules with one SQLite implementation, and
tests already run against in-memory SQLite; a store port there would add
indirection without a second adapter. The verifier's bundle reader below is a
host interface for dependency direction, not a store port, and it covers only
the three reads verification makes.

Do not replace a fake that exercises trust-boundary code. Tests that serve
[policy pages](../../../principals/principal-history-transport.md) from a
`Bun.serve` fake run the real API client iterator, which checks head pinning,
ordering, cursors, and resume. An in-memory reader would skip those checks.

Do not merge look-alike code on verifier paths when the call sites differ. Four
workflows read "the retained bundle at this head, else the current one", but
one needs to know where the bundle came from, one hard-codes the group type,
and one reads the cache only when it has a head. A shared helper would hide
those differences.

## Host interfaces and the composition root

A component receives runtime collaborators (timers, lane registration, the
clock) through its host interface, never by importing their module. The
composition root constructs the real ones; tests pass fakes such as a manual
clock that steps timers deterministically.

A host interface also keeps dependencies pointing down when a lower component
needs a decision only an upper one can make. In the Rust core, `tearleads-client`
declares pure Sans-I/O port traits
([`ports.rs`](../../../../packages/core/crates/tearleads-client/src/ports.rs))
and `tearleads-engine` composes them with storage, HTTP, and bulk-crypto
adapters provided by native hosts, the browser worker, or deterministic test
harnesses.

In TypeScript, `EngineClient` receives an
[`EngineTransport`](../../../../packages/client-sdk/src/engine/engineClientTypes.ts)
instead of importing worker or native-bridge modules directly, so browser
workers, native IPC bridges, and in-process test engines share the same client
contract.

State that multiple subsystems share lives in a neutral lower module: for
example, download history lives in
[`data/sync/`](../../../../packages/client-sdk/src/data/sync/) and document
write probes live in
[`engine-workflows/engineDocumentWritesRegistry.ts`](../../../../packages/client-sdk/src/engine-workflows/engineDocumentWritesRegistry.ts).

## Scoped singletons

Process-local state that belongs to one database or one domain scope lives in
a single object from `getOrCreate<Name>(scope)`:

```ts
const coordinators = new WeakMap<ExecSql, PrincipalPolicyCoordinator>();

export function getOrCreatePrincipalPolicyCoordinator(execSql: ExecSql) {
  const database = resolveCanonicalExecSql(execSql);
  let coordinator = coordinators.get(database);
  if (!coordinator) {
    coordinator = createPrincipalPolicyCoordinator();
    coordinators.set(database, coordinator);
  }
  return coordinator;
}
```

- Key per-database state by
  [`resolveCanonicalExecSql(execSql)`](../../../../packages/client-sdk/src/data/sqlite/sqlExec.ts),
  so a
  transaction's locked executor reaches the same object as the client's
  executor. Key per-scope state by `DomainScope`.
- Group state that shares a scope and a subject into one object rather than
  one `WeakMap` per concern. Callers then read
  `getOrCreatePrincipalPolicyCoordinator(execSql).queueRecovery(…)`, and a
  reader finds every piece of that state in one file.
- Never hold this state in a plain module-level `Map` or a process-global
  singleton. A test isolates by creating a new database or scope, which gets a
  fresh object, so nothing needs resetting.
- Share primitives inside the singleton, such as one keyed queue for both the
  recovery queue and the journal lane.
- Document re-entrancy. Work queued on a keyed queue must not queue again on
  the same key, or it waits on itself.

When the grouped state is a behavior with its own collaborators, the singleton
becomes a service: one entry point composing the ports and per-scope state,
replacing option bags that thread the same collaborators through every call.
[Services](#services) sets the conventions.

## Services

A subsystem whose functions thread the same collaborators through option bags
becomes one service class or engine runtime facade. The tiers run facade
([`client/<name>`](../../../../packages/client-sdk/src/client/)) → engine
adapters and reactive client
([`engine-workflows/`](../../../../packages/client-sdk/src/engine-workflows/) →
[`engine/`](../../../../packages/client-sdk/src/engine/)) → Rust engine &
repositories
([`tearleads-engine`](../../../../packages/core/crates/tearleads-engine/src/lib.rs)
→ [`tearleads-client/src/repos/`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs))
→ host SQLite/blob/HTTP runtime
([`sqlite/engine-worker/`](../../../../packages/client-sdk/src/sqlite/engine-worker/),
[`tearleads-sqlite`](../../../../packages/core/crates/tearleads-sqlite/src/lib.rs),
and [`data/sqlite`](../../../../packages/client-sdk/src/data/sqlite/)), with
synchronous `@tearleads/core` RPCs via
[`rustClient.ts`](../../../../packages/client-sdk/src/data/shared/rustClient.ts)
available beside them.

![A client facade calls workflow services directly or through reconciliation and headless stores; workflow services call repositories over ExecSql SQLite runtimes and synchronous Rust core RPCs. The composition root, a scoped singleton, or a test builds the service.](../../../diagrams/client-sdk-service-tiers.svg)

- **Lifetime.** Construct the service where its collaborators are fixed: in the
  composition root
  ([`engineRuntimeShell.ts`](../../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts)),
  in a runtime factory, or through a `getOrCreate<Name>(domainScope)` scoped
  singleton. The service lives as long as the snapshot its collaborators come
  from. `DomainScope` changes with the storage database or signing identity.
- **Constructor and methods.** The constructor takes what is constant for that
  lifetime: the `EngineClient` or API client slices, key material, the blob
  store, the `SecurityIncidentReporter`, loggers, and the clock. Methods take
  what varies per call: ids, an `AbortSignal`, expected heads, online state,
  and per-operation currency checks.
- **Snapshot semantics.** A call reads its collaborators once, when it starts,
  as the bag it replaced did; a value read once at call start must not become
  a live read. A caller that captured a runtime or client for a sync generation
  reads from that same snapshot in the same synchronous step, so a stale
  generation never runs with a newer scope.
- **Splitting a large service.** The facade or engine entry is the subsystem's
  public entry. Feature modules behind it export focused functions taking typed
  input contracts declared beside the subsystem (such as
  [`engineClientTypes.ts`](../../../../packages/client-sdk/src/engine/engineClientTypes.ts)),
  never importing the outer facade back.
- **Repositories.** Canonical SQLite repositories live in Rust under
  [`tearleads-client/src/repos/`](../../../../packages/core/crates/tearleads-client/src/repos/mod.rs)
  (for example
  [`checkpoints.rs`](../../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs)):
  each function takes `&mut S` (`S: StoragePort + ?Sized`), runs inside an
  explicit `SAVEPOINT`, and composes cleanly when a caller is already inside a
  transaction. A subsystem that owns no tables, like Client Blob Storage, has no
  repository.
- **What stays a function.** Pure functions stay functions: verifiers,
  canonical encoders, hash derivations, and normalizers. Convert only code that
  threads collaborators.
- **Tests.** Tests construct the real service or engine over fakes or in-memory
  SQLite; there is no interface over a single implementation. TypeScript engine
  tests use [`directEngineTransport.ts`](../../../../packages/client-sdk/src/engine/directEngineTransport.ts)
  and Rust engine tests use
  [`test_support.rs`](../../../../packages/core/crates/tearleads-engine/src/test_support.rs).
- **Public API.** Replace the bag-taking exports with the class and delete
  them in the same pull request, migrating every caller, rather than keeping
  delegating wrappers. List each removed or renamed export in the pull request.
