# Keying Design: Transparency Architecture ADR

Part of the [keying design](../keying-design.md).

**Status: accepted (Gate 1–3 implemented; live rollout pending)**
([#3771](https://github.com/a2f0/tearleads/issues/3771),
[#4643](https://github.com/a2f0/tearleads/issues/4643)). Locks Gate 1 of
Security Part C and Phase 0 of the attribution roadmap. Gate 1 core primitives,
Gate 2 server pipeline (Postgres tables, tile/proof/monitor routes, sequencer,
signer, `*/2 * * * *` witnessing cron, `root_identity_pop`, pending-leaf
writers), and Gate 3 Rust client durable pins, `.tbu` merge, fail-closed engine
enforcement, `document_verified_attribution` coordinates, and witnessed
live-API parity are landed; app/SDK/headless-mobile manifest wiring and
staging/production manifest/witness rollout remain pending (see
[storage and scaling](./storage-and-scaling.md#storage-state)).

## Decision

Tearleads adopts **Option A** — an append-only RFC 9162 transparency log with
RFC 6962/9162 binary tree hashing, metadata-blind hash-only C2SP witnesses,
and optional cross-device checkpoint gossip — designed from day one to be
**forward-compatible** with an auditable verifiable map (**Option A+**) and
optional organization-operated semantic witnesses (**Option B**).

- **RFC 6962/9162 binary tree hashing for C2SP witness compatibility:** empty
  trees hash as `SHA-256("")`, leaves as `SHA-256(0x00 || canonicalLeafBytes)`,
  and interior nodes as `SHA-256(0x01 || left || right)`, matching stock C2SP
  `tlog-witness` servers byte-for-byte. Existing `principal_history_index_nodes`
  stays untouched on its canonical-JSON node hash in
  [`frame.rs`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs).
  The symbolic Lean 4 proofs in
  [`Tree.lean`](../../formal/lean/Tearleads/Transparency/Tree.lean) and
  [`Theorems.lean`](../../formal/lean/Tearleads/Transparency/Theorems.lean)
  hold over any collision-free `(empty, leaf, node)` hash triple; Gate 2
  replays all 3,735 Lean vectors in
  [`transparency.json`](../../formal/lean/vectors/transparency.json) over RFC
  6962 binary hashing.
- **Scoped classical Ed25519 exception at the external C2SP witness boundary:**
  E2EE confidentiality, keying, manifest, write-header, and authoritative log
  signatures remain strictly post-quantum FIPS 203/204 (NIST L5;
  [cipher suites](../cipher-suites.md)). Because stock public C2SP
  `tlog-witness` networks verify only Ed25519 `signed-note` log keys and issue
  Ed25519 `cosignature/v1` signatures, Option A records an explicit exception
  for that external bridge only. Clients always require the log's ML-DSA-87
  signature. Option B org witnesses use Tearleads' NIST L5 ML-DSA-87
  cosignature variant; any separate standardized C2SP PQ cosignature type
  (e.g. ML-DSA-44 or future L5) would be added only as an evaluated variant.
- **Rust is the sole client and verification home** (resolving `#3771` Gate 1
  client-engine alignment): leaf framing, checkpoint/cosignature verification,
  and inclusion/consistency checks live in `tearleads-core`; durable
  `logId`-keyed pins live in `tearleads-client`; unified Gate 3 enforcement
  lives in `tearleads-engine`. Gate 2 retired the unused TS v1 shapes
  (`transparencyLeaf.ts` / `transparency.ts`, `identity_state_head`,
  `rootHash`, `signedAt`, `transparency-tree-head-signing`) and replaced them
  with canonical `v1` leaves and `root_identity_pop` in
  [`leaf.rs`](../../packages/core/crates/tearleads-core/src/transparency/leaf.rs)
  and
  [`root_identity_pop.rs`](../../packages/core/crates/tearleads-core/src/transparency/root_identity_pop.rs)
  so incompatible formats never coexist.
- **Zero new Tearleads infrastructure for Option A:** the pending-leaf queue,
  dense log, Merkle tiles, and object-key index live in PlanetScale Postgres;
  ML-DSA-87/C2SP checkpoint signing, `root_identity_pop` verification, RFC 6962
  leaf hashing, and witness cosignature verification run in the existing API
  Cloudflare Worker via `tearleads-wasm`, while canonical `v1` leaf framing,
  post-genesis lineage validation, and height-8 RFC 6962 tile assembly run
  directly in TypeScript (kept in lockstep with `tearleads-core` via pinned
  Rust KAT leaf/root vectors and all 3,735 Lean 4 proof vectors); C2SP
  witnessing runs on an isolated Worker Cron Trigger.
- **Forward-compatible contracts, greenfield cutover:** checkpoints follow C2SP
  `tlog-checkpoint` with schema-less URL origin
  `transparency.tearleads.com/v1/<tier>` and optional `map-root <64-hex>`
  extension line; envelopes and client pins key on `logId` with strict
  scope-to-`logId` binding; leaves carry `(leafKind, objectKey, prevHash)`.
  Cutover runs greenfield with no compatibility shims.

## Guarantees And Non-Overclaiming Boundaries

Per the non-overclaiming constraint carried from `#1555`, `#2186`, and `#3771`,
witness-backed Option A guarantees rely on classical Ed25519 (`cosignature/v1`)
at the external witness boundary (not post-quantum against a live quantum
adversary forging real-time cosignatures; zero harvest-now-decrypt-later
confidentiality risk, and closed for org-scoped leaves by ML-DSA-87 under
Option B):

| Property | Option A status (with active trust manifest) | Notes |
| --- | --- | --- |
| Global split-view detection | **Delayed (2–5 min normal; up to `24h + 5m` skew per client via bounded unwitnessed queue, assuming an honest local clock; classical witness sigs)** | External C2SP witnesses refuse forks for the same `logId` within the quorum fault bound. Because quiet logs re-cosign unchanged `treeSize`, clients persist a bounded ordered queue of unwitnessed `(treeSize, firstSeenAt)` pairs per `logId`, warning past `MAX_WITNESS_LAG` (`15m`) and failing closed past `MAX_CHECKPOINT_AGE` (`24h`), bounding forked suffixes to `24h + MAX_CLOCK_SKEW` (`5m`) assuming a correct local clock. Callers needing zero unwitnessed-suffix risk (e.g. `.tlproof` export) require inclusion directly in `witnessedCheckpoint`. |
| Server database or backup rollback | **Closed for pinned clients; bounded by `24h + 5m` skew on cold start once newer state was witnessed** | Pinned clients reject smaller `treeSize` or conflicting roots immediately. Once witnesses cosign `n + k`, they refuse to re-cosign `n`, so cold clients can be served rolled-back `n` only until its cosignatures expire (`24h + MAX_CLOCK_SKEW`). If a server never submitted any checkpoint past `n` to witnesses, quiet-log re-cosigning keeps `n` fresh for cold clients (withholding newer state); any client seeing state `> n` queues an unwitnessed entry and fails closed after `24h`. |
| Log truncation | **Closed for pinned clients; bounded by `24h + 5m` skew on cold start once newer state was witnessed** | Mandatory RFC 9162 consistency proofs bind newer checkpoints to pinned checkpoints under ML-DSA-87 log signatures and witness cosignatures; cold-start truncation shares the witnessed-expiration boundary above. |
| Authenticated witnessed timestamps | **Closed (classical witness sigs)** | C2SP `cosignature/v1` signs `timestamp` alongside the checkpoint note, bounding inclusion time independently of unsigned server `createdAt`. |
| Auditable monitor trail | **Partial on shared global `logId`; Closed for org-scoped leaves on per-org `logId` shard** | On a shared global `logId`, `/entries` is server-scoped, so completeness over hidden indices relies on honest server scoping or org clients surfacing leaf indices via gossip/export. Moving an org to its own `logId` shard gives complete visibility over `0..treeSize` for org-scoped leaves by reconstructing `logRoot` (for clients holding the shard cutover binding); cross-org user leaves stay on the global identity `logId`. |
| Inline cold-start single-object currentness | **Open (Option B for org-scoped leaves with out-of-band shard binding)** | An inclusion proof proves a state was logged at time `T`, not that no newer state followed it. |
| Colluding revoked admin + compromised server | **Open inline (Option B for org-scoped leaves with out-of-band shard binding)** | Auditable after the fact for org-scoped leaves on a dedicated per-org `logId` shard, or when a victim/gossip peer surfaces the leaf index; not prevented inline ([No Bricked Device](../../formal/tla/container-keying/NoBrickedDevice.md#boundary)). |
| Unanchored first-contact key substitution | **Open** | Requires out-of-band [identity links](../developer/client-sdk/trusted-user-identity.md#identity-links) or anchored vouching. |
| Server availability and withholding | **Open** | Clients fail closed; withholding remains an availability failure ([boundaries](../security-guarantees/boundaries.md#availability-is-out-of-scope)). |

## Canonical Leaf Framing And Logged Scope

Every leaf serializes as canonical JSON framed under domain
`tearleads.keying.transparency-leaf` and hashes into the Merkle tree as
`SHA-256(0x00 || canonicalLeafFrameBytes)`. Every `v1` leaf carries a
canonical `objectKey` and explicit `prevHash` (`string | null`, `null` only on
the first logged leaf for an `objectKey` under the per-kind rule below):

| `leafKind` (`v1`) | Canonical `objectKey` | `prevHash` rule | Additional committed fields (IDs, counters, hashes only) |
| --- | --- | --- | --- |
| `root_identity_pop` | `user:<userId>` | Always `null` (immutable root identity) | `userId`, `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, `identityBundleFingerprint`, `statementHash` |
| `user_device_state_head` | `device-chain:<userId>` | `null` at `deviceStateVersion == 1`; prior `stateHash` otherwise | `userId`, `deviceStateVersion`, `stateHash`, `keyEpoch`, `userEncryptionKeyFingerprint` |
| `principal_policy_head` | `principal:<principalType>:<organizationId>:<principalId>` | `null` at `policyVersion == 1`; prior `stateHash` otherwise | `organizationId`, `principalType`, `principalId`, `policyVersion`, `keyEpoch`, `stateHash`, `keyFingerprint` |
| `access_manifest_head` | `manifest:<objectKind>:<organizationId>:<objectId>` | `null` at `epoch == 1`; prior `manifestHash` otherwise | `objectKind` (`"container" \| "document"`), `objectId`, `organizationId`, `epoch`, `manifestHash` |
| `document_content_key_bundle` | `dek:<organizationId>:<documentId>` | `null` at `contentKeyEpoch == 1`; prior `bundleHash` otherwise | `documentId`, `organizationId`, `contentKeyEpoch`, `bundleHash`, `linkSetManifestHash`, `contentKeyCommitment` |
| `attachment_binding_event` | `attachment-slot:<organizationId>:<documentId>:<slotIdHash>` | `null` on first bind in the slot; prior slot event's `eventHash` on replacement bind, detach, or re-bind | `organizationId`, `documentId`, `slotIdHash` (domain-separated hash of `slotId`), `blobId`, `bindingId`, `previousBindingId` (`string \| null`; explicitly `null` on initial bind, `attachment.detach`, and post-detach re-bind), `eventType` (`"attachment.bind" \| "attachment.detach"`), `eventHash`, `documentManifestHash` |
| `purge_proof` | `manifest:<objectKind>:<organizationId>:<objectId>` *(terminal entry on the object's manifest key)* | Non-null last committed `manifestHash` (`terminalManifestHash`) of the purged container or document | `objectKind` (`"container" \| "document"`), `objectId`, `organizationId`, `eventHash`, `sourceContainerId` (`string \| null`; non-null only on `container.delete`-derived folder metadata document purges) |
| `document_content_head` *(reserved for `#4643` Phase 5)* | `content:<organizationId>:<documentId>` | `null` on first logged head; prior `writeHeaderHash` otherwise | `documentId`, `organizationId`, `sequence`, `writeHeaderHash`, `committedVersionVectorHash` |

Scope notes:

- `principal_policy_head` sets `organizationId` to `principalId` for
  `"organization"` and to the owning org ID (from the signed org directory)
  for `"group"`, so `(leafKind, organizationId)` routing is self-contained.
- `access_manifest_head` covers `"container"` and `"document"` manifests
  (`access_manifests`). Because `BlobAccessManifest` is an unsigned derived
  view with no epoch chain, blob attachment mutations are logged per slot via
  `attachment_binding_event`
  (`attachment-slot:<org>:<doc>:<slotIdHash>`, where `slotIdHash` is hashed
  under `tearleads.keying.transparency-attachment-slot` so raw `slotId` text
  never enters the log): an initial `attachment.bind` sets
  `previousBindingId: null`; a same-slot replacement `attachment.bind` commits
  `previousBindingId` (from `expectedBindingId`) and chains `prevHash` to the
  replaced bind's `eventHash`, atomically superseding it on the slot's lineage
  without a separate `attachment.detach`; `attachment.detach` sets
  `previousBindingId: null` and chains `prevHash` to the detached bind's
  `eventHash` (leaving the slot empty, and a later post-detach re-bind also
  sets `previousBindingId: null` while chaining `prevHash` off that detach's
  `eventHash`). Per
  [content keys](./content-keys.md#rewrap-versus-re-encryption), blob key
  rewraps reuse the existing payload epoch and derive targets deterministically
  from logged manifests and slot bindings, while replacing or re-encrypting
  blob bytes creates a new blob write header and attachment binding event.
- Sharing `manifest:<objectKind>:<organizationId>:<objectId>` between
  `access_manifest_head` and `purge_proof` makes client-signed purges terminal
  on the object's lineage: `container.delete` emits `purge_proof` leaves
  citing its signed `eventHash` for both the deleted container
  (`sourceContainerId: null`) and its paired folder metadata document
  (`sourceContainerId: <containerId>`, whose `objectId` verifiers check against
  the deleted container's terminal manifest `metadataDocumentId`), and
  `document.purge` emits one for the purged document (`sourceContainerId: null`).
  In each case `prevHash == terminalManifestHash` chains to the prior manifest
  leaf, monitors and Option A+/B maps reject any later leaf for that
  `objectKey` (and for a document `purge_proof`, also terminate its
  `dek:<organizationId>:<documentId>`,
  `attachment-slot:<organizationId>:<documentId>:*`, and
  `content:<organizationId>:<documentId>` keys), and one Option A+/B map lookup
  proves live vs. client-signed purged state (server-initiated billing purges
  emit no `purge_proof` leaf; see below).

### Root Identity Proof Of Possession

`users` currently stores raw root public keys without a root self-signature.
Gate 2 adds a root-signed identity proof-of-possession statement
(`root_identity_pop`, consistent with the root-signed genesis
`UserDeviceState`), served by `GET /auth/user-identity/:userId` and logged on
registration so root-identity leaves prove key possession rather than logging
unauthenticated raw keys.

### Sharding, Privacy, And Post-Purge Retention

- **Feed access and privacy vs. completeness:**
  - **Public / hash-only surface:** on the shared global `logId`, checkpoints
    and opaque 32-byte Merkle tiles (`tlog-tiles`) expose zero tenant IDs,
    object IDs, or leaf preimages; 256-bit high-entropy commitment hashes in
    every leaf prevent brute-forcing opaque leaf hashes.
  - **Per-org shard metadata tradeoff:** an optional per-org shard uses an
    opaque random ID (`transparency.tearleads.com/v1/<tier>/shards/<id>`)
    distributed inside the org's signed policy cutover (or out-of-band org
    onboarding) rather than globally in unrelated clients. Public C2SP
    witnessing still exposes shard existence and `treeSize` to those
    witnesses; Option B private org witnesses avoid even that exposure.
  - **Authorized scoped entries feed:** `GET /transparency/logs/:logId/entries`
    is never public across tenants. Callers receive leaf preimages only for
    orgs and users they may read; other positions stay opaque 32-byte hashes.
    On a shared global `logId`, passive monitor completeness relies on honest
    server scoping (or client gossip/export surfacing missing indices);
    dedicated per-org shards provide complete visibility over `0..treeSize`
    for org-scoped leaves once a client holds the cutover binding.
- **Authoritative scope-to-`logId` binding & non-circular shard cutover:**
  clients map `(leafKind, organizationId)` to one authoritative `logId`:
  - Initially, `transparency.tearleads.com/v1/<tier>` is the sole
    authoritative `logId` for all leaves.
  - **Authorized org shard cutover (future Option A-sharded / Option B):** an
    org cutover is authorized **exclusively** by a signed `organization`
    `PrincipalPolicyState` transition (version `vN`, signed by a current org
    admin under the verified monotonic `policyVersion` chain). To avoid
    circular hashes and broken `prevHash` links, cutover proceeds in two
    steps:
    1. Freeze org-scoped writes on the source log at `sourceCheckpoint` (the
       **last pre-cutover** witnessed source-log checkpoint, covering up to
       policy `vN - 1`) and construct the shard's genesis snapshot
       `[0, genesisTreeSize)` over every org-scoped live head, deleted-group
       terminal `principal_policy_head`, latest `attachment_binding_event` slot
       state, and terminal `purge_proof` present at `sourceCheckpoint`,
       yielding `genesisLogRoot`. If `vN` is not signed within the cutover
       timeout (or an admin aborts), an atomic abort transaction must first mark
       the unactivated shard draft `aborted` (rejecting any late `vN`
       submission) before lifting the source-log write freeze so an in-flight
       `vN` can never interleave with resumed source-log writes.
    2. Sign policy `vN` committing the shard tuple (`shardLogId`, ML-DSA-87
       `logKeyFingerprint`, witness keys, quorum `M-of-N`, `genesisTreeSize`,
       `genesisLogRoot`, and `sourceCheckpoint`), append `vN` as the
       **terminal** org leaf on the source log (verified in a witnessed
       source-log checkpoint), and append `vN` as the **first post-genesis
       leaf** (`leafIndex = genesisTreeSize`) on the shard (chaining cleanly
       from `vN - 1` in genesis, so `vN + 1` chains cleanly from `vN`).

    Clients already pinned past an admin's revocation reject backdated
    cutovers signed by that revoked admin; for an unpinned cold-start client,
    closing a colluding revoked-admin backdated cutover (and preventing
    indefinite exposure to pre-cutover global-log views) requires an
    out-of-band organization shard binding (onboarding link or enterprise
    trust bundle). Once bound, clients accept org-scoped leaves
    (`principal_policy_head`, `access_manifest_head`,
    `document_content_key_bundle`, `attachment_binding_event`, `purge_proof`,
    `document_content_head`) **only** from `shardLogId` and global user leaves
    (`root_identity_pop`, `user_device_state_head`) **only** from the global
    identity `logId`.
  - Planned rotations and disaster-recovery `/r2` epochs follow the same
    single-authoritative-`logId` cutover rule: after cutover, live reads and
    writes are accepted only from the new `logId`.
- **Deferred content heads & post-purge retention:** `document_content_head`
  is deferred to `#4643` Phase 5 so Gate 2 avoids document-edit contention on
  the global keying log. An append-only log retains historical leaves after
  purge (no cleartext ever enters a leaf): client-signed `container.delete`
  and `document.purge` emit terminal `purge_proof` leaves, whereas
  server-initiated billing purge (`organizationPurge` in
  [`catalog.ts`](../../packages/api/src/jobs/catalog.ts)) has no client-signed
  `AccessEvent` and deletes live rows/ciphertexts without synthesizing an
  unsigned `purge_proof` leaf (personal org billing purges record
  `purged_object_reservations`; shared org billing purges write neither).

## Forward-Compatible Checkpoint, Cosignatures, And Proof Envelope

### Checkpoint Format (C2SP `tlog-checkpoint` + Dual Signatures)

The canonical checkpoint note body follows C2SP `tlog-checkpoint` with a
schema-less URL origin:

```text
transparency.tearleads.com/v1/prod
1024
<base64(32-byte RFC 6962 logRoot)>
[map-root <64-hex>  <-- omitted under Option A; present under Option A+/B]
```

- **Authoritative log signature (ML-DSA-87):** signs the canonical checkpoint
  note, `issuedAt`, and `logKeyFingerprint` under domain
  `tearleads.keying.transparency-checkpoint-signing`. Clients always require
  this post-quantum signature.
- **Witness-interoperability note signature (C2SP `signed-note` Ed25519):**
  signs the exact note body above using the log's 32-byte C2SP Ed25519 seed
  from `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` (alongside its 32-byte ML-DSA-87
  seed) strictly for stock external C2SP `tlog-witness` submission; clients
  never accept it in place of ML-DSA-87.
- **Witness cosignatures (`ed25519-cosignature-v1` and Option B
  `tearleads-ml-dsa-87`):** stock external C2SP witnesses sign:

```text
cosignature/v1
time <unix-seconds>
<exact checkpoint note body above>
```

Because `time <unix-seconds>` and any `map-root` line sit inside the signed
bytes, the server cannot forge witness timestamps or strip/mutate `map-root`
after cosigning. Option B org witnesses sign the same timestamped note payload
under Tearleads' NIST L5 `tearleads-ml-dsa-87` variant. JSON responses carry
structured fields (`version: 1`, `logId`, `treeSize`, `logRoot`,
`mapRoot: null | <64-hex>`, `issuedAt`, `logKeyFingerprint`, `signature`,
`c2spNoteSignature`, `witnessCosignatures[]` tagged by
`algorithm: "ed25519-cosignature-v1" | "tearleads-ml-dsa-87"`) with
deterministic note reconstruction in `tearleads-core`.

### Unified Multi-Log Gate 3 Proof Envelope

Every key-seeding, projection, mutation-ack, sync, or purge response carries
one deduplicated `transparencyProof` keyed by `logId` (`logs: LogProofBundle[]`,
supporting multi-log responses without client schema churn). Clients send
`knownCheckpoints` keyed by `logId` (`seenTreeSize`, `witnessedTreeSize`).
Each `LogProofBundle` carries:

- `logId`: must match the authoritative `logId` for every leaf in the bundle
  under scope-to-`logId` routing.
- `currentCheckpoint`: log-signed checkpoint covering all returned leaves from
  this `logId`.
- `witnessedCheckpoint`: latest witness-cosigned checkpoint plus
  `witnessConsistencyProof` (`witnessedCheckpoint -> currentCheckpoint`).
- `clientConsistencyProof`: **mandatory** when `requestSeenPin.treeSize > 0`,
  proving `requestSeenPin -> currentCheckpoint` (binding `requestSeenPin` and
  `witnessedCheckpoint` by tree prefix transitivity whenever both precede
  `currentCheckpoint`).
- `clientWitnessConsistencyProof`: **mandatory** when
  `requestWitnessPin.treeSize > 0`, proving
  `requestWitnessPin -> witnessedCheckpoint` (empty when equal-size).
- **Concurrent requests and atomic dual-pin CAS:** each request captures
  `(requestSeenPin, requestWitnessPin)` per `logId`. Two checkpoints of equal
  `treeSize` match only when **both** `logRoot` and `mapRoot` are identical;
  any mismatch on `logRoot` or `mapRoot` is **proven equivocation** (fail
  closed + security incident). Enabling Option A+ `map-root` on an existing
  log must therefore start at a strictly larger `treeSize`. Stock C2SP
  hash-only witnesses compare only `(treeSize, logRoot)` and do **not** refuse
  two different `map-root` lines for the same `(treeSize, logRoot)`; under
  Option A+, `map-root` equivocation detection relies on client pin comparison,
  cross-device gossip, or monitor log replay.
  - If `currentCheckpoint.treeSize < requestSeenPin.treeSize` or
    `witnessedCheckpoint.treeSize < requestWitnessPin.treeSize`, fail closed
    immediately as proven rollback + security incident.
  - Before publishing data or updating
    `(durableSeenPin, durableWitnessPin, unwitnessedQueue)` in one atomic
    SQLite transaction per `logId`, compare durable pins to request pins:
    - If unchanged, verified request proofs bind directly and CAS advances
      both pins (refreshing quiet-log cosignatures in place on equal `treeSize`
      with matching `(logRoot, mapRoot)`).
    - If a concurrent request advanced either durable pin, never accept data
      or overwrite a pin solely from `requestPin -> response`: verify a
      consistency proof between `min(response, durablePin)` and
      `max(response, durablePin)` (or retry pinned to the latest durable pins),
      checking exact `(logRoot, mapRoot)` equality at equal `treeSize` before
      CAS-advancing. Record a security incident only on failed consistency,
      conflicting `(logRoot, mapRoot)`, or response behind the request's pins.
- `inclusions`: deduplicated RFC 9162 inclusion proofs keyed by `leafHash`,
  capped at **1,024 inline leaves per log bundle** so wide batches (carried
  rekeys, writer-projection/document-pull batches, deep purge histories, or
  wide attachment listings) stay bounded. When a response exceeds 1,024 leaves,
  inline inclusions are prioritized in order: `purge_proof`,
  `document_content_key_bundle` / `attachment_binding_event`, queried/primary
  head manifests, current `principal_policy_head`s, historical directory
  policy references, and remaining historical/carried manifests. Clients must
  verify inclusion proofs for any omitted overflow leaf against the same
  verified `currentCheckpoint` via
  `GET /transparency/logs/{logId}/proofs/inclusion` before accepting it
  (resolving prior-epoch DEK `bundleHash` via
  `GET /documents/{documentId}/dek-log` or `/entries`, and replaced/re-bound
  attachment slot `prevHash` via `GET /transparency/logs/{logId}/entries`).
- **Per-item batch isolation:** on batch queries
  (`/containers/writer-projections/query`, `/documents/writer-projections/query`,
  `/documents/pulls/query`), if an item's leaf is quarantined or concurrently
  purged, the server drains pending leaves (still returning `503` for
  unwitnessed/in-flight states) and isolates only affected items (or
  `metadataDocumentFailure`, or stripping an unprovable `deletion` proof while
  keeping `404 container_not_found`) as per-item `409` failures while proving
  unaffected items. On `/documents/{documentId}/attachments/recoverable`,
  unprovable rows are omitted (reported to server failure telemetry) while
  scanning 100-row chunks (`503` if the scan cap hits first).

## Batched Sequencing, Witnessing, Freshness, And Infrastructure

1. **Lock-free business transactions + batch sequencer (PlanetScale Postgres):**
   business transactions (such as ~1,000-query registration; see
   [`wrangler.jsonc`](../../packages/api/wrangler.jsonc)) never hold a global
   log lock. They insert validated leaf preimages into
   `transparency_log_pending_leaves` with monotonic `pending_seq` (preserving
   causal write order per object). After commit, a tiny separate sequencer
   transaction holds a per-`log_id` lock for milliseconds to drain pending
   leaves in strict `pending_seq` order (validating per-`objectKey` `prevHash`
   lineage), writes Merkle tiles and `(log_id, object_key, leaf_index)` index
   rows, and **releases the DB lock before ML-DSA-87 and C2SP note signing**.
   A pending leaf failing `prevHash` validation is marked `quarantined` with a
   high-severity alert while independent `objectKey`s continue draining
   (reads for the affected `objectKey` fail closed until resolved, avoiding
   global log DoS). Signed checkpoints persist monotonically
   (`WHERE signed_tree_size < $new_tree_size`).
2. **Crash recovery and read-your-writes:** both the sequencer and scheduled
   sweep check `sequenced_tree_size > signed_tree_size` to sign any committed
   but unsigned tree size after a crash. A read racing an in-flight write
   drains pending leaves and ensures the latest size is signed before building
   `transparencyProof`.
3. **Isolated witnessing cron & quiet-log refresh:** witnessing runs on its
   own Worker Cron Trigger (every 2 minutes; realistic target lag **2–5 min**),
   decoupled from sequential billing/purge steps in
   [`catalog.ts`](../../packages/api/src/jobs/catalog.ts). Even when `treeSize`
   is unchanged, the cron re-submits for a fresh timestamped `cosignature/v1`
   (empty consistency proof in
   [`verify.rs`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs)).
4. **Quorum, fault bounds, dual freshness timers, and outage policy:**
   - Quorum intersection rule: `2M - N > f` to tolerate `f` malicious/colluding
     witnesses. Configured in `tearleads-core`: `1-of-1` staging; **`3-of-4`
     production** (intersection `>= 2` -> tolerates `f = 1` colluding witness
     for fork safety; tolerates at most `1` offline or withholding witness in
     total for liveness; `2-of-3` tolerates `f = 0` and is not used).
   - **Per-cosignature timestamp validation:** freshness within bound `B`
     requires **at least `M` distinct pinned witnesses** each with a verified
     cosignature satisfying `now - ts <= B` and `ts <= now + MAX_CLOCK_SKEW`
     (`5 minutes`), preventing one malicious witness from forging freshness
     (effective age bound `B + MAX_CLOCK_SKEW`, assuming an honest local
     clock).
   - **Bounded ordered unwitnessed queue (`unwitnessed_checkpoints`):** to
     prevent quiet-log re-cosigning from masking an unwitnessed suffix past
     `MAX_CHECKPOINT_AGE`, clients
     persist a bounded ordered list (cap 64) of `(treeSize, firstSeenAt)`
     entries per `logId` whenever `currentCheckpoint.treeSize >
     witnessedCheckpoint.treeSize`. When `witnessedCheckpoint` advances, all
     entries with `treeSize <= witnessedCheckpoint.treeSize` are dropped. If
     the queue reaches 64 entries, the two adjacent entries with the smallest
     timestamp gap `(s_a, t_a)` and `(s_b, t_b)` coalesce conservatively into
     `(s_b, t_a)` (keeping the larger size and **earlier** timestamp so the
     bound never relaxes past `24h + MAX_CLOCK_SKEW`, assuming an honest local
     clock). Effective witness lag is
     `max(quorum_cosignature_age, now - oldest_queued_firstSeenAt)`.
   - Within `MAX_WITNESS_LAG` (`15m`): normal verified operation. Between
     `15m` and `MAX_CHECKPOINT_AGE` (`24h`): writes continue and pinned +
     cold-start reads proceed with a degraded-freshness warning. Beyond `24h`
     (on either timer): all online key-seeding reads fail closed; offline reads
     continue uninterrupted against local pins and verified attribution ledgers.
5. **Greenfield cutover, genesis snapshot commitments, and `prevHash` rule:**
   cutover runs under greenfield reset so every account signs
   `root_identity_pop` at registration (never server-synthesized, with
   `genesisTreeSize = 0`). Whenever a fresh `logId` initializes over retained
   data (planned rotation, org shard migration, or DR), the trust manifest or
   signed org policy cutover commits **`(genesisTreeSize, genesisLogRoot)`**
   AND **`sourceCheckpoint = (sourceLogId, sourceTreeSize, sourceLogRoot)`**
   (for planned rotation/sharding: the last pre-cutover witnessed predecessor
   checkpoint; for DR where the old log tail was lost on restore: the last
   recoverable backup checkpoint, marked break-glass DR). The genesis snapshot
   imports BOTH retained live heads (`root_identity_pop`,
   `user_device_state_head`, `principal_policy_head` — including terminal heads
   of deleted groups so `policyVersion == 1` cannot be replayed on the new log,
   `access_manifest_head`, `document_content_key_bundle`), the latest
   `attachment_binding_event` leaf per `(organizationId, documentId, slotIdHash)`
   of live documents (bound or detached, plus grace-period detached
   `attachment.bind` leaves so recoverable files survive rotation), AND all
   retained terminal client-signed `purge_proof` leaves (omitting `dek:`,
   `attachment-slot:`, and `content:` leaves for purged docs) so client-signed
   purged objects cannot be resurrected on the new `logId` via replayed epoch-1
   manifests. Clients verify consistency with
   `(genesisTreeSize, genesisLogRoot)`, and monitors verify imported leaves
   against `sourceCheckpoint` (which proves inclusion on a shared global
   source log; proving no *newer* leaf was omitted requires a complete
   per-`objectKey` view, rated Partial on a shared global log and Closed when
   migrating off a dedicated per-org shard). Server billing purges emit no
   `purge_proof` leaf and are outside this import. Non-null genesis-anchor
   `prevHash` values are valid **only** in `[0, genesisTreeSize)`; for
   `leafIndex >= genesisTreeSize`, the first logged leaf for an `objectKey`
   must satisfy `prevHash == null` and its per-kind rule in the table above,
   and every later leaf must chain `prevHash` to the prior logged leaf (and
   reject any leaf after a terminal `purge_proof`).

## Log-Key Lifecycle And Disaster Recovery

Clients embed a versioned trust manifest in `tearleads-core` pinning the global
`logId`, ML-DSA-87 `logKeyFingerprint`, `(genesisTreeSize, genesisLogRoot)`,
optional `sourceCheckpoint`, witness public keys, and quorum; signed
organization policy cutovers commit the equivalent tuple per shard. Clients
never accept an unknown `logId` from a server response. Planned rotation and
compromise ship a trust-manifest update to a new `logId` epoch with a clean
cutover boundary. Legitimate Postgres backup restore shrinks the tree (rightly
refused on the old `logId`), so DR provisions a fresh `logId` (e.g.
`transparency.tearleads.com/v1/prod/r2`) with a witnessed genesis snapshot
committing `(genesisTreeSize, genesisLogRoot)` and the recovered backup
`sourceCheckpoint` (including latest attachment-slot leaves and retained
terminal `purge_proof` leaves), authorized via a trust-manifest update and
explicit recovery UX.

## Client Verification And Attribution Integration (`#4643`)

- **`tearleads-core`:** RFC 6962 binary tree hashing, leaf framing, C2SP
  checkpoint/cosignature verification, and Lean-verified proof verification.
- **`tearleads-client`:** durable `logId`-keyed pins (`transparency_log_pins`:
  `latest_seen_checkpoint_json`, `latest_witnessed_checkpoint_json`,
  `unwitnessed_checkpoints_json`) in SQLite schema v37 via
  [`transparency_pins.rs`](../../packages/core/crates/tearleads-client/src/repos/transparency_pins.rs),
  integrated into `.tbu` v19 backup security-anchor merge
  ([`anchors_transparency.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors_transparency.rs)).
- **`tearleads-engine`:** atomic scope-to-`logId`, proof, quorum, dual-timer
  freshness, and dual-pin CAS enforcement before key unwrap, decryption,
  wrapping, mutation publication, or retained-cache publication.
- **Attribution (`#4643`):** `document_verified_attribution` persists nullable
  `(transparency_log_id, transparency_tree_size, transparency_leaf_index)`
  coordinates from Gate 3 verification; Phase 2 device/`PeerClaim` attribution
  inherits witnessed identity protection; Phase 5 `.tlproof` bundles require
  direct inclusion in `witnessedCheckpoint`.

## Upgrade Path: Option A To Option A+ And Option B

1. **Option A+ (Auditable verifiable map):** the API maintains a per-object
   verifiable map from the log and publishes `map-root` as a C2SP extension
   line starting at a strictly larger `treeSize`. Stock hash-only C2SP
   witnesses compare only `(treeSize, logRoot)` and do not prevent or refuse
   invalid or conflicting `map-root` values; detection relies on client pin
   comparison, cross-device gossip, and monitor log replay.
2. **Option B (Organization-operated semantic witnesses):** organizations run
   a standalone Rust `tearleads-witness` (built on `tearleads-core`) over their
   `logId` shard, signing `map-root` with Tearleads' NIST L5 **ML-DSA-87**
   variant (removing the Ed25519 witness exception for that org's org-scoped
   leaves). The witness subscribes to its org artifact feed and mirrors signed
   artifacts (before live purges remove rows) to validate transitions and
   `map-root` inline before cosigning. For org-scoped leaves on clients holding
   an out-of-band shard binding (or pinned past cutover), this closes inline
   cold-start currentness, org-scoped monitor completeness, and the
   colluding-revoked-admin residual without exposing org graph metadata to
   third parties; global user leaves stay on the tier's global identity
   `logId`.
