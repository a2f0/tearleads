# Epoch 4 optimization decisions

Active decision log for Performance Epoch 4 (closing cold-hydration efficiency
issues `#3497`, `#3498`, `#3499`, `#3500` alongside full combined database and
protocol audit proposals).

Baseline snapshot: [`000-baseline`](../results/epoch-4/snapshots/000-baseline.json)
at `e32782213` (`54`-folder cold pull at `300 ms` RTT: `179` requests, `57`
serial, `24,203.5 ms`, `2.45 MB` HTTP response, `3,940.5` PG statements,
`31.21 MB` PG bytes returned, `8,163` local SQLite statements).

## Architectural decisions for `#3497`–`#3500`

### `E4-P1` — Separate counted listing debts from uncounted realtime hints (`planned`)

- **Context**: Cross-epoch comparison (`Epoch 3 004-final -> Epoch 4 000-baseline`)
  caught `+148` HTTP requests in `perf:scenarios` and `+3` requests (`+530 KB`
  PG bytes) in `rotations` `fresh-reader-hydration` introduced by `#3502`
  (4-way concurrent folder metadata sync).
- **Root causes**:
  1. `oweContainerMetadataRead` bumped `metadataSyncSeq` on counted listing
     observations (`advertisedUpdateCount`), and
     `containerMetadataRevalidations` regenerated `revision` even when
     `advertisedUpdateCount` did not advance, causing all 4 in-flight folders
     to re-sync after their first pull already satisfied `advertisedUpdateCount`.
  2. `verifiedDestination.ts` omitted `policyOperation` on its warmer.
  3. Cold `openTree()` started background crawl `#1` while immediately marking
     `snapshot.ready = true`, so `store.refresh()` queued crawl `#2`.
- **Decision**:
  - Bump `metadataSyncSeq` only for uncounted hint observations; compare
    counted debts strictly via `settledFrontierCount < advertisedUpdateCount`,
    re-reading current debt after each pull (`formal/document-sync/MetadataListingConvergence.tla`).
  - Preserve existing `revision` in `containerMetadataRevalidations` when
    `advertisedUpdateCount` does not increase.
  - Coalesce explicit non-`forceFresh` `store.refresh()` onto an already
    in-flight full crawl started at the same watermark state.
  - Thread `policyOperation` into `verifiedDestination` warmers.

### `E4-P2` — Batch writer projections & metadata (`#3498`, `#3499` — `planned`)

- **Context**: Cold 54-folder pull issued `54`
  `GET /containers/:id/writer-projection` + `54`
  `GET /documents/:id/writer-projection` requests (`108` requests), reading and
  verifying each folder's lineage, KEKs, and org `policyEvidence` twice, while
  the 48-entry `x-known-manifests` header overflowed past 48 folders.
- **Decision**:
  - Replace singular container and document writer-projection `GET` routes and
    the `x-known-manifests` header with `POST /containers/writer-projections/query`
    (`1..32` `containerIds`, optional `includeMetadataDocument: boolean`, body
    `knownCitations` up to `512` manifest hashes) and
    `POST /documents/writer-projections/query` (`1..32` `documentIds`, body
    `knownCitations`), backed by microtask coalescers on `ApiClient`.
  - When `includeMetadataDocument: true`, the server resolves each folder's
    metadata document id strictly from the verified head
    `ContainerAccessManifest.state.metadataDocumentId` (never from untrusted
    listing rows), verifies `linkedContainerIds === [containerId]`, records
    `document_manifest_observations`, and returns compact metadata document
    fields referencing the shared batch `bundles`, `kekLevels`,
    `authorizingContainerPaths`, and `policyEvidenceByOrganization`.
  - Cache verified metadata projections in the client SDK by
    `(containerId, metadataDocumentId)` for immediate consumption by metadata
    sync without a second projection request.

### `E4-P3` — Greenfield batched read-only document pull (`#3498` — `planned`)

- **Context**: Even with batched writer projections, `54` folders + `3` org/contact
  documents still required `57` individual `POST /documents/:id/sync` read-only
  calls (`~24` PG statements each).
- **Decision**:
  - Add `POST /documents/pulls/query` (`1..32` read-only pull items) for pure
    pulls (`outgoingUpdates === []`, `containerRekeys === []`), keeping
    `POST /documents/:id/sync` for mutations, rekeys, and paged baseline tails.
  - Preserve every security and concurrency invariant: pre-lock auth via one
    shared `ContainerWriterProjectionContext` (including signed `purgeProof` on
    purged documents), canonical-order single-statement `FOR SHARE` head lock,
    post-lock closure re-check, per-org active-billing check, batched update /
    rekey / snapshot reads, and one post-tx `readCommitCheckpoint`.

### `E4-P4` — Pipeline crawl metadata & leaf watermarks (`#3497` — `planned`)

- **Context**: `hydrateRemoteContainers` called `scheduleSync()` only once at
  the end of the entire BFS crawl, keeping metadata lanes idle for `11.6 s`
  during listing, and crawled an extra trailing round of empty leaf
  `parent-lanes/query` requests.
- **Decision**:
  - Invoke `onBatchApplied` (`scheduleSync()`) after each applied crawl batch.
  - Split `containerStructuralStateFingerprint` (structural `container` fields
    only, used by `matchesListedState` in `applyRemoteContainerPage`) from
    `containerFullStateFingerprint` (`[container, record]`, kept for tombstone
    application) so mid-crawl metadata decryption updating `record.name` never
    triggers false listing retries.
  - Parallelize `Admins` and `Members` group policy reads after organization
    directory recovery (`3 -> 2` serial policy RTTs).
  - Add `hasChildContainers: boolean` (`EXISTS` against
    `containers_parent_discovery_idx`) to `ContainerSummary` and seed empty
    leaf child-lane watermarks from the batch `REPEATABLE READ` snapshot
    watermark so leaf folders do not issue empty child-lane queries.

### `E4-D1` — Cut PostgreSQL over-fetching on sync reads (`#3500` — `planned`)

- **Context**: Cold 54-folder pull returned `31.21 MB` from PostgreSQL to send
  `2.45 MB` over HTTP (`12.7x` amplification); settled reload returned `574 KB`
  for `24 KB` HTTP; conditional `unchanged` policy reads returned `45.3 KB` for
  `<300 B` HTTP.
- **Decisions**:
  1. **Authorization-only policy verification (`D1`)**: Add
     `verifyCurrentPrincipalPolicyAuthorization` omitting `artifactRead` so
     `loadPrincipalPoliciesForReferences`, conditional `unchanged` policy reads,
     and external `Admins` authority checks stop running the 31-column 4-way
     `UNION ALL` over `principal_state_payloads.ciphertext` and `2.35 KB`
     ML-KEM-1024 `principal_member_envelopes`. Reuse already-verified group
     selections in `loadProjectionPolicyEvidence`, and pass the already-verified
     policy into `buildPrincipalPolicyPageResponse` instead of verifying twice
     on page 1.
  2. **Content-addressed `principal_history_progress` ciphertext elision (`D2`)**:
     Keep the live MVCC `SELECT` on `principal_history_progress` (`1,604` calls
     in sweep) so concurrent deletes or tamper are always caught, but pass the
     bounded process `ByteBudgetCache` SHA-256 digest into SQL (`CASE WHEN`
     `encode(sha256(convert_to(progress, 'UTF8')), 'hex') = $known THEN NULL`
     `ELSE progress END`), saving `~17.7 KB` per hit.
  3. **Narrow `principal_heads` projection (`D3`)**: Add 7-column
     `getCurrentPrincipalHeadsFor` (`~280 B/row` vs. 22-column `~9,850 B/row`
     with ML-DSA-87 signatures and ML-KEM keys) in a single multi-type query.
  4. **Recursive path CTE, bundle tx-cache seeding & read-only sync trim (`D4`)**:
     Replace depth-by-depth `prefetchContainerPathRows` loops with one bounded
     `WITH RECURSIVE` CTE; seed `transactionAccessManifestBundles(tx)` in
     `getContainerPathRowsWithBundles`; skip epoch-1 `access_manifests` +
     `access_events` history fetches when `previousManifestHash === null`; drop
     unused requester `signing_public_key` fetch, post-lock redundant head/org
     re-reads, unpaged `count(*)`, and empty-range queries on read-only
     `POST /documents/:id/sync`; sort small `containerManifestBindingHistory`
     sets in JS (`compareCanonicalStrings`) and compare UUID watermarks natively
     to eliminate generic-plan `Sort` warnings.
  5. **Demand-driven parent prefetch & `CROSS JOIN LATERAL` lane queries (`D5`)**:
     Check parent watermarks before prefetching 8.5 KB manifest bundles in
     `listContainerParentLanes` (saving `~110 KB` on settled reloads), raise
     `listContainerDocumentLanes` access concurrency to batch size, and replace
     `L`-way `Promise.all` discovery loops with single `CROSS JOIN LATERAL`
     queries.
  6. **Index & fresh-insert readback hygiene (`D6`)**: Drop 4 zero-caller
     pre-`discovery_order` `*_updated_idx` PostgreSQL indexes, narrow
     `containers_org_depth_updated_idx` to `(organization_id, depth)` so
     `touchContainers` becomes HOT-eligible, and return in-memory rows after
     fresh inserts instead of re-reading them.

## Additional protocol & client SQLite decisions

### `E4-P5` — Retire extra bootstrap syncs & compact grants (`planned`)

- **Decisions**:
  - Retire obsolete `pullSystemDocument` in `reconciledDocumentContentPull.ts`
    (created before `discoveredDocumentPrimer` existed), eliminating `2` empty
    `POST /documents/:id/sync` calls on every reconnect and redundant bootstrap
    / restart syncs.
  - Seed self-contact `POST /documents` with `initialSync` during system
    bootstrap (`-2` bootstrap requests).
  - Thread `PrincipalPolicyOperation` across `admitCurrentMembers`,
    `preparePrincipalContainerMutations`, `rotationRawHistoryPull`, and
    `createWithMetadataPlan` (`18 -> ~9` exact-head policy re-reads), and
    update `knownCurrentState` after paging in `projectionPolicyHistoryPages`.
  - Replace full payload base64url encoding in `policyEvidence.grant` with a
    43-char HMAC tag reconstructed from verified response fields (`-93 KB` in
    canaries, `-2.4 MB` in scenarios).
  - Include `rootContainerKek` in provisioning responses so first root
    container creation skips `GET /containers/:root/writer-projection` (`-3.9 KB`),
    coalesce concurrent `twoFactor.status()` calls, and remove unread
    `stagedBytes` from `DocumentBaselineStageStatusResponseSchema`.

### `E4-D2` — Client SQLite persistence batching & partial/covering indexes (`planned`)

- **Decisions**:
  - Combine per-folder reads and wrap writes in one `BEGIN IMMEDIATE`
    transaction inside `persistContainerMetadataState`; skip no-op
    `updateExistingRemoteContainerState` writes when structural state is
    unchanged; batch `recordLaneFetches` and `oweContainerMetadataRead`.
  - Preload `access_manifest_checkpoints` per verification pass, use one
    `WITH RECURSIVE` CTE in `citationScope.ts`, and remove 2 duplicate pre-loop
    `selectPublicProjectionPrincipal` reads in `recoverProjectionPolicyHistory`.
  - Add partial/covering SQLite indexes (`containers_metadata_document_idx`,
    `pending_document_discoveries_document_idx`,
    `container_document_tombstone_holds_container_idx`, widened
    `document_projection_container_idx`, and partial unsettled write-queue
    indexes for `PENDING_WRITE_SOURCE_SQL`).

## Declined / refuted candidates

### `E4-X1` — Drop app document projection tables (`declined`)

- **Proposal**: `perf:inventory` flagged `birth_certificate_projection`,
  `credit_card_projection`, `driver_license_projection`, and
  `passport_projection` as unread in SDK-only queries.
- **Why declined**: These tables back active app document-kind client
  projections in `packages/app` (actively extended in `#3504`, commit
  `18af944bf`, for normalized structured document date fields). They are
  product read-models owned by `packages/app`, not dead SDK tables.

### `E4-X2` — Skip live `principal_history_progress` SQL read (`declined`)

- **Proposal**: Cache decrypted `PrincipalHistoryProgress` in memory by
  `organizationId` and skip querying `principal_history_progress` on cache hits.
- **Why declined**: Multiple Workers isolates or admin operations can advance
  or delete `principal_history_progress`, and security negative controls test
  detection of tampered or deleted progress rows. Eliding only the `18 KB`
  `progress` column via SQL SHA-256 comparison (`E4-D1.2`) captures `98%` of the
  byte savings while preserving live MVCC row existence, locator, and tamper
  verification on every transaction.

### `E4-X3` — Trust listed `metadataDocumentId` in batch (`declined`)

- **Proposal**: Have the client pass `(containerId, metadataDocumentId)` from
  the unverified container listing into `POST /documents/writer-projections/query`
  in parallel with `POST /containers/writer-projections/query`.
- **Why declined**: Listing rows are untrusted discovery hints until verified
  against signed manifests. Resolving `metadataDocument` on the server from
  verified `targetManifest.state.metadataDocumentId` inside
  `POST /containers/writer-projections/query` (`includeMetadataDocument: true`)
  achieves one round trip instead of two while never trusting unverified
  listing fields and preserving `document_manifest_observations` bookkeeping.
