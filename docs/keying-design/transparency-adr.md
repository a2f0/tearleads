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
  verify checkpoints using a standard C2SP `signed-note` Ed25519 log signature
  (paired with Tearleads' authoritative ML-DSA-87 log signature; see
  [Checkpoint Format](#checkpoint-format-c2sp-tlog-checkpoint--dual-signatures)).
  Existing `principal_history_index_nodes` stays untouched on its
  canonical-JSON node hash in
  [`frame.rs`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs).
  The symbolic Lean 4 completeness and soundness proofs in
  [`Tree.lean`](../../formal/lean/Tearleads/Transparency/Tree.lean) and
  [`Theorems.lean`](../../formal/lean/Tearleads/Transparency/Theorems.lean)
  hold over any collision-free `(empty, leaf, node)` hash triple; Gate 2
  replays all 3,735 Lean vectors in
  [`transparency.json`](../../formal/lean/vectors/transparency.json) against
  the RFC 6962 binary hasher.
- **Scoped classical Ed25519 exception at the external C2SP witness boundary:**
  Tearleads' E2EE confidentiality, keying, manifest, write-header, and
  authoritative log signatures remain strictly post-quantum FIPS 203/204
  (NIST L5; [cipher suites](../cipher-suites.md)). Because stock public C2SP
  `tlog-witness` networks currently verify only Ed25519 `signed-note` log keys
  and issue Ed25519 `cosignature/v1` witness signatures, Option A records an
  explicit, narrowly scoped exception for the external C2SP witness bridge
  only. Clients always require the log's ML-DSA-87 signature. Option B
  organization-operated `tearleads-witness` instances use Tearleads' NIST L5
  ML-DSA-87 cosignature variant; any separate standardized C2SP post-quantum
  cosignature type (for example ML-DSA-44 or a future L5 type) would be added
  only as a distinct, explicitly evaluated algorithm variant.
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
  `tlog-checkpoint` with a schema-less URL origin
  (`transparency.tearleads.com/v1/<tier>`) and an optional `map-root <64-hex>`
  extension line (omitted under Option A; populated under Option A+/B), proof
  envelopes and client checkpoints key every log bundle by `logId` with strict
  scope-to-`logId` binding, and leaves record canonical `(leafKind, objectKey,
  prevHash)` transitions.
- **Greenfield with no compatibility shims:** cutover starts from a clean
  greenfield state or a witnessed genesis snapshot over retained live heads
  without legacy dual-format paths.

## Guarantees And Non-Overclaiming Boundaries

Per the non-overclaiming constraint carried from `#1555`, `#2186`, and `#3771`,
Option A narrows its claims strictly to what an append-only hash-witnessed log
proves. Under Option A, witness-backed properties rely on classical Ed25519
(`cosignature/v1`) at the external witness boundary (not post-quantum against
a live quantum adversary forging real-time witness cosignatures; zero
harvest-now-decrypt-later confidentiality risk, and closed for org-scoped
leaves by ML-DSA-87 cosignatures under Option B):

| Property | Target status once shipped (Option A) | Notes |
| --- | --- | --- |
| Global split-view detection | **Delayed (2–5 min normal; up to `MAX_CHECKPOINT_AGE` = 24h adversarial; classical witness sigs)** | External C2SP witnesses refuse forked trees for the same `logId` (within the witness quorum's fault bound). Against a malicious server, `witnessedCheckpoint` can be held up to `MAX_CHECKPOINT_AGE` (`24 hours`) behind `currentCheckpoint` while serving a forked unwitnessed suffix (with degraded-freshness warnings past `MAX_WITNESS_LAG` = `15 minutes` and fail-closed past `24 hours`). Callers requiring zero unwitnessed-suffix risk (such as `.tlproof` export) require inclusion directly in `witnessedCheckpoint`. |
| Server database or backup rollback | **Closed for pinned clients; bounded by `MAX_CHECKPOINT_AGE` (24h) on cold start** | Pinned clients reject any smaller `treeSize` or conflicting root immediately. A brand-new client with no local pin can still be served a genuinely witnessed older checkpoint whose quorum of cosignature timestamps is within `MAX_CHECKPOINT_AGE` (`24 hours`); older rollbacks fail closed. |
| Log truncation | **Closed for pinned clients; bounded by `MAX_CHECKPOINT_AGE` (24h) on cold start** | Mandatory RFC 9162 consistency proofs bind every newer checkpoint to earlier pinned checkpoints under ML-DSA-87 log signatures and witness cosignatures; a cold-start client with no local pin can still be served an older genuinely witnessed checkpoint within `MAX_CHECKPOINT_AGE`. |
| Authenticated witnessed timestamps | **Closed (classical witness sigs)** | C2SP `cosignature/v1` explicitly signs `timestamp` alongside the checkpoint note, bounding inclusion time independently of unsigned server `createdAt`. |
| Auditable monitor trail | **Partial on shared global `logId`; Closed for org-scoped leaves on per-org `logId` shard** | On a shared multi-tenant `logId`, `/entries` is server-scoped, so completeness over hidden indices relies on honest server scoping or org clients surfacing leaf indices via gossip/export (a dishonest server could otherwise label a conflicting leaf as an opaque "unrelated tenant" entry). Moving an organization to its own `logId` shard (enforced by scope-to-`logId` binding) closes completeness for all org-scoped leaves by reconstructing `logRoot` over `0..treeSize`; cross-org user identity leaves stay on the global identity `logId`. |
| Inline cold-start single-object currentness | **Open (Option B for org-scoped leaves)** | An inclusion proof proves a state was logged at time `T`, not that no newer state followed it. |
| Colluding revoked admin + compromised server | **Open inline (Option B for org-scoped leaves)** | Auditable after the fact for org-scoped leaves on a dedicated per-org `logId` shard, or when a victim/gossip peer surfaces the leaf index; not prevented inline ([No Bricked Device](../../formal/tla/container-keying/NoBrickedDevice.md#boundary)). |
| Unanchored first-contact key substitution | **Open** | Requires out-of-band [identity links](../developer/client-sdk/trusted-user-identity.md#identity-links) or anchored vouching. |
| Server availability and withholding | **Open** | Clients fail closed; withholding remains an availability failure ([boundaries](../security-guarantees/boundaries.md#availability-is-out-of-scope)). |

## Canonical Leaf Framing And Logged Scope

Every leaf serializes as canonical JSON framed under domain
`tearleads.keying.transparency-leaf` and hashes into the Merkle tree as
`SHA-256(0x00 || canonicalLeafFrameBytes)`. Every `v1` leaf carries a
canonical `objectKey` string and an explicit `prevHash` (`string | null`,
`null` only for `root_identity_pop` and first version/epoch entries as defined
below) so monitors, auditable maps, and future Option B witnesses can track
per-object lineage deterministically:

| `leafKind` (`v1`) | Canonical `objectKey` | `prevHash` rule | Additional committed fields (IDs, counters, hashes only) |
| --- | --- | --- | --- |
| `root_identity_pop` | `user:<userId>` | Always `null` (immutable root identity) | `userId`, `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, `identityBundleFingerprint`, `statementHash` |
| `user_device_state_head` | `device-chain:<userId>` | `null` at `version == 1`; prior `stateHash` otherwise | `userId`, `version`, `stateHash`, `keyEpoch`, `userEncryptionKeyFingerprint` |
| `principal_policy_head` | `principal:<principalType>:<principalId>` | `null` at `policyVersion == 1`; prior `stateHash` otherwise | `principalType`, `principalId`, `policyVersion`, `keyEpoch`, `stateHash`, `keyFingerprint` |
| `access_manifest_head` | `manifest:<objectKind>:<organizationId>:<objectId>` | `null` at `epoch == 1`; prior `manifestHash` otherwise | `objectKind`, `objectId`, `organizationId`, `epoch`, `manifestHash` |
| `document_content_key_bundle` | `dek:<organizationId>:<documentId>` | `null` at `contentKeyEpoch == 1`; prior `bundleHash` otherwise | `documentId`, `organizationId`, `contentKeyEpoch`, `bundleHash`, `linkSetManifestHash`, `contentKeyCommitment` |
| `purge_proof` | `manifest:<objectKind>:<organizationId>:<objectId>` *(terminal entry on the object's manifest key)* | Non-null last committed `manifestHash` (`terminalManifestHash`) of the purged container or document | `objectKind` (`"container" \| "document"`), `objectId`, `organizationId`, `eventHash` |
| `document_content_head` *(reserved for `#4643` Phase 5)* | `content:<organizationId>:<documentId>` | `null` on first logged head; prior `writeHeaderHash` otherwise | `documentId`, `organizationId`, `sequence`, `writeHeaderHash`, `committedVersionVectorHash` |

Sharing `manifest:<objectKind>:<organizationId>:<objectId>` between
`access_manifest_head` and `purge_proof` makes `purge_proof` a terminal entry
on the object's own lineage: per-`objectKey` continuity checks verify
`purge_proof.prevHash == terminalManifestHash` against the immediately
preceding `access_manifest_head`, monitors and Option A+/B maps reject any
subsequent leaf for that `objectKey` after a `purge_proof`, and a single
Option A+/B verifiable-map lookup on `manifest:...` directly proves whether
the object is live or terminally purged.

### Root Identity Proof Of Possession

`users` currently stores raw root public keys without a root self-signature.
Gate 2 adds a root-signed identity proof-of-possession statement
(`root_identity_pop`, consistent with the root-signed genesis
`UserDeviceState`), served by `GET /auth/user-identity/:userId` and logged on
registration so root-identity leaves prove key possession rather than logging
unauthenticated raw keys.

### Sharding, Privacy, And Post-Purge Retention

- **Access model for feeds (privacy vs. completeness tradeoff):**
  - **Public / hash-only surface:** on the shared global `logId`, checkpoints
    and opaque 32-byte Merkle tiles (`tlog-tiles` interior and leaf hashes)
    expose zero tenant IDs, object IDs, or leaf preimages. Because every leaf
    preimage carries 256-bit high-entropy hashes (`stateHash`, `manifestHash`,
    `statementHash`, `bundleHash`, or `eventHash`), opaque leaf hashes cannot
    be brute-forced by parties who do not already hold the underlying signed
    state.
  - **Per-org shard metadata tradeoff:** if an organization later opts into a
    dedicated per-org `logId` shard, its shard identifier is an opaque random
    token (`transparency.tearleads.com/v1/<tier>/shards/<opaqueShardId>`)
    distributed only inside that organization's signed state rather than
    embedded globally in unrelated clients. Submitting a shard to public C2SP
    witnesses still reveals that shard's existence and aggregate mutation
    count (`treeSize`) to those witnesses; Option B private org-operated
    witnesses avoid even that exposure by witnessing privately without public
    checkpoint publication.
  - **Authorized scoped entries feed:** leaf preimages
    (`GET /transparency/logs/:logId/entries`) are **never** served publicly
    across tenants. Authenticated callers receive only leaf preimages for
    organizations and user identities they are authorized to read; unrelated
    tenants' tree positions stay opaque 32-byte hashes resolved through
    standard tiles and audit paths.
  - **Completeness boundary:** on a shared multi-tenant `logId`, because the
    server decides which indices belong to a caller's scope, passive monitor
    completeness depends on honest server scoping; any leaf index surfaced by
    an organization's clients via gossip or proof export that is missing from
    the scoped feed proves server omission. Organizations requiring
    unconditional monitor completeness for org-scoped state move to a
    dedicated per-org `logId` shard where their monitor reads every leaf
    `0..treeSize` and recomputes the witnessed `logRoot`.
- **Per-log sharding and authoritative scope-to-`logId` binding:** all tables,
  checkpoints, and proof envelopes key on `logId`. Clients enforce a strict
  deterministic mapping from `(leafKind, organizationId)` to a single
  authoritative `logId`:
  - Under initial Option A, one global log per tier
    (`transparency.tearleads.com/v1/<tier>`) is the sole authoritative `logId`
    for all leaf kinds.
  - When an organization shards onto a dedicated per-org `logId` (bound in the
    organization's signed policy/shard cutover record, with a cutover point
    after which org writes move exclusively to the shard), org-scoped leaves
    (`principal_policy_head`, `access_manifest_head`,
    `document_content_key_bundle`, `purge_proof`, `document_content_head`) are
    accepted **only** from that org's authoritative `logId`, while global user
    identity leaves (`root_identity_pop`, `user_device_state_head`) are
    accepted **only** from the tier's global identity `logId`. Clients refuse
    any leaf presented from a non-authoritative `logId` (preventing a
    malicious server from hiding a conflicting org leaf in the still-accepted
    global log).
  - Planned key rotations and disaster-recovery `.r2` epochs follow the same
    single-authoritative-`logId` rule with an explicit cutover boundary: once
    cut over, live reads and new writes for that scope are accepted only from
    the new `logId`, never concurrently from both old and new logs.
- **Content heads deferred to `#4643` Phase 5:** `document_content_head` is
  reserved in the leaf schema so Gate 2 does not add high-frequency document
  edit volume or contention to the global keying log.
- **Append-only post-purge retention and billing organization purge:** an
  append-only log cannot delete historical entries. Client-signed
  `container.delete` and `document.purge` events emit terminal `purge_proof`
  leaves citing their signed `eventHash` and non-null `terminalManifestHash`,
  while all earlier leaves for those objects remain in the log (no cleartext
  names or content ever enter a leaf). Server-initiated billing organization
  purge (`organizationPurge` in
  [`catalog.ts`](../../packages/api/src/jobs/catalog.ts)) has no client-signed
  `AccessEvent`; it removes live rows, wrapped keys, and ciphertexts without
  synthesizing an unsigned `purge_proof` leaf, leaving the organization's
  prior historical leaves intact in the append-only log.

## Forward-Compatible Checkpoint, Cosignatures, And Proof Envelope

### Checkpoint Format (C2SP `tlog-checkpoint` + Dual Signatures)

The canonical checkpoint note body follows C2SP `tlog-checkpoint` using a
schema-less URL origin:

```text
transparency.tearleads.com/v1/prod
1024
<base64(32-byte RFC 6962 logRoot)>
[map-root <64-hex>  <-- omitted under Option A; present under Option A+/B]
```

- **Authoritative log signature (ML-DSA-87):** the log signs the canonical
  checkpoint note together with `issuedAt` and `logKeyFingerprint` under
  domain `tearleads.keying.transparency-checkpoint-signing`. Tearleads clients
  always verify and require this post-quantum signature.
- **Witness-interoperability note signature (C2SP `signed-note` Ed25519):**
  the log additionally signs the exact C2SP note body above with a paired
  Ed25519 log note key (`TRANSPARENCY_LOG_C2SP_SIGNING_KEY`) in standard C2SP
  `signed-note` wire format solely so stock external C2SP `tlog-witness`
  servers authenticate the checkpoint without custom witness software. Clients
  never accept the Ed25519 note signature in place of the ML-DSA-87 log
  signature.
- **Witness cosignatures (`ed25519-cosignature-v1` and Option B
  `tearleads-ml-dsa-87`):** each stock external hash-only C2SP witness signs
  the exact C2SP `cosignature/v1` message with Ed25519:

```text
cosignature/v1
time <unix-seconds>
<exact checkpoint note body above>
```

Because `time <unix-seconds>` is inside the witness-signed bytes, a malicious
server cannot rewrite or forge a witness timestamp, and any future `map-root`
extension line is covered verbatim by the same cosignature. Option B
organization-operated `tearleads-witness` instances sign the same timestamped
note payload using Tearleads' NIST L5 domain-separated ML-DSA-87 cosignature
variant (`tearleads-ml-dsa-87`). JSON responses carry structured fields
(`version: 1`, `logId`, `treeSize`, `logRoot`, `mapRoot: null | <64-hex>`,
`issuedAt`, `logKeyFingerprint`, `signature`, `c2spNoteSignature`,
`witnessCosignatures[]` with explicit `algorithm: "ed25519-cosignature-v1" |
"tearleads-ml-dsa-87"`) alongside deterministic note reconstruction in
`tearleads-core`.

### Unified Multi-Log Gate 3 Proof Envelope

Every response path that seeds trusted identity, device-chain, principal
policy, container/document writer projection, mutation acknowledgement, sync
state, or purge proof carries one deduplicated `transparencyProof` envelope
keyed by `logId` (`logs: LogProofBundle[]`, initially one bundle for the
global log, and multiple bundles without client schema churn whenever a
response spans a global identity log and one or more per-organization shards).
Clients send `knownCheckpoints` keyed by `logId` (both `seenTreeSize` and
`witnessedTreeSize`). Each `LogProofBundle` contains:

- `logId`: must match the single authoritative `logId` for every leaf included
  in the bundle under the pinned scope-to-`logId` routing rules.
- `currentCheckpoint`: log-signed checkpoint covering all returned leaves from
  this `logId`.
- `witnessedCheckpoint`: latest witness-cosigned checkpoint for this `logId`
  plus `witnessConsistencyProof` proving `currentCheckpoint` extends
  `witnessedCheckpoint`.
- `clientConsistencyProof`: **mandatory** whenever the client sent a pinned
  `requestSeenPin.treeSize > 0` for this `logId`, proving `currentCheckpoint`
  extends `requestSeenPin`. When
  `witnessedCheckpoint.treeSize >= requestWitnessPin.treeSize` and
  `requestWitnessPin.treeSize > 0`, the bundle also includes
  `clientWitnessConsistencyProof` proving `witnessedCheckpoint` extends
  `requestWitnessPin` (empty when equal-size), and when
  `witnessedCheckpoint.treeSize >= requestSeenPin.treeSize` and
  `witnessedCheckpoint.treeSize < currentCheckpoint.treeSize`, proves
  `witnessedCheckpoint` extends `requestSeenPin`.
- **Concurrent in-flight requests and atomic dual-pin CAS:** each request
  captures `(requestSeenPin, requestWitnessPin)` for each `logId` when issued.
  Two checkpoints at the same `treeSize` match only when **both** `logRoot`
  and `mapRoot` are identical; a mismatch on either `logRoot` or `mapRoot` is
  **proven equivocation** (fail closed + security incident).
  - If `currentCheckpoint.treeSize < requestSeenPin.treeSize` or
    `witnessedCheckpoint.treeSize < requestWitnessPin.treeSize`, the response
    fails closed immediately as proven rollback and records a security
    incident.
  - Before publishing response data or updating the durable pins
    `(durableSeenPin, durableWitnessPin)` in one atomic SQLite transaction per
    `logId`, the client compares the durable pins against the request pins:
    - If both durable pins still equal `(requestSeenPin, requestWitnessPin)`,
      the verified request proofs bind directly and the transaction
      CAS-advances `durableSeenPin` to `currentCheckpoint` and
      `durableWitnessPin` to `witnessedCheckpoint` (updating cosignatures in
      place on equal `treeSize` with matching `logRoot` and `mapRoot` when
      quiet-log timestamps are fresher).
    - If a concurrent request advanced either durable pin while this request
      was in flight, the client never overwrites a pin or accepts data solely
      from `requestPin -> response`: for each pin whose durable `treeSize`
      differs from the response's `treeSize` (whether strictly smaller **or**
      strictly larger), the client fetches and verifies a consistency proof
      between `min(response, durablePin)` and `max(response, durablePin)` (or
      retries the read pinned to the latest durable pins), and on equal
      `treeSize` checks exact `(logRoot, mapRoot)` equality before
      CAS-advancing. A security incident is recorded only when consistency
      fails, `(logRoot, mapRoot)` conflicts at equal `treeSize`, or a server
      responds behind the request's own pins.
- `inclusions`: deduplicated RFC 9162 inclusion proofs keyed by `leafHash`
  (one per signed head from this `logId` returned in the response).

## Batched Sequencing, Witnessing, Freshness, And Infrastructure

1. **Lock-free business transactions + short-held batch sequencer (existing
   PlanetScale Postgres):** authoritative write transactions (such as
   registration, which runs on the order of a thousand queries; see
   [`wrangler.jsonc`](../../packages/api/wrangler.jsonc)) never hold a global
   log lock. Instead, the business transaction atomically inserts its
   validated leaf preimages into `transparency_log_pending_leaves` with a
   monotonic `pending_seq` (preserving exact causal write order because each
   object's authoritative writes already serialize on its head row). Once the
   business transaction commits, the write path invokes a lightweight
   sequencer in a tiny separate transaction that acquires a per-`log_id` lock
   for milliseconds to drain pending leaves in strict `pending_seq` order
   (validating per-`objectKey` `prevHash` lineage before assigning dense
   `leaf_index`es), writes logarithmic Merkle tile updates and
   `(log_id, object_key, leaf_index)` index rows, and **commits and releases
   the DB lock before ML-DSA-87 and C2SP note signing**. The Worker then signs
   the immutable `(logId, treeSize, logRoot)` checkpoint using
   `TRANSPARENCY_LOG_SIGNING_KEY` and `TRANSPARENCY_LOG_C2SP_SIGNING_KEY` and
   persists it with a monotonic guard
   (`WHERE signed_tree_size < $new_tree_size`) so a slower concurrent signer
   can never regress `signed_tree_size`.
2. **Crash recovery and read-your-writes consistency:**
   - **Unsigned committed tree sizes:** if a Worker crashes after the
     sequencer commits `tree_size` but before storing the signed checkpoint,
     no pending row remains. Both the next sequencer run and the scheduled
     sweep therefore check `sequenced_tree_size > signed_tree_size` for every
     `log_id` and sign + persist the missing checkpoint monotonically.
   - **Reads racing an in-flight write:** if a concurrent read hits the narrow
     window between a business transaction commit and sequencing (so a served
     head still has a pending row or an unsigned tree size), the read path
     drains/sequences any pending leaves and ensures the latest tree size is
     signed before assembling `transparencyProof`, guaranteeing every Gate 3
     response carries a valid inclusion proof for the exact heads returned.
3. **Independent witnessing schedule (existing API Worker):** rather than
   running behind sequential billing and organization-purge steps in
   [`catalog.ts`](../../packages/api/src/jobs/catalog.ts), witnessing runs on
   its own isolated Cron Trigger (e.g. every 2 minutes) or independent
   scheduled handler. Realistic target witness lag is **2–5 minutes** under
   normal operation (not ≤ 60 s).
4. **Quiet logs stay fresh:** on every witness cycle, even when `treeSize` has
   not advanced, the witness job re-submits the current checkpoint for a fresh
   timestamped `cosignature/v1` (RFC 9162 accepts identical-size,
   identical-root consistency with an empty proof in
   [`verify.rs`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs)).
   Idle tiers and quiet per-org shards therefore never stall on stale
   timestamps.
5. **Quorum, Byzantine fault bound, timestamp freshness, and outage policy:**
   - Quorum rule: to prevent `f` malicious/colluding witnesses from signing
     both sides of a fork while tolerating unavailable witnesses, any two
     quorums of size `M` out of `N` must intersect in at least `f + 1`
     witnesses (`2M - N > f`).
   - Configured quorums in the `tearleads-core` trust manifest: `1-of-1` in
     staging; **`3-of-4` in production**. For fork safety, any two quorums of
     3 intersect in at least 2 witnesses, tolerating `f = 1` malicious or
     colluding witness. For liveness, production tolerates at most `1`
     unavailable or withholding witness in total (if one witness is offline
     and a second withholds signatures, only 2 signatures remain and online
     reads enter degraded mode and then fail closed after `MAX_CHECKPOINT_AGE`).
     A `2-of-3` quorum would tolerate `f = 0` malicious witnesses and is not
     used for production.
   - **Per-cosignature timestamp validation:** checkpoint freshness never uses
     a single newest timestamp (which one malicious witness could forge). A
     checkpoint is fresh within a bound `B` only when **at least `M` distinct
     pinned witnesses** each provide a verified cosignature whose timestamp
     satisfies `now - ts <= B` and `ts <= now + MAX_CLOCK_SKEW` (`5 minutes`).
   - Within `MAX_WITNESS_LAG` (`15 minutes`): normal verified operation.
   - Between `MAX_WITNESS_LAG` (`15 minutes`) and `MAX_CHECKPOINT_AGE`
     (`24 hours`): online writes keep appending with log-signed checkpoints,
     and both existing pinned reads and cold-start reads proceed (bounded by
     the 24-hour witnessed-checkpoint age cap) while clients surface a
     degraded-freshness warning.
   - Beyond `MAX_CHECKPOINT_AGE` (`24 hours`): all online key-seeding reads
     (both pinned and cold-start) fail closed (preventing indefinite freeze
     attacks by an adversary isolating a client from witnesses); offline reads
     continue uninterrupted against already-pinned local checkpoints and
     locally verified attribution ledgers.
6. **Greenfield cutover, genesis snapshot, and `prevHash` import rule:**
   Tearleads cuts over under greenfield reset (clean environment rebuild so
   every account signs its own `root_identity_pop` at registration; the server
   never synthesizes unsigned `root_identity_pop` leaves). Whenever a fresh
   `logId` is initialized over retained live data (for example disaster
   recovery or an in-place staging upgrade after clients backfill signed
   `root_identity_pop` statements), the witnessed genesis snapshot imports
   only retained live heads (`root_identity_pop`, `user_device_state_head`,
   `principal_policy_head`, `access_manifest_head`, and
   `document_content_key_bundle`). Existing `purged_object_reservations` rows
   carry no `eventHash` or `terminalManifestHash` and are not imported as
   unsigned `purge_proof` leaves; they remain enforced by the API reservation
   table while new client-signed `container.delete` and `document.purge`
   events emit `purge_proof` leaves. Each genesis-imported head past
   version/epoch 1 keeps its real cryptographic predecessor hash in `prevHash`
   (which predates the log). Monitors and Option B witnesses treat the first
   non-terminal leaf for each `objectKey` in a `logId` as that log's genesis
   anchor and enforce exact `prevHash` continuity to the prior logged leaf for
   every subsequent entry of that `objectKey`.

## Log-Key Lifecycle And Disaster Recovery

- **Trust-manifest pinning of `logId`, scope mapping, and keys:** clients
  embed a versioned trust manifest in `tearleads-core` pinning the exact
  accepted global `logId`, its ML-DSA-87 `logKeyFingerprint`, its scope
  cutover boundaries, and the pinned witness public keys and quorum threshold.
  Clients **never** accept an unknown or server-supplied `logId` unilaterally
  from an API response.
- **Planned rotation and compromise:** planned log-key rotation ships a
  trust-manifest update authorizing a new `logId` epoch with a clean cutover
  boundary before the old key sunsets; compromised log keys are revoked via
  emergency client trust-manifest update and a fresh `logId`.
- **Legitimate database restore:** restoring Postgres from an older backup
  shrinks the tree, which witnesses and clients will rightly refuse as
  rollback/equivocation for the old `logId`. Disaster recovery therefore
  provisions a fresh `logId` (for example
  `transparency.tearleads.com/v1/prod/r2`) with a new witnessed genesis
  snapshot (under the genesis-import `prevHash` rule above) authorized via a
  shipped trust-manifest update and explicit client recovery UX rather than
  attempting to rewind an existing `logId`.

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
- **`tearleads-engine`:** enforces scope-to-`logId` binding, proof, witness
  quorum, freshness, and mandatory atomic dual-pin CAS consistency
  verification before key unwrap, decryption, recipient wrapping, mutation
  publication, or retained-cache publication.
- **Attribution alignment (`#4643`):**
  - Phase 1's local `document_verified_attribution` ledger in `tearleads-client`
    reserves nullable `transparency_log_id`, `transparency_tree_size`, and
    `transparency_leaf_index` columns so Gate 3 binds verified attribution to
    witnessed checkpoints with zero schema churn.
  - Phase 2's device-level attribution and `PeerClaim` verification inherit
    witnessed `UserDeviceState` and `root_identity_pop` protection from Gate 3.
  - Phase 5's offline `.tlproof` provenance bundles require inclusion in a
    witnessed checkpoint (closing unwitnessed-suffix risk for exported proofs)
    and embed verified inclusion/consistency proofs and C2SP cosignatures
    directly.

## Upgrade Path: Option A To Option A+ And Option B

1. **Option A+ (Auditable verifiable map):** the API maintains a per-object
   verifiable map derived from the Option A log and publishes `map-root` as a
   C2SP checkpoint extension line. External hash-only witnesses remain
   metadata-blind and cosign `map-root` verbatim, but they do **not** validate
   that `map-root` matches the log or prevent a malicious server from
   publishing an invalid `map-root` at a newer `treeSize`; authorized clients
   and org monitors audit that every `map-root` matches deterministic replay
   of the log.
2. **Option B (Organization-operated semantic witnesses):** high-assurance
   organizations can run a standalone Rust `tearleads-witness` binary built on
   `tearleads-core` over their own `logId` shard, signing `map-root` with
   Tearleads' NIST L5 **ML-DSA-87** cosignature variant (eliminating the
   Option A classical Ed25519 external-witness exception for that
   organization's org-scoped leaves). Because validating policy, manifest, and
   device transitions requires the full signed artifacts (not only leaf
   hashes), the organization's witness subscribes to its authorized org
   artifact feed and retains a witness-side mirror of signed artifacts
   (capturing signed states before any live purge removes rows) to validate
   transitions before cosigning `map-root`. For org-scoped leaves on that
   shard, this closes inline cold-start currentness, org-scoped passive
   monitor completeness, and the colluding-revoked-admin residual without
   exposing organization graph metadata to third-party operators; global
   cross-organization user identity leaves (`root_identity_pop`,
   `user_device_state_head`) remain on the tier's global identity `logId`.
