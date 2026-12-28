# Keying Design: Transparency Architecture ADR

Part of the [keying design](../keying-design.md).

**Status: accepted (not yet implemented)**
([#3771](https://github.com/a2f0/tearleads/issues/3771),
[#4643](https://github.com/a2f0/tearleads/issues/4643)). This record locks Gate
1 of Security Part C and Phase 0 of the Rust-first attribution and provenance
roadmap before schema or route changes begin. No production transparency tables
or client proof enforcement exist yet; see
[storage and scaling](./storage-and-scaling.md#storage-state).

## Decision

Tearleads adopts **Option A** — an append-only RFC 9162 transparency log with
RFC 6962/9162 binary tree hashing, metadata-blind hash-only C2SP witnesses,
and optional cross-device checkpoint gossip — designed from day one to be
**forward-compatible** with an auditable verifiable map (**Option A+**) and
optional organization-operated semantic witnesses (**Option B**).

Key design commitments:

- **RFC 6962/9162 binary tree hashing for C2SP witness compatibility:** the
  transparency log hashes empty trees as `SHA-256("")`, leaves as
  `SHA-256(0x00 || canonicalLeafBytes)`, and interior nodes as
  `SHA-256(0x01 || left || right)`. This makes consistency proofs byte-exact
  with standard C2SP `tlog-witness` networks so independent external witnesses
  verify checkpoints without custom witness infrastructure. Existing
  `principal_history_index_nodes` stays untouched on its canonical-JSON node
  hash in
  [`frame.rs`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs).
  The symbolic Lean 4 completeness and soundness proofs in
  [`Tree.lean`](../../formal/lean/Tearleads/Transparency/Tree.lean) and
  [`Theorems.lean`](../../formal/lean/Tearleads/Transparency/Theorems.lean)
  hold over any collision-free `(empty, leaf, node)` hash triple; Gate 2
  replays all 3,711 Lean vectors against the RFC 6962 binary hasher.
- **Rust is the sole client and verification home** (resolving `#3771` Gate 1
  client-engine alignment): leaf framing, checkpoint and C2SP cosignature
  verification, and inclusion/consistency checks live in `tearleads-core`;
  durable `logId`-keyed checkpoints live in `tearleads-client`; and unified
  Gate 3 proof-envelope enforcement lives in `tearleads-engine`. Gate 2
  deletes and replaces the unused TypeScript v1 shapes in
  [`transparencyLeaf.ts`](../../packages/crypto/src/keying/transparency/transparencyLeaf.ts)
  and
  [`transparency.ts`](../../packages/crypto/src/keying/transparency/transparency.ts)
  (`identity_state_head`, `rootHash`, `signedAt`,
  `transparency-tree-head-signing`) so two incompatible v1 formats never share
  a domain.
- **Zero new Tearleads infrastructure for Option A:** the transactional
  pending-leaf queue, dense sequenced log, Merkle tiles, and object-key index
  live in the existing PlanetScale Postgres database; proof generation and
  feeds run in the existing API Cloudflare Worker via `tearleads-wasm`; and
  asynchronous external C2SP witnessing runs on an isolated scheduled cron
  trigger in the same Worker.
- **Forward-compatible wire and storage contracts:** checkpoints follow C2SP
  `tlog-checkpoint` with an optional `map-root <64-hex>` extension line
  (omitted under Option A; populated under Option A+/B), key every table and
  client checkpoint by `logId` for future per-organization sharding, and
  record canonical `(leafKind, objectKey, prevHash)` transitions.
- **Greenfield with no compatibility shims:** cutover commits a witnessed
  genesis snapshot over retained live heads without legacy dual-format paths.

## Guarantees And Non-Overclaiming Boundaries

Per the non-overclaiming constraint carried from `#1555`, `#2186`, and `#3771`,
Option A narrows its claims strictly to what an append-only hash-witnessed log
proves:

| Property | Target status once shipped (Option A) | Notes |
| --- | --- | --- |
| Global split-view detection | **Delayed (within witness cadence)** | External C2SP witnesses refuse forked trees for the same `logId`. Leaves in the unwitnessed suffix between `witnessedCheckpoint` and `currentCheckpoint` remain a stated residual until the next witnessed checkpoint extends the client's pinned `latestSeenCheckpoint` (callers requiring immediate finality, such as `.tlproof` export, wait for a witnessed checkpoint). |
| Server database or backup rollback | **Closed** | Witnesses reject shrunk or forked tree heads even against a brand-new client. |
| Log truncation | **Closed** | Mandatory RFC 9162 consistency proofs bind every newer checkpoint to earlier pinned checkpoints. |
| Authenticated witnessed timestamps | **Closed** | C2SP `cosignature/v1` explicitly signs `timestamp` alongside the checkpoint note, bounding inclusion time independently of unsigned server `createdAt`. |
| Auditable monitor trail | **Closed (within authorized scope)** | Authorized org/user monitors scan their scoped entries against public hash-only tiles and detect conflicting forks after the fact. |
| Inline cold-start single-object currentness | **Open (Option B)** | An inclusion proof proves a state was logged at time `T`, not that no newer state followed it. |
| Colluding revoked admin + compromised server | **Open inline (Option B)** | Auditable via monitors, not prevented inline ([No Bricked Device](../../formal/tla/container-keying/NoBrickedDevice.md#boundary)). |
| Unanchored first-contact key substitution | **Open** | Requires out-of-band [identity links](../developer/client-sdk/trusted-user-identity.md#identity-links) or anchored vouching. |
| Server availability and withholding | **Open** | Clients fail closed; withholding remains an availability failure ([boundaries](../security-guarantees/boundaries.md#availability-is-out-of-scope)). |

## Canonical Leaf Framing And Logged Scope

Every leaf serializes as canonical JSON framed under domain
`tearleads.keying.transparency-leaf` and hashes into the Merkle tree as
`SHA-256(0x00 || canonicalLeafFrameBytes)`. Every `v1` leaf carries a
canonical `objectKey` string and an explicit `prevHash` (`string | null`,
`null` only on genesis/terminal-without-prior-leaf as defined below) so
monitors, auditable maps, and future Option B witnesses can track per-object
lineage deterministically:

| `leafKind` (`v1`) | Canonical `objectKey` | `prevHash` rule | Additional committed fields (IDs, counters, hashes only) |
| --- | --- | --- | --- |
| `root_identity_pop` | `user:<userId>` | Always `null` (immutable root identity) | `userId`, `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, `identityBundleFingerprint`, `statementHash` |
| `user_device_state_head` | `device-chain:<userId>` | `null` at `version == 1`; prior `stateHash` otherwise | `userId`, `version`, `stateHash`, `keyEpoch`, `userEncryptionKeyFingerprint` |
| `principal_policy_head` | `principal:<principalType>:<principalId>` | `null` at `policyVersion == 1`; prior `stateHash` otherwise | `principalType`, `principalId`, `policyVersion`, `keyEpoch`, `stateHash`, `keyFingerprint` |
| `access_manifest_head` | `manifest:<objectKind>:<organizationId>:<objectId>` | `null` at `epoch == 1`; prior `manifestHash` otherwise | `objectKind`, `objectId`, `organizationId`, `epoch`, `manifestHash` |
| `document_content_key_bundle` | `dek:<organizationId>:<documentId>` | `null` at `contentKeyEpoch == 1`; prior `bundleHash` otherwise | `documentId`, `organizationId`, `contentKeyEpoch`, `bundleHash`, `linkSetManifestHash`, `contentKeyCommitment` |
| `purge_proof` | `purge:<objectKind>:<organizationId>:<objectId>` | Last committed `manifestHash` of the purged object (`terminalManifestHash`) | `objectKind` (`"container" \| "document"`), `objectId`, `organizationId`, `eventHash` |
| `document_content_head` *(reserved for `#4643` Phase 5)* | `content:<organizationId>:<documentId>` | `null` on first logged head; prior `writeHeaderHash` otherwise | `documentId`, `organizationId`, `sequence`, `writeHeaderHash`, `committedVersionVectorHash` |

### Root Identity Proof Of Possession

`users` currently stores raw root public keys without a root self-signature.
Gate 2 adds a root-signed identity proof-of-possession statement
(`root_identity_pop`, consistent with the root-signed genesis
`UserDeviceState`), served by `GET /auth/user-identity/:userId` and logged on
registration so root-identity leaves prove key possession rather than logging
unauthenticated raw keys.

### Sharding, Privacy, And Post-Purge Retention

- **Access model for feeds (no cross-tenant metadata scraping):**
  - **Public / hash-only surface:** checkpoints and opaque 32-byte Merkle tiles
    (`tlog-tiles` interior and leaf hashes) expose zero tenant IDs, object
    IDs, or leaf preimages. Because every leaf preimage carries 256-bit
    high-entropy hashes (`stateHash`, `manifestHash`, `statementHash`,
    `bundleHash`, or `eventHash`), opaque leaf hashes cannot be brute-forced
    by parties who do not already hold the underlying signed state.
  - **Authorized scoped entries feed:** leaf preimages
    (`GET /transparency/logs/:logId/entries`) are **never** served publicly
    across tenants. Authenticated callers receive only leaf preimages for
    organizations and user identities they are authorized to read; unrelated
    tenants' tree positions stay opaque 32-byte hashes resolved through
    standard tiles and audit paths.
- **Per-log sharding:** all tables, checkpoints, and proofs key on `logId`
  (initially one global log per tier, e.g. `tearleads.transparency.v1.prod`,
  shardable per organization later without client schema churn).
- **Content heads deferred to `#4643` Phase 5:** `document_content_head` is
  reserved in the leaf schema so Gate 2 does not add high-frequency document
  edit volume or contention to the global keying log.
- **Append-only post-purge retention residual:** an append-only log cannot
  delete historical entries. Purging a document, container, or organization
  removes cleartext payloads, wrapped keys, and mutable live rows as before,
  while **all earlier leaves** for that object (including their IDs, epochs,
  and commitment hashes) remain in the log alongside the terminal
  `purge_proof` leaf. No cleartext names or content ever enter a leaf.

## Forward-Compatible Checkpoint, Cosignatures, And Proof Envelope

### Checkpoint Format (C2SP `tlog-checkpoint` + ML-DSA-87)

The canonical checkpoint note body follows C2SP `tlog-checkpoint`:

```text
tearleads.transparency.v1.prod
1024
<base64(32-byte RFC 6962 logRoot)>
[map-root <64-hex>  <-- omitted under Option A; present under Option A+/B]
```

- **Log signature (ML-DSA-87):** the log signs the canonical checkpoint note
  together with `issuedAt` and `logKeyFingerprint` under domain
  `tearleads.keying.transparency-checkpoint-signing`.
- **Witness cosignatures (C2SP `cosignature/v1`):** each external hash-only
  witness signs the exact C2SP `cosignature/v1` message:

```text
cosignature/v1
time <unix-seconds>
<exact checkpoint note body above>
```

Because `time <unix-seconds>` is inside the witness-signed bytes, a malicious
server cannot rewrite or forge a witness timestamp, and any future `map-root`
extension line is covered verbatim by the same cosignature. JSON responses
carry the structured fields (`version: 1`, `logId`, `treeSize`, `logRoot`,
`mapRoot: null | <64-hex>`, `issuedAt`, `logKeyFingerprint`, `signature`,
`witnessCosignatures[]`) alongside deterministic note reconstruction in
`tearleads-core`.

### Unified Gate 3 Proof Envelope

Every response path that seeds trusted identity, device-chain, principal
policy, container/document writer projection, mutation acknowledgement, sync
state, or purge proof carries one deduplicated `transparencyProof` envelope:

- `currentCheckpoint`: log-signed checkpoint covering all returned leaves.
- `witnessedCheckpoint`: latest witness-cosigned checkpoint plus
  `witnessConsistencyProof` proving `currentCheckpoint` extends
  `witnessedCheckpoint`.
- `clientConsistencyProof`: **mandatory** whenever the client sends a pinned
  `knownTreeSize > 0` (proving `currentCheckpoint` extends the client's pinned
  `latestSeenCheckpoint`), and **mandatory** from the client's previously
  pinned `latestSeenCheckpoint` to any newer `witnessedCheckpoint` once
  `witnessedCheckpoint.treeSize >= latestSeenCheckpoint.treeSize`. A failure
  refuses the response as equivocation and records a security incident.
- `inclusions`: deduplicated RFC 9162 inclusion proofs keyed by `leafHash`
  (one per signed head returned in the response).

## Batched Sequencing, Witnessing, Freshness, And Infrastructure

1. **Lock-free business transactions + short-held batch sequencer (existing
   PlanetScale Postgres):** authoritative write transactions (such as
   registration, which runs on the order of a thousand queries; see
   [`wrangler.jsonc`](../../packages/api/wrangler.jsonc)) never hold a global
   log lock. Instead, the business transaction atomically inserts its
   validated leaf preimages into `transparency_log_pending_leaves`. Once the
   business transaction commits, a lightweight sequencer runs a tiny separate
   transaction that acquires a per-`log_id` lock for milliseconds to drain the
   entire current batch of pending leaves (group-committing concurrent
   writers), assigns dense `leaf_index`es, writes logarithmic Merkle tile
   updates and `(log_id, object_kind, object_id, leaf_index)` index rows, and
   **commits and releases the DB lock before ML-DSA-87 signing**. The Worker
   then signs the immutable `(logId, treeSize, logRoot)` checkpoint using
   `TRANSPARENCY_LOG_SIGNING_KEY` and stores it. If a request crashes between
   business commit and sequencing, the next request or scheduled sweep drains
   the pending row automatically.
2. **Independent witnessing schedule (existing API Worker):** rather than
   running behind sequential billing and organization-purge steps in
   [`catalog.ts`](../../packages/api/src/jobs/catalog.ts), witnessing runs on
   its own isolated Cron Trigger (e.g. every 2 minutes) or independent
   scheduled handler. Realistic target witness lag is **2–5 minutes** under
   normal operation (not ≤ 60 s).
3. **Quiet logs stay fresh:** on every witness cycle, even when `treeSize` has
   not advanced, the witness job re-submits the current checkpoint for a fresh
   timestamped `cosignature/v1` (RFC 9162 accepts identical-size,
   identical-root consistency with an empty proof in
   [`verify.rs`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs)).
   Idle tiers and quiet per-org shards therefore never stall on stale
   timestamps.
4. **Quorum, freshness bounds, and outage policy:**
   - Quorum: `M-of-N` pinned C2SP witnesses (`1-of-1` staging, `2-of-3`
     production) configured in a versioned trust manifest in `tearleads-core`.
   - Within `MAX_WITNESS_LAG` (`15 minutes`): normal verified operation.
   - Between `MAX_WITNESS_LAG` and `MAX_CHECKPOINT_AGE` (`24 hours`): online
     writes keep appending with log-signed checkpoints, existing pinned reads
     proceed, and clients surface a degraded-freshness warning.
   - Beyond `MAX_CHECKPOINT_AGE` (`24 hours`): online key-seeding reads fail
     closed (preventing indefinite freeze attacks by an adversary isolating a
     client from witnesses); offline reads continue uninterrupted against
     already-pinned local checkpoints and locally verified attribution
     ledgers.
5. **Cutover:** greenfield cutover builds a witnessed genesis snapshot
   covering live retained heads and purge reservations with no compatibility
   shims.

## Log-Key Lifecycle And Disaster Recovery

- **Key pinning and planned rotation:** clients pin the active
  `logKeyFingerprint` and witness public keys in a versioned trust manifest
  embedded in `tearleads-core`. Planned log-key rotation opens a new `logId`
  epoch (or overlap window with dual-signed transition checkpoint) shipped
  before the old key sunsets; compromised log keys are revoked via emergency
  client trust-manifest update and a fresh `logId`.
- **Legitimate database restore:** restoring Postgres from an older backup
  shrinks the tree, which witnesses and clients will rightly refuse as
  rollback/equivocation for the old `logId`. Disaster recovery therefore
  provisions a fresh `logId` (for example `tearleads.transparency.v1.prod.r2`)
  with a new witnessed genesis snapshot and explicit client recovery UX rather
  than attempting to rewind an existing `logId`.

## Client Verification And Attribution Integration (`#4643`)

- **`tearleads-core`:** owns RFC 6962 binary tree hashing, canonical leaf
  framing, C2SP checkpoint/cosignature verification, and Lean-verified
  inclusion/consistency verification (compiled into `tearleads-wasm`,
  `tearleads-engine-wasm`, `tearleads-native`, and `tearleads-cli`).
- **`tearleads-client`:** persists durable `logId`-keyed checkpoints
  (`latest_seen_checkpoint` and `latest_witnessed_checkpoint`) in SQLite,
  integrated into the backup security-anchor merge contract
  ([`anchors.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors.rs))
  and `.tbu` v19 backup/restore lifecycles.
- **`tearleads-engine`:** enforces proof, witness quorum, freshness, and
  mandatory consistency verification atomically before key unwrap, decryption,
  recipient wrapping, mutation publication, or retained-cache publication.
- **Attribution alignment (`#4643`):**
  - Phase 1's local `document_verified_attribution` ledger in `tearleads-client`
    reserves nullable `transparency_log_id`, `transparency_tree_size`, and
    `transparency_leaf_index` columns so Gate 3 binds verified attribution to
    witnessed checkpoints with zero schema churn.
  - Phase 2's device-level attribution and `PeerClaim` verification inherit
    witnessed `UserDeviceState` and `root_identity_pop` protection from Gate 3.
  - Phase 5's offline `.tlproof` provenance bundles require a witnessed
    checkpoint (closing unwitnessed-suffix risk for exported proofs) and embed
    verified inclusion/consistency proofs and C2SP cosignatures directly.

## Upgrade Path: Option A To Option A+ And Option B

1. **Option A+ (Auditable verifiable map):** the API maintains a per-object
   verifiable map derived from the Option A log and publishes `map-root` as a
   C2SP checkpoint extension line. External hash-only witnesses remain
   metadata-blind while still cosigning `map-root` verbatim; authorized
   clients and org monitors audit that `map-root` matches the log.
2. **Option B (Organization-operated semantic witnesses):** high-assurance
   organizations can run a standalone Rust `tearleads-witness` binary built on
   `tearleads-core` over their own `logId` shard. Because validating policy,
   manifest, and device transitions requires the full signed artifacts (not
   only leaf hashes), the organization's witness subscribes to its
   authorized org artifact feed and retains a witness-side mirror of signed
   artifacts (capturing signed states before any live purge removes rows) to
   validate transitions before cosigning `map-root`. This closes inline
   cold-start currentness and the colluding-revoked-admin residual without
   exposing organization graph metadata to third-party operators.
