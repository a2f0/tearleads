# Epoch 4 optimization decisions

Completed decision log for Performance Epoch 4 (closing cold-hydration
efficiency issues `#3497`, `#3498`, `#3499`, `#3500` alongside full combined
database and protocol audit proposals across `#3507`, `#3515`, `#3518`, `#3519`,
`#3520`, `#3523`, `#3530`, and `#3534`).

- Baseline snapshot: [`000-baseline`](../results/epoch-4/snapshots/000-baseline.json)
  at `e32782213` (`54`-folder cold pull at `300 ms` RTT: `179` requests, `57`
  serial, `24,203.5 ms`, `2.45 MB` HTTP response, `3,940.5` PG statements,
  `31.21 MB` PG bytes returned, `8,163` local SQLite statements).
- Final snapshot: [`005-final`](../results/epoch-4/snapshots/005-final.json) at
  `cc08b6a3d` (`31` cumulative improvements, `0` regressions, `0` tradeoffs;
  `54`-folder cold pull at `300 ms` RTT: `20.5` requests / `-88.5%`, `15`
  serial / `-73.7%`, `7,867 ms` / `-67.5%` / `3.08x` faster, `2.05 MB` HTTP
  response / `-16.3%`, `958.5` PG statements / `-75.7%`, `7.27 MB` PG bytes /
  `-76.7%`, `6,671` local SQLite statements / `-18.3%`).

## Architectural decisions for `#3497`–`#3500`

### `E4-P1` — Separate counted listing debts from uncounted hints (`shipped`)

- **Context**: Cross-epoch comparison (`004-final -> 000-baseline`) caught
  `+148` HTTP requests in `perf:scenarios` and `+3` requests (`+530 KB` PG
  bytes) in `rotations` `fresh-reader-hydration` introduced by `#3502` (4-way
  concurrent folder metadata sync).
- **Root causes**:
  1. `oweContainerMetadataRead` bumped `metadataSyncSignalSeqById` on counted
     listing observations (`advertisedUpdateCount`), while
     `syncSingleContainerMetadata` only read `owedRead` before its pull, so
     all 4 in-flight folders re-synced a second time after their first pull
     already satisfied `advertisedUpdateCount`.
  2. `verifiedDestination.ts` omitted `policyOperation` on its warmer.
- **Decision (`#3515`)**:
  - Keep `bumpMetadataSyncSeq` for uncounted hints and startup restores only;
    re-read `owedRead` after `syncContainerMetadataState` saves its cursor,
    settle when `settledFrontierCount >= advertisedUpdateCount`
    (`formal/tla/document-sync/listing/MetadataListingConvergence.tla`), and
    guard signal settlement with `metadataListingDebtSeqById` across async
    SQLite persistence.
  - Thread `policyOperation` into `verifiedDestination` warmers.
  - Declined piggybacking explicit `store.refresh()` onto an already-started
    crawl so causal read-after-write linearizability stays intact.

### `E4-P2` — Batch writer projections & metadata (`#3499` — `shipped`)

- **Context**: Cold 54-folder pull issued `54`
  `GET /containers/:id/writer-projection` + `54`
  `GET /documents/:id/writer-projection` requests (`108` requests), reading and
  verifying each folder's lineage, KEKs, and org `policyEvidence` twice, while
  the 48-entry `x-known-manifests` header overflowed past 48 folders.
- **Decision (`#3520`)**:
  - Add `POST /containers/writer-projections/query` (`1..32` `containerIds`,
    optional `includeMetadataDocument: boolean`, body `knownCitations` up to
    `512` manifest/KEK digests and `64` directory digests) and
    `POST /documents/writer-projections/query` (`1..32` `documentIds`, body
    `knownCitations`), backed by microtask coalescers on `ApiClient` while
    retaining singular `GET` endpoints for zero-body single-item reads.
  - When `includeMetadataDocument: true`, the server resolves each folder's
    metadata document id strictly from the verified head
    `ContainerAccessManifest.state.metadataDocumentId` (never from untrusted
    listing rows), verifies `linkedContainerIds === [containerId]` and matching
    `organizationId`, records `document_manifest_observations`, and returns
    compact metadata document fields referencing shared batch `bundles` and
    `policyEvidenceByOrganization` (loaded once per organization).
  - Prime each metadata document's writer projection on `ApiClient` only after
    `verifyDestinationRole` authenticates `role.metadataDocumentId` for that
    container, reducing 54-folder cold-pull projections from `54 + 54` `GET`s
    to `6` `POST /containers/writer-projections/query` requests (`0` document
    projection `GET`s).

### `E4-P3` — Greenfield batched read-only document pull (`#3498` — `shipped`)

- **Context**: Even with batched writer projections, `54` folders + `3`
  org/contact documents still required `57` individual `POST /documents/:id/sync`
  read-only calls (`~24` PG statements each).
- **Decision (`#3523`)**:
  - Add `POST /documents/pulls/query` (`1..32` unique read-only paginated pull
    items) for pure pulls (`outgoingUpdates === []`, `containerRekeys === []`),
    keeping `POST /documents/:id/sync` for single-item pulls, mutations, rekeys,
    and custom-option calls.
  - Pair `DocumentPullBatchCoalescer` (`holdDocumentPullBatchSlot` zero-timer
    worker-slot accounting + per-item `describeErrorResponse` error parity and
    rolling-deploy fallback) with `METADATA_SYNC_CONCURRENCY = 32` in
    `metadataSyncPool.ts` so `54` folder metadata pulls collapse into `2` batch
    requests (`32 + 20`) plus `2` early root/system pulls.
  - Preserve every security and concurrency invariant inside one side-effect-free
    transaction: pre-lock existence and path auth via one shared
    `ContainerWriterProjectionContext` (unauthorized and missing items fail
    before any lock), canonical-order single-statement `FOR SHARE` head lock,
    batched post-lock closure and KEK target resolution, per-org billing/2FA
    checks, batched content-key bundle / upper-bound / baseline / null-frontier
    candidate / byte-floor / page-row reads, and one post-tx
    `readCommitCheckpoint`.

### `E4-P4` — Pipeline crawl metadata & skip empty leaves (`#3497` — `shipped`)

- **Context**: `hydrateRemoteContainers` called `scheduleSync()` only once at
  the end of the entire BFS crawl, keeping metadata lanes idle for `11.6 s`
  during listing, ran `3` cold principal policy reads serially (`1.0 s`), and
  crawled trailing rounds of empty leaf `parent-lanes/query` requests.
- **Decision (`#3530`)**:
  - Invoke `onBatchApplied` (`scheduleSync()`) after each crawl batch once
    multiple containers or child lanes apply (skipping a 1-item root-only batch
    so root joins Batch 2's batched pull), while deferring
    `recoverStoreStaleRoot` until `remoteHydrationPromise` settles so root
    adoption never bumps `structuralGeneration` mid-crawl or exposes placeholder
    system-container names.
  - Prefetch destination writer projections once across all sibling parent lanes
    in a crawl batch (`prefetchBatchDestinationProjections`) with concurrent
    32-item slices (`6 -> 4` projection queries, `3.0 s -> 1.5 s` wait), and
    share `holdDocumentPullBatchSlot` with `WriterProjectionBatchCoalescer` so
    staggered `sqlite-worker` reads coalesce onto
    `POST /documents/writer-projections/query`.
  - Split `containerStructuralStateFingerprint` (structural `container` and
    access-binding fields only, used by `matchesListedState` in
    `applyRemoteContainerPage`) from `createContainerStateFingerprint`
    (`[container, record]`, kept for tombstone application) so mid-crawl
    metadata decryption updating `name` / `icon` / `metadataUpdates` never
    triggers false listing retries.
  - Pre-start cold `Admins` and `Members` group policy page-1 reads in parallel
    once the verified organization directory confirms their signed `groupHeads`
    (`3 -> 2` serial policy RTTs).
  - Add `hasChildContainers` (`EXISTS` against `containers_parent_discovery_idx`
    joined to `access_manifest_heads` and `access_manifests`) to
    `ContainerSummary` so newly discovered empty leaf folders skip empty
    non-reconnect `parent-lanes/query` round trips while leaving `checked_at`
    unset until an acknowledged reconnect or explicit parent-lane listing runs.
  - Count `inFlightBatchedEntries` in `SlotGatedBatchFlusher` so overlapping
    pipelined metadata pull waves flush immediately without waiting for the
    `10 ms` fallback timer.

### `E4-D1` — Cut PostgreSQL over-fetching on sync reads (`#3500` — `shipped`)

- **Context**: Cold 54-folder pull returned `31.21 MB` from PostgreSQL to send
  `2.45 MB` over HTTP (`12.7x` amplification); settled reload returned `574 KB`
  for `24 KB` HTTP; conditional `unchanged` policy reads returned `45.3 KB` for
  `<300 B` HTTP.
- **Decisions (`#3518`, `#3519`)**:
  1. **Content-addressed policy artifact elision (`E4-D1.1`)**: Keep live MVCC
     payload and member-envelope integrity checks on every verification (`#3500`
     without skipping `verifyPrincipalPolicyCurrent`'s `payloadCiphertextHash` /
     `memberEnvelopesRoot` checks), using a 2 MiB `ByteBudgetCache` plus SQL
     SHA-256 elision for `principal_state_payloads.ciphertext` and a
     length-prefixed netstring SHA-256 digest over ordered
     `principal_member_envelopes`. Reuse already-verified single-version
     selections in `loadProjectionPolicyEvidence` and pass the verified live
     bundle into `buildPrincipalPolicyPage` when `pinned === currentState`.
  2. **Content-addressed `principal_history_progress` elision (`E4-D1.2`)**:
     Keep the live MVCC `SELECT` on `principal_history_progress` while passing
     the 2 MiB `ByteBudgetCache` SHA-256 digest into SQL (`CASE WHEN`
     `encode(sha256(convert_to(progress, 'UTF8')), 'hex') = $known THEN NULL`
     `ELSE progress END`), saving `~17.7 KB` per hit and healing on discard.
  3. **Narrow `principal_heads` projection (`E4-D1.3`)**: Add 6-column
     `getCurrentPrincipalHeadsFor` (`~240 B/row` vs. 22-column `~9,850 B/row`)
     in a single multi-type query, and batch multi-type reads in
     `loadPrincipalPoliciesForReferences`.
  4. **Recursive path CTE, bundle tx-cache & sync trim (`E4-D1.4`)**:
     Replace depth-by-depth `prefetchContainerPathRows` loops with one bounded
     `WITH RECURSIVE` walk (`O(1)` path reads regardless of depth); seed
     `transactionAccessManifestBundles(tx)` in `getContainerPathRowsWithBundles`;
     skip epoch-1 `access_manifests` + `access_events` history fetches when
     `previousManifestHash === null`; use 64-byte `assertSignerFingerprintCurrent`
     on read-only `POST /documents/:id/sync`, include `documents.update_count`
     in `readDocumentUpdateUpperBound`, and skip `document_updates` scans when
     `afterSequence >= upperBoundSequence`; sort `containerManifestBindingHistory`
     in JS (`compareCanonicalStrings`) and compare UUID watermarks natively so
     discovery scans match composite `(discovery_order, uuid)` indexes.
  5. **Demand-driven parent prefetch (`E4-D1.5`)**:
     Remove eager pre-watermark `prefetchContainerAccessPaths` in
     `listContainerParentLanes` (`574 KB -> 340 KB` PG bytes on settled reloads)
     while keeping `CONTAINER_DOCUMENT_LANE_CONCURRENCY = 4` aligned with the
     Cloudflare Workers `POSTGRES_POOL_MAX = 4` connection ceiling.
  6. **Index hygiene (`E4-D1.6`, `shipped`)**: Drop 4 zero-caller
     pre-`discovery_order` `*_updated_idx` PostgreSQL indexes (`190 -> 186`
     indexes) and narrow `containers_org_depth_updated_idx` to
     `containers_org_depth_idx` `(organization_id, depth)` in a dedicated
     `api-shared` migration PR so `touchContainers` becomes HOT-eligible.

## Additional protocol & client SQLite decisions

### `E4-P5` — Retire extra bootstrap syncs & compact grants (`shipped`)

- **Shipped (`#3515`)**:
  - Retired obsolete `pullSystemDocument` in `reconciledDocumentContentPull.ts`
    (created before `discoveredDocumentPrimer` existed), eliminating `2` empty
    `POST /documents/:id/sync` calls on every reconnect and redundant bootstrap
    / restart syncs.
  - Merged multi-row queued updates before `ensureSeededRemoteDocument`
    (`syncDocumentState.ts`) and seeded post-auth self-contact birth fields
    (`contactStoreSelfContact.ts`), while keeping pre-auth `deferRemoteSync`
    self-contact coverage post-create (`E4-X6`) so `u1 + u2` stay merged into
    one `document_updates` row.
  - Reused one verified `CurrentOrganizationAuthority` and `policyOperation`
    across `loadGroup`, `admitCurrentMembers`, and
    `preparePrincipalContainerMutations`, threaded `policyOperation` into
    container-create drains (`createWithMetadataPlan.ts`), and marked read-only
    `rotationRawHistoryPull.ts` warmers `preferLocalCurrent: true`.
  - Pinned `knownCurrentState` after page 1 in `projectionPolicyHistoryPages.ts`
    and coalesced concurrent `twoFactor.status()` calls per session token and
    mutation generation.
- **Shipped (compact `v2` grants, `#3520`)**:
  - Replaced JSON-serialized base64url payloads in `policyEvidence.groups.grant`
    with binary-packed `v2` tokens (`~505 -> ~203` chars, `-60%`, binding
    `userId` into the HMAC input without transmitting it on the wire) so
    `GET /principals/history?grant=...` stays self-contained without OpenAPI
    query breaks.

### `E4-D2` — Client SQLite batching, dead tables & indexes (`shipped`)

- **Decisions (`#3530`)**:
  - Pre-load `listContainerIdsWithPendingUpdates` +
    `listContainerMetadataRevalidations` once per `syncEveryContainerMetadata`
    pass to skip already-synced idle folders without per-folder SQLite reads,
    use PK `findContainerMetadataRevalidation` on post-sync settlement, join
    single-container state reads via `selectContainerWithMetadataRecord`, and
    batch crawl watermark/leaf check upserts via `recordLaneFetches`.
  - Preload `access_manifest_checkpoints` per verification pass and use one
    bounded `WITH RECURSIVE` CTE in `citationScope.ts`.
  - Retire the 4 unexported zero-reader app SQLite `clientProjection` tables
    (`birth_certificate_projection`, `credit_card_projection`,
    `driver_license_projection`, `passport_projection`; editors read Loro,
    Explorer reads `document_projection`, Search reads `document_search_content`),
    and drop pre-existing tables once in local migration step 21 on upgrade boot
    plus `dropRetiredAppClientProjectionTables` on backup restore (later removed
    once `BACKUP_FORMAT_VERSION` bumped to 18 and step 21 runs inside restore's
    `migrateLocalSchema`) so sensitive
    fields do not outlive deleted/purged documents. Note: `recordLaneFetches`
    bounds batches at `<= 16` statements (`< 8 ms` hold); single-run canary
    `maxMutationHoldMs` spikes reflect the cold 106-statement `ensureSchema`
    DDL under JS/WASM GC.
  - Add partial/covering SQLite indexes (`containers_metadata_document_idx`,
    `pending_document_discoveries_document_idx`,
    `container_document_tombstone_holds_container_idx`, widened
    `document_projection_container_updated_idx` (with local migration step 21
    dropping legacy `document_projection_container_idx`), and
    `documents_sync_failure_idx` for `PENDING_WRITE_SOURCE_SQL`).

### `E4-P6` — Ratchet ceilings & wire metrics dashboard (`shipped`)

- **Decisions (`#3534`)**:
  - Tightened request-volume canary ceilings (`OrganizationBootstrap`,
    `GroupMutation`, `FolderMutation`, `PaneRestart`, `PaneReconnect`, and
    `DualPaneProvider.groupsRequestVolume`), API statement-budget ceilings
    (`createAndProjectionStatementBudget` and `accessStatementBudget` across
    PGlite and PostgreSQL), and `docs/sync/request-budgets.md` while preserving
    documented CI startup-race headroom.
  - Added `writerProjectionBatchWire.ts` and `writerProjectionQuery.ts` to
    `openapiInventory.ts` consumer scan roots (`unreadResponseFieldLeads: 5 ->
    3`), kept `packages/metrics` hydration descriptors (`documents === 0`
    filter, `fanout:latencyMs` pairing, `10%` wall-time noise threshold) in
    lockstep with `packages/performance`, and updated `site.ts` to display
    `(latest: Epoch N)` when an epoch has `status === "final"`.

## Declined / refuted candidates

### `E4-X1` — Drop final org selection in policy recovery (`declined`)

- **Proposal**: Remove the final `selectPublicProjectionPrincipal(organization)`
  read at `recoverProjectionPolicyHistory.ts:183-184` because `organization`
  was already selected before recovering referenced groups.
- **Why declined**: Re-selecting `organization` at the end verifies it against
  the same fresh durable pin read as the groups recovered after it (Epoch 3
  Lesson 8).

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

### `E4-X4` — Settle `document_lane_revalidations` from earlier list (`declined`)

- **Proposal**: Let an already in-flight `releaseLanesAlreadyOwed`
  `POST /containers/documents/query` settle `document_lane_revalidations` rows
  written concurrently by the initial `parent-lanes/query` crawl.
- **Why declined**: Violates `SettleOnlyIfUnchanged` (`LaneEvidenceRetained`) in
  `formal/tla/document-sync/DocumentLanePolling.tla`: a document listing whose
  snapshot predates a peer write served in `parent-lanes/query` would clear the
  crawl's durable debt after the parent watermark already passed the row.

### `E4-X5` — Strip commit-receipt hash echoes (`declined`)

- **Proposal**: Omit compact `bundleDigest`, `eventHash`, `manifestHash`,
  `targetHash`, and `manifestHead` fields from mutation responses.
- **Why declined**: Dishonest-API and idempotent-replay acknowledgement
  commitments (`#2266`, `#2485`, `PrincipalRecoveryReuse.tla` `PinCommitted`)
  that prove the server committed the exact signed plan before advancing local
  durable checkpoints.

### `E4-X6` — Materialize deferred tails before `POST /documents` (`declined`)

- **Proposal**: Run `prepareDocumentOutgoingCoverage` before
  `ensureSeededRemoteDocument` so pre-auth `deferRemoteSync` self-contact rows
  ship in `POST /documents` `initialSync`.
- **Why declined**: Pre-auth `ensureSelfContact` writes `{ isSelf: "1" }` with
  `deferRemoteSync: true` before post-auth `{ userId, encapsulationPublicKey }`
  upgrade finishes; shipping `u1` in `POST /documents` splits the self-contact
  into `2` permanent `~10 KB` ML-DSA-87 signed `document_updates` rows (`8 -> 9`
  bootstrap updates and `+10 KB` on every peer or new-device pull).

### `E4-X7` — Strip `stagedBytes` from baseline-stage status (`declined`)

- **Proposal**: Remove `stagedBytes` from
  `DocumentBaselineStageStatusResponseSchema` because the current SDK status
  reader only checks stage state.
- **Why declined**: Audited in Epoch 2 (`manifest.json` `005-final`) as an
  intentional non-hot-path upload observability contract covered by
  `baselineStageHeaderBounds.test.ts`.
