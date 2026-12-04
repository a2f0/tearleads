# Client SDK seams

How components inside [`packages/client-sdk`](../../../packages/client-sdk/) meet,
so each can be read, tested, and changed on its own. Apply these patterns when
adding a collaborator, extracting a component, or touching a seam. The
`isolate-sdk-component` skill is the step-by-step workflow; this page is its
reference.

## Vocabulary

- **Port**: an interface named for what a component needs (`…Reader`,
  `…Clock`, `registerLane`), not for who provides it.
- **Adapter**: the object that satisfies a port. Often an existing object
  already does, as the API client does for the
  [principal-policy](../../glossary/principals.md#principal-policy-state) readers.
- **Host interface**: the set of ports one component receives from its caller,
  such as `ReconciliationHost`.
- **Composition root**: where production adapters are wired to ports:
  [`src/Tearleads.ts`](../../../packages/client-sdk/src/Tearleads.ts),
  [`src/client/deviceFirst/`](../../../packages/client-sdk/src/client/deviceFirst/),
  and the workflow runtime in
  [`src/client/runtime/workflowRuntime.ts`](../../../packages/client-sdk/src/client/runtime/workflowRuntime.ts).
- **Scoped singleton**: one object per database or per domain scope, returned
  by a `getOrCreate…(scope)` function backed by a module-private `WeakMap`.

## Seams

`bun run lint:doc-links` fails when a linked file stops declaring its port.

| Seam | Port or singleton | Production adapter | Other implementations |
| --- | --- | --- | --- |
| Reconciliation timers and lanes | [`ReconciliationHost`](../../../packages/client-sdk/src/sync/reconciliation/serviceTypes.ts) (`clock`, `registerLane`) | [`systemReconciliationClock`](../../../packages/client-sdk/src/sync/reconciliation/clock.ts), the domain sync coordinator | Manual clock in tests |
| Principal policy history | [`PrincipalPolicyHistoryReader`](../../../packages/client-sdk/src/workflows/principals/principalPolicyHistoryReader.ts) (`historyReader`) | The API client, via `apiPrincipalPolicyPageReader` | Registration's provisioned bundles; directory discovery's page replay |
| Current principal policy | [`CurrentPrincipalPolicyReader`](../../../packages/client-sdk/src/workflows/principals/currentPrincipalPolicyReader.ts) (`currentPolicyReader`) | The API client, as is | [`directoryPinnedPolicyReader`](../../../packages/client-sdk/src/workflows/organizations/groupNames/organizationGroupNamePolicies.ts) for the group-name authority check |
| Principal policy process state | [`getOrCreatePrincipalPolicyCoordinator(execSql)`](../../../packages/client-sdk/src/data/principals/principalPolicyCoordinator.ts) | One coordinator per database | None |
| Acknowledged principal currents | [`PrincipalAcknowledgementChecks`](../../../packages/client-sdk/src/workflows/principals/acknowledgements/principalAcknowledgementChecks.ts), the host for [`recordAcknowledgedPrincipalCurrents`](../../../packages/client-sdk/src/workflows/principals/acknowledgements/acknowledgedPrincipalCurrents.ts) | The organization mutation checks bound by [`retainAcknowledgedPrincipalCurrents`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/retainAcknowledgedPrincipalCurrents.ts) | None |
| Document placement cleanup | [`DocumentPlacementCleanup`](../../../packages/client-sdk/src/data/persistence/documents/documentDeletionPort.ts) (`runtime.deleteDocumentPlacements`), which document deletion runs inside its transaction to remove the document's container links, their tombstone holds, and its queued placement intents | Container Contents' `deleteDocumentPlacements`, bound by the workflow runtime for the documents facade, by the Container Contents documents runtime, and by the standalone `createDocumentsWorkflowRuntime` | None; tests bind the real cleanup |
| Organization operations in container contents | [`ContainerContentsOrganizationHost`](../../../packages/client-sdk/src/workflows/container-contents/container-state/organizationHost.ts) (`runtime.organizations`): group share, current group policy, group metadata name, metadata-root authority and reload | [`containerContentsOrganizationHost`](../../../packages/client-sdk/src/workflows/organizations/containerContentsHost.ts), bound by the workflow runtime and the standalone `createContainerContentsWorkflowRuntime` | None; tests bind the real host |
| Domain sync lanes | [`getOrCreateDomainSyncCoordinator(domainScope)`](../../../packages/client-sdk/src/data/sync/syncCoordinator.ts) | One coordinator per domain scope | None |
| Local document index maintenance | [`DocumentIndexesHost`](../../../packages/client-sdk/src/client/deviceFirst/documentIndexes.ts) (`canIndex`, `runPass`, `subscribeToDocumentChanges`, `subscribeToRuntime`, `logError`) | [`createDocumentIndexesHost`](../../../packages/client-sdk/src/client/deviceFirst/documentIndexesHost.ts), bound once per device-first scope | Fake host with deferred passes in `documentIndexes.test.ts` |
| Staged rotation baseline uploads | [`getOrCreateStagedBaselineUploads(execSql)`](../../../packages/client-sdk/src/workflows/documents/baselineStage/stagedBaselineUploads.ts), at most one upload a document: the stage a writer is filling and what it remembers of each staged segment | One registry per database, in memory, so a sync's heal and an unlink of one document share an upload, and the attempt after a refusal finds it | A registry that stores its uploads through `execSql` would resume across a restart; none exists yet |
| Container metadata writer peers | [`getOrCreateRuntimeMetadataWriterPeers(domainScope)`](../../../packages/client-sdk/src/workflows/container-contents/metadata/metadataWriterPeers.ts), module-private to [`metadataWriterPeers.ts`](../../../packages/client-sdk/src/workflows/container-contents/metadata/metadataWriterPeers.ts) | One peer table per domain scope, read before and after every local metadata write, so a copy borrows the writer peer only while no other document may write it, and before a sync pass imports a served page that extends the peer | A per-document table for a document on a fresh peer and its copies |
| Document listing coverage | [`getOrCreateDocumentListingCoverage(domainScope)`](../../../packages/client-sdk/src/stores/documents/listingCoverage.ts), which says whether the scope's listings vouch for a container's documents, so their stores need not probe on load or reconnect | One per domain scope; the device-first scope installs its `DocumentListingAuthority` (the lanes its reconciler lists) and reports each lane's listing outcome | No authority, which leaves every store probing |
| Domain download history | [`getOrCreateDomainDownloadHistory(domainScope)`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts) | One history per domain scope, recorded where document, folder-metadata, rotation-recovery, and first-copy attachment downloads finish | Host tests record through its `recordCompleted` |
| Identity change preparation | [`IdentityChangePreparation`](../../../packages/client-sdk/src/client/identity/index.ts) | [`Blobs`](../../../packages/client-sdk/src/client/blobs/index.ts) prepares a store and returns a commit that only assigns state | No-op preparation in identity/session tests |
| Blob attachment I/O | [`BlobAttachmentService`](../../../packages/client-sdk/src/workflows/blobs/blobAttachmentService.ts) (`runtime.blobAttachments`) | One per documents runtime, built by `createDocumentsWorkflowRuntime` | Constructed over a fake API in tests |
| Remote document operations | [`RemoteDocumentService`](../../../packages/client-sdk/src/workflows/documents/remote/remoteDocumentService.ts) | Built per call from the runtime snapshot the caller reads: Container Contents' link, purge, and metadata sync, and the document store's sync, create, and rotation recovery (one per page), which pair that snapshot's API client and executor with the key their pass read | Constructed over a fake API in tests, through `createRemoteDocumentServiceFixture` |
| Remote container mutations | [`ContainerMutationService`](../../../packages/client-sdk/src/workflows/containers/containerMutationService.ts) | One per runtime snapshot, built where a mutation reads it: Container Contents' writer context and the organizations grant revocation | Constructed over a fake API in tests, through `createContainerMutationServiceFixture` |
| Principal policy recovery and warming | [`PrincipalPolicyService`](../../../packages/client-sdk/src/workflows/principals/principalPolicyService.ts) (`runtime.principalPolicies`) | One per runtime snapshot, built by `workflowInput()` with the lease that snapshot binds, or by the standalone runtime constructors from the host's lease; derived views share it | Constructed over runtime-shaped fixtures in tests, through `withPrincipalPolicies` |
| Keying checkpoint storage | [`KeyingCheckpointRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/keyingCheckpoints/keyingCheckpointRepository.ts) | Built from the caller's executor at each call | None |
| Principal history storage | [`PrincipalHistoryRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/principalHistory/principalHistoryRepository.ts) | Built from the caller's executor at each call | None |
| Document move intents | [`DocumentMoveIntentRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/container-contents/documentMoveIntentPersistence.ts) | Built from the caller's executor (the relink transaction's inside its commit) at each call | None |
| Organization data usage | [`OrganizationDataUsageRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/organizations/organizationDataUsageRepository.ts) | Built from the caller's executor at each call | None |
| Container sync watermarks | [`ContainerSyncWatermarkRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/container-contents/containerSyncWatermarkPersistence.ts) | Built from the caller's executor (the locked one inside a mutation) at each call | None |
| Organization provisioning attempts | [`OrganizationProvisioningAttemptRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/organizations/organizationProvisioningAttemptRepository.ts) | Built from the caller's executor at each call | None |
| Container document tombstone holds | [`ContainerDocumentTombstoneHoldRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/documents/containerDocumentTombstoneHoldRepository.ts) | Built from the caller's executor at each call | None |
| Reads a listing owes documents | [`DocumentListingRevalidationRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/documents/documentListingRevalidationRepository.ts) | Built from the caller's executor (the locked one inside a listing's apply) at each call | None |
| Document discovery evidence | [`DocumentDiscoveryEvidenceRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/documents/documentDiscoveryEvidencePersistence.ts) | One per discovery pass, built by [`discoverContainerDocumentLanesForRuntime`](../../../packages/client-sdk/src/client/containerContents/documentDiscovery.ts) | None |
| Principal mutation journal | [`PrincipalMutationJournalRepository(execSql)`](../../../packages/client-sdk/src/data/persistence/principalMutationJournalRepository.ts) | Built from the caller's executor at each call | None |
| Principal policy bundle storage | [`PrincipalPolicyBundleRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/principalPolicy/principalPolicyBundleRepository.ts) | Built from the caller's executor at each call | None |
| Principal policy bundles read by verification | [`OpenPrincipalPolicyBundleReader`](../../../packages/client-sdk/src/data/keyingProjectionVerification/types.ts) ([`openPrincipalPolicyBundleReader`](../../../packages/client-sdk/src/data/persistence/principalPolicy/principalPolicyBundleRepository.ts)), the host for Keying Verification's bundle reads | `openPrincipalPolicyBundleReader`, which builds `PrincipalPolicyBundleRepository` on the executor each read uses; every verifier caller passes it | None |
| Trusted identity pin storage | [`TrustedUserIdentityPinRepository(execSql)`](../../../packages/client-sdk/src/data/persistence/identity/trustedUserIdentityPinRepository.ts) | Built from the caller's executor at each call | None |
| Document container projection | [`DocumentContainerProjectionRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/container-contents/documentContainerProjectionPersistence.ts) | Built from the caller's executor (the transaction or locked handle inside a commit) at each call | None |
| Organization read models | [`OrganizationReadModelRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/organizations/organizationReadModelRepository.ts) | Built from the caller's executor at each call | None |
| Document records | [`DocumentRecordRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/documents/records/documentRecordRepository.ts) | Built from the caller's executor (the locked handle inside a mutation) at each call | None |
| Organization sync pauses | [`OrganizationSyncPauseRepository(execSql)`](../../../packages/client-sdk/src/data/sync/organizationSyncPauses.ts) and [`getOrCreateOrganizationSyncPauses(domainScope)`](../../../packages/client-sdk/src/data/sync/organizationSyncPauses.ts) | Repository built per call; one pause cache per domain scope | None |
| Document lane revalidations | [`DocumentLaneRevalidationRepository(execSql, now)`](../../../packages/client-sdk/src/data/persistence/container-contents/documentLaneRevalidationRepository.ts) | Built from the caller's executor at each call | None |
| Recorded attachment slots | [`RecordedAttachmentSlotRepository(execSql)`](../../../packages/client-sdk/src/data/persistence/documents/records/recordedAttachmentSlotRepository.ts) | Built from the caller's executor at each call | None |
| Container tree catch-up | [`getOrCreateTreeCatchUp(domainScope)`](../../../packages/client-sdk/src/stores/container-contents/hydration/treeCatchUp.ts) | One catch-up state per domain scope | None |
| Create-intent hold listings | [`getOrCreateCreateIntentHoldListings(domainScope)`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentHoldListings.ts) | One hold-listing tracker per domain scope, reset when the container contents store resets | None |

## Where code goes

[`data/`](../../../packages/client-sdk/src/data/),
[`workflows/`](../../../packages/client-sdk/src/workflows/), and
[`client/`](../../../packages/client-sdk/src/client/) hold folders (not loose
modules) mapped to [subsystems](../../subsystems.md) in
[`scripts/architecture/subsystems.ts`](../../../scripts/architecture/subsystems.ts)
or one shared role. In [`data/`](../../../packages/client-sdk/src/data/), the root
holds only its [`README`](../../../packages/client-sdk/src/data/README.md)
(`bun run lint:files` rejects any other file there):

- Domain folders ([`blobs/`](../../../packages/client-sdk/src/data/blobs/),
  [`containers/`](../../../packages/client-sdk/src/data/containers/),
  [`documents/`](../../../packages/client-sdk/src/data/documents/),
  [`principals/`](../../../packages/client-sdk/src/data/principals/),
  [`principalContracts/`](../../../packages/client-sdk/src/data/principalContracts/),
  [`sync/`](../../../packages/client-sdk/src/data/sync/),
  [`trustedUserIdentity/`](../../../packages/client-sdk/src/data/trustedUserIdentity/))
  hold contracts and helpers; [`keyingProjectionVerification/`](../../../packages/client-sdk/src/data/keyingProjectionVerification/)
  is entered via [`index.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/index.ts),
  and [`keying/`](../../../packages/client-sdk/src/data/keying/) holds shared
  [keying primitives](../../keying-design.md).
- [`shared/`](../../../packages/client-sdk/src/data/shared/) holds cross-layer
  helpers (`DomainScope`, `SecurityIncidentReporter`, `errorMessage`, record
  readers, User Timing marks); single-subsystem helpers stay in their folder.
- [`blobs/`](../../../packages/client-sdk/src/data/blobs/),
  [`persistence/`](../../../packages/client-sdk/src/data/persistence/),
  [`sqlite/`](../../../packages/client-sdk/src/data/sqlite/), and
  [`sync/`](../../../packages/client-sdk/src/data/sync/) are internal to stores,
  reached through workflow facades like
  [`workflows/blobs`](../../../packages/client-sdk/src/workflows/blobs/) or
  [`workflows/sync/coordination.ts`](../../../packages/client-sdk/src/workflows/sync/coordination.ts).

In [`workflows/`](../../../packages/client-sdk/src/workflows/), the root holds only
its [`README`](../../../packages/client-sdk/src/workflows/README.md); each folder
is a workflow facade except [`shared/`](../../../packages/client-sdk/src/workflows/shared/)
(runtime input contracts). In [`client/`](../../../packages/client-sdk/src/client/),
the root holds only [`index.ts`](../../../packages/client-sdk/src/client/index.ts):

- Each `tearleads.*` facade with its own subsystem has a folder whose `index.ts`
  is the facade: [`blobs/`](../../../packages/client-sdk/src/client/blobs/),
  [`containerContents/`](../../../packages/client-sdk/src/client/containerContents/),
  [`deviceFirst/`](../../../packages/client-sdk/src/client/deviceFirst/),
  [`documents/`](../../../packages/client-sdk/src/client/documents/),
  [`identity/`](../../../packages/client-sdk/src/client/identity/),
  [`organizations/`](../../../packages/client-sdk/src/client/organizations/),
  [`root/`](../../../packages/client-sdk/src/client/root/),
  [`securityIncidents/`](../../../packages/client-sdk/src/client/securityIncidents/),
  [`session/`](../../../packages/client-sdk/src/client/session/), and
  [`twoFactor/`](../../../packages/client-sdk/src/client/twoFactor/). Helpers that
  only one facade uses sit beside it.
- [`runtime/`](../../../packages/client-sdk/src/client/runtime/) holds live client
  state (`Database`, `Events`, `Network`, `ApiVersion`, `SyncBillingGate`) and
  the workflow runtime with the adapters the composition root builds for it,
  such as principal history custody and principal mutation dispatch.
- [`host/`](../../../packages/client-sdk/src/client/host/) holds contracts the
  embedding app implements, such as `Logger` and `FileSaver`, when no single
  facade owns them. Its
  [`README`](../../../packages/client-sdk/src/client/host/README.md) lists them.
- [`billing/`](../../../packages/client-sdk/src/client/billing/) and
  [`localKeyring/`](../../../packages/client-sdk/src/client/localKeyring/) hold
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
directory check serves pinned [heads](../../glossary/sync.md#head), so the readers
earn their ports.

Do not wrap single-implementation code in an interface. Principal-policy
persistence spans about thirteen modules with one SQLite implementation, and
tests already run against in-memory SQLite; a store port there would add
indirection without a second adapter. The verifier's bundle reader below is a
host interface for dependency direction, not a store port, and it covers only
the three reads verification makes.

Do not replace a fake that exercises trust-boundary code. Tests that serve
[policy pages](../../principals/principal-history-transport.md) from a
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
needs a decision only an upper one can make. Recovery records acknowledged
principal currents, but only the organization workflows that authored a
mutation can check its receipt, so they pass those checks in as
[`PrincipalAcknowledgementChecks`](../../../packages/client-sdk/src/workflows/principals/acknowledgements/principalAcknowledgementChecks.ts)
rather than recovery importing them.

Keying Verification reads cached principal policy bundles but sits below
Principal Policy, so its callers pass
[`openPrincipalPolicyBundleReader`](../../../packages/client-sdk/src/data/persistence/principalPolicy/principalPolicyBundleRepository.ts)
in. Verification opens the
[`PrincipalPolicyBundleReader`](../../../packages/client-sdk/src/data/keyingProjectionVerification/types.ts)
on the executor each read runs on, a locked transaction handle included, so
every read keeps that executor's snapshot.

State that a lower layer also writes lives in a neutral lower module, reached by
upper layers through a [`workflows/`](../../../packages/client-sdk/src/workflows/)
facade. The originated-documents registry lives in
[`data/sync/`](../../../packages/client-sdk/src/data/sync/) for this reason.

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

- Key per-database state by `resolveCanonicalExecSql(execSql)`, so a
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
becomes one service class. The tiers run facade
([`client/<name>`](../../../packages/client-sdk/src/client/)) → service
([`workflows/<name>`](../../../packages/client-sdk/src/workflows/)) → repository
([`data/persistence/<name>`](../../../packages/client-sdk/src/data/persistence/))
→ `Database` ([`data/sqlite`](../../../packages/client-sdk/src/data/sqlite/)).
[`BlobAttachmentService`](../../../packages/client-sdk/src/workflows/blobs/blobAttachmentService.ts)
is the first.

![A facade calls one service class, which calls repositories over the SQLite database. The composition root, a scoped singleton, or a test builds the service.](../../diagrams/client-sdk-service-tiers.svg)

- **Lifetime.** Construct the service where its collaborators are fixed: in the
  composition root, in a runtime factory, or through a
  `getOrCreate<Name>Service(domainScope)` scoped singleton. The service lives
  as long as the snapshot its collaborators come from. `DomainScope` changes
  with the storage database or signing identity. A documents runtime can
  change its executor under one scope, so
  [`createDocumentsWorkflowRuntime`](../../../packages/client-sdk/src/workflows/documents/runtime.ts)
  builds a `BlobAttachmentService` for each runtime it makes.
- **Constructor and methods.** The constructor takes what is constant for that
  lifetime: the API client or its slices, the executor, key material, the blob
  store, the `SecurityIncidentReporter`, loggers, and the clock. Methods take
  what varies per call: ids, an `AbortSignal`, expected heads, online state,
  and the projection key resolver and currency checks a caller snapshots per
  operation.
- **Snapshot semantics.** A call reads its collaborators once, when it starts,
  as the bag it replaced did; a value read once at call start must not become
  a live read. A caller that captured an executor for a sync generation reads
  the service from the same runtime in the same synchronous step, so a stale
  generation never runs with a newer executor.
- **Splitting a large service.** The class is the subsystem's only public
  entry. Feature modules behind it export functions that take the service's
  collaborators type and a per-call request. Declare that type beside the
  subsystem's contracts, as
  [`collaborators.ts`](../../../packages/client-sdk/src/data/blobs/attachments/collaborators.ts)
  does, not on the class, so the modules never import the class back.
- **Repositories.** A repository is a class binding an executor, and a clock
  when its writes stamp time, not an interface.
  [`KeyingCheckpointRepository`](../../../packages/client-sdk/src/data/persistence/keyingCheckpoints/keyingCheckpointRepository.ts)
  is the first: each method ensures its tables and keeps the transaction shape
  of the function it replaced (deferred, immediate, or guarded), its methods
  keep those functions' names, and its transaction bodies stay
  `*InTransaction(tx, …)` steps that take the locked handle per call, so a
  caller already inside a transaction composes them instead. Callers build a
  repository from the executor they hold, at the point they read it. Keep
  `resolveCanonicalExecSql` keying for any state. A subsystem that owns no
  tables, like Client Blob Storage, has no repository.
- **What stays a function.** Pure functions stay functions: verifiers,
  canonical encoders, hash derivations, and normalizers. So do verification
  entry points that another caller reaches with its own keys, such as the
  link-set rewrap's attachment checks. Convert only code that threads
  collaborators.
- **Tests.** Tests construct the real service over fakes; there is no
  interface over the one implementation.
  [`createBlobAttachmentServiceFixture`](../../../packages/client-sdk/test/helpers/workflows/blobAttachmentServiceFixture.ts)
  accepts a fake API with only the calls a test path makes.
- **Public API.** Replace the bag-taking exports with the class and delete
  them in the same pull request, migrating every caller, rather than keeping
  delegating wrappers. List each removed or renamed export in the pull request.

## Subsystem surfaces

Each subsystem in
[`scripts/architecture/clientSdkSubsystems.ts`](../../../scripts/architecture/clientSdkSubsystems.ts)
declares a `surface`, listed in
[`clientSdkSurfaces.ts`](../../../scripts/architecture/clientSdkSurfaces.ts): the
files other subsystems may import. It holds the subsystem's facade indexes, the
contract modules it means to share, such as types, errors, document kinds, and
its main persistence module, and the capabilities other subsystems build on,
such as keying [checkpoint](../../glossary/sync.md#checkpoint) persistence or
[admin-signer verification](../../security-guarantees/properties.md#admin-signer-authorization).
SQLite Runtime and SDK Shared Utilities declare none, so any of their files may
be imported.

`bun run lint:architecture` fails when an import enters another subsystem
outside its surface, type-only imports included. Tolerated deep imports are
listed by target file in [`scripts/architecture/subsystemSurfaceBaseline.json`](../../../scripts/architecture/subsystemSurfaceBaseline.json).
The check also fails on an entry whose import is gone, so the list only
shrinks.

- When you change code that imports through the baseline, import from the
  surface instead, or export the symbol from a facade, and delete the entry.
- Add a module to a surface only when it is a deliberate contract. Never add a
  baseline entry to land new code.
- When you move a file the baseline names, rename its entries.

### Table ownership

Each SQLite table belongs to one subsystem, listed by its `sqliteTable` export
name in the subsystem's `tables` ([`scripts/architecture/clientSdkTables.ts`](../../../scripts/architecture/clientSdkTables.ts)).
Only the owner writes a table. Others read only the tables the owner lists in
`readableTables`, the way a surface exposes files; Document Store, for example,
exposes the document tables Container Contents' read model joins on. Anything
else goes through the owner's surface.

`bun run lint:architecture` type-checks each package that declares tables and
resolves every reference with the compiler's own symbols, so imports, re-exports
(cycles included), aliases, scopes, destructuring, `import()`, and object
properties resolve as they do at runtime. A re-export is not itself a use: each
table is checked where it is read or written. A file reaches a table by:

- naming it, directly or through any of those;
- reading it off a schema module namespace, a schema object such as
  `clientSQLiteSchema`, or Drizzle's `db.query`, including an alias or a
  destructured key of `db.query`;
- naming it in raw SQL in a string or template.

`db.query` serves each table under its export name, as a schema module
namespace keys it, and under every key of an exported schema object or of
whatever reaches `drizzle`'s `schema` option. A key two schemas share reads
every table either serves under it.

A column reference, destructured columns, `.from(...)`, a join, `typeof`,
`db.query`, and SQL `FROM`/`JOIN` read a table; `insert`, `update`, `delete`,
and SQL `INSERT`, `UPDATE`, and `DELETE` write it. Any other use, such as
passing the table to a helper or listing it for a loop, counts as a write, so an
indirect write cannot pass as a read. A schema value used where its tables
cannot be told apart, such as `Object.values(clientSQLiteSchema)`, a spread, or
a computed index or destructuring key, counts as writing every table it holds;
`db.query` passed along that way counts as reading every table it serves, or
every table when its type is `any` or `unknown`. Schema modules are exempt, and
so is the schema SQLite Runtime passes to `drizzle`, whose `db.query` reads are
checked where they happen. Raw SQL in the
[local schema step registry](../../../packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts)
names no table use: a step is written against a table's shape before it, not
the current definition, and may backfill any table. Its Drizzle references are
still checked. The surface check sees none of this: schema imports
land in SQLite Runtime, which declares no surface, and raw SQL imports nothing.
Tolerated uses are listed by table in
[`scripts/architecture/subsystemTableBaseline.json`](../../../scripts/architecture/subsystemTableBaseline.json),
which only shrinks like the surface baseline.

## Subsystem layers

[`scripts/architecture/clientSdkLayers.ts`](../../../scripts/architecture/clientSdkLayers.ts)
puts every client SDK subsystem in one subsystem layer, lowest first: shared
utilities, SQLite, sync coordination, and security incidents; the trust kernel;
projection contracts and container, blob, and document data; organization,
registration, and sync; then the facades and the composition root. A subsystem
layer is a rank among subsystems, not the `data → workflows → stores → sync →
client` tier the [vocabulary](../architecture-vocabulary.md) calls a layer.
Within a subsystem layer, subsystems are ordered lowest first too.

A production file imports at runtime only from subsystems ranked below its
own, so the subsystem graph has no cycle. Type-only imports (`import type`,
all-`type` named imports, `export type … from`, and `import("…")` types) are
exempt; value, side-effect, and dynamic imports and `export … from` count.
`bun run lint:architecture` fails on any other import into a subsystem in the
same or a higher position. The back-edge baseline,
[`scripts/architecture/subsystemLayerBaseline.json`](../../../scripts/architecture/subsystemLayerBaseline.json),
is empty, and the check fails on an entry whose import is gone.

- When new code needs a higher subsystem, move the shared contract down to a
  lower subsystem or pass a host interface. Never weaken a check.
- Never add a baseline entry to land new code, and never reorder the subsystem
  layers to make an import pass.

## Test tiers

A test loads only its own tier and the tiers below it, so a change in a higher
tier never reruns it. Shared test helpers live under
[`packages/client-sdk/test/helpers/`](../../../packages/client-sdk/test/helpers/)
in a folder named for the highest tier they load at run time: `data/`,
`workflows/`, `stores/`, or `client/`. The helpers root holds no files
(`.ls-lint.yml`).

Four rules in
[`dependencyCruiserClientSdkRules.ts`](../../../scripts/architecture/dependencyCruiserClientSdkRules.ts)
enforce this for the two lowest tiers, with type-only imports allowed:

- everything under `src/data/`, tests and test support included, and every
  helper in `test/helpers/data/` load only `src/data/` and
  `test/helpers/data/`;
- everything under `src/workflows/` and every helper in
  `test/helpers/workflows/` load only those and the data tier.

A helper that needs a higher tier moves to that tier's folder; a test that
needs a workflow belongs beside that workflow. Tests that still break a rule
are listed by rule in
[`scripts/architecture/clientSdkTestTierBaseline.json`](../../../scripts/architecture/clientSdkTestTierBaseline.json).
`bun run lint:architecture` also fails on an entry that no longer breaks its
rule or no longer exists, so the list only shrinks. Never add an entry to land
new code; when you move a file the baseline names, rename or delete its entry.

## Enforcing a boundary

Client SDK dependency rules live in
[`scripts/architecture/dependencyCruiserClientSdkRules.ts`](../../../scripts/architecture/dependencyCruiserClientSdkRules.ts).
An extracted component gets:

- a declared entry: other code imports the component's `index.ts`, not its
  internals. A whole subsystem gets this from its surface; a component inside
  one, such as
  [`sync/reconciliation`](../../../packages/client-sdk/src/sync/reconciliation/),
  gets its own rule. When the entry is a public workflow facade, list the
  modules the rest of the SDK may import in the surface instead, as
  [`workflows/principals`](../../../packages/client-sdk/src/workflows/principals/)
  does, rather than adding internal exports to the facade;
- no runtime imports of upper layers, with type-only imports allowed through
  `dependencyTypesNot: ["type-only"]`;
- its place in the tier order data → workflows → stores → sync → client.

Probe each new rule with a temporary violating import before relying on it.

## Making the change

- Ship one seam per pull request. Name the port in one change, move state into
  a singleton in another, and compose them in a third.
- Let the compiler drive renames, then rebuild the SDK
  (`bun run --filter='@tearleads/client-sdk' build`) and typecheck each
  dependent package directly with
  `bunx tsc -p packages/<name>/tsconfig.json --noEmit`. An incremental
  `tsc --build` can report success while a dependent still uses the old shape.
- A renamed option on an exported function is a public API change even when no
  export name changes. Call it out in the pull request.
- [Formal abstraction maps](../../../formal/README.md#abstraction-maps) under
  [`formal/`](../../../formal/) name production seams, and
  `bun run lint:formal-maps` fails when a named function disappears. Update the
  map in the same change.
- Moving files means searching scripts, docs, and [`formal/`](../../../formal/)
  for every old path, tests included. Protocol projection scripts such as
  [`scripts/protocol/checkRestartProbeProjection.ts`](../../../scripts/protocol/checkRestartProbeProjection.ts)
  run scenario tests by path.
- When a refactor changes behavior, even only the keying, add a test that fails
  under the old behavior and confirm it fails before relying on it.

## Tests behind ports

- Fakes implement the port, so a test needs no HTTP server unless it tests the
  trust boundary itself.
- A shared test helper may accept plain fake functions and adapt them to ports
  itself, as `cacheReferencedPolicies` does with `getCurrentPrincipalPolicy`
  and `getUserIdentity`. Tests that go through it do not change when a port
  does.
- Expensive signed fixtures are built once per test process and copied per
  caller with `structuredClone`. The copy drops symbol-keyed brands such as the
  [trusted-identity](./trusted-user-identity.md) brand, so rebuild those from
  the copied data.
