# Keying Design: Transparency Architecture ADR

Part of the [keying design](../keying-design.md).

**Status: accepted**
([#3771](https://github.com/a2f0/tearleads/issues/3771),
[#4643](https://github.com/a2f0/tearleads/issues/4643)). This record locks Gate
1 of Security Part C and Phase 0 of the Rust-first attribution and provenance
roadmap before schema or route changes begin.

## Decision

Tearleads adopts **Option A** — an append-only RFC 9162 transparency log with
metadata-blind hash-only witnessed checkpoints and optional cross-device
checkpoint gossip — designed from day one to be **forward-compatible** with an
auditable verifiable map (**Option A+**) and optional organization-operated
semantic witnesses (**Option B**).

Key design commitments:

- **Rust is the sole client and verification home** (resolving `#3771` Gate 1
  client-engine alignment): leaf framing, checkpoint/witness verification, and
  inclusion/consistency checks live in `tearleads-core`, durable
  `logId`-keyed checkpoints live in `tearleads-client`, and unified Gate 3
  proof-envelope enforcement lives in `tearleads-engine`. No parallel
  TypeScript verifier stack is added.
- **Zero new Tearleads infrastructure for Option A:** the transactional log,
  dense leaf sequence, Merkle tiles, and object-key index live in the existing
  PlanetScale Postgres database; proof generation and monitor feeds run in the
  existing API Cloudflare Worker via `tearleads-wasm`; and asynchronous
  external C2SP hash-only witnessing runs from the existing one-minute API
  Cron Trigger.
- **Forward-compatible wire and storage contracts:** the version-1 combined
  checkpoint reserves `mapRoot: string | null` (`null` under Option A), keys
  every checkpoint and storage table by `logId` for future per-organization
  sharding, and stores canonical replayable leaves so a verifiable map or an
  organization-operated Rust semantic witness can be rebuilt deterministically
  from leaf `0`.
- **Greenfield with no compatibility shims:** cutover commits a witnessed
  genesis snapshot over retained live heads without legacy dual-format paths.

## Guarantees And Non-Overclaiming Boundaries

Per the non-overclaiming constraint carried from `#1555`, `#2186`, and `#3771`,
Option A narrows its claims strictly to what an append-only hash-witnessed log
proves:

| Property | Option A status | Notes |
| --- | --- | --- |
| Global split-view detection | **Closed** | External hash-only witnesses refuse to cosign forked trees for the same `logId` |
| Server database or backup rollback | **Closed** | Witnesses reject shrunk or forked tree heads even against a brand-new client |
| Log truncation | **Closed** | RFC 9162 consistency proofs bind every newer witnessed head to earlier pinned heads |
| Authenticated witnessed timestamps | **Closed** | Witness cosignatures bound inclusion time independently of unsigned server `createdAt` |
| Auditable monitor trail | **Closed** | Independent monitors scan the append-only feed and detect conflicting forks after the fact |
| Inline cold-start single-object currentness | **Open (Option B)** | An inclusion proof proves a state was logged at time `T`, not that no newer state followed it |
| Colluding revoked admin + compromised server | **Open inline (Option B)** | Auditable via monitors, not prevented inline ([No Bricked Device](../../formal/tla/container-keying/NoBrickedDevice.md#boundary)) |
| Unanchored first-contact key substitution | **Open** | Requires out-of-band [identity links](../developer/client-sdk/trusted-user-identity.md#identity-links) or anchored vouching |
| Server availability and withholding | **Open** | Clients fail closed; withholding remains an availability failure ([boundaries](../security-guarantees/boundaries.md#availability-is-out-of-scope)) |

## Canonical Leaf Framing And Logged Scope

Every leaf hashes through the domain-separated canonical frame
`tearleads.keying.transparency-leaf` in Rust
([`frame.rs`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs))
and enters the Lean-verified RFC 9162 Merkle tree
([`verify.rs`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs),
[`Theorems.lean`](../../formal/lean/Tearleads/Transparency/Theorems.lean)).
Every leaf carries a canonical `(leafKind, objectKey)` and predecessor hash so
monitors, auditable maps, and future Option B semantic witnesses can replay
transitions deterministically from leaf `0`:

| `leafKind` (`v1`) | Authoritative write boundary | Committed fields (hashes and IDs only; no cleartext) |
| --- | --- | --- |
| `root_identity_pop` | Registration & root identity statement | `userId`, `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, `identityBundleFingerprint`, `statementHash` |
| `user_device_state_head` | `UserDeviceState` chain commit | `userId`, `version`, `stateHash`, `prevStateHash`, `keyEpoch`, `userEncryptionKeyFingerprint` |
| `principal_policy_head` | Org / `Admins` / `Members` / group policy commit | `principalType`, `principalId`, `policyVersion`, `keyEpoch`, `stateHash`, `prevStateHash`, `keyFingerprint` |
| `access_manifest_head` | Container & document access manifest commit | `objectKind`, `objectId`, `organizationId`, `epoch`, `manifestHash`, `prevManifestHash` |
| `document_content_key_bundle` | Document DEK epoch open | `documentId`, `organizationId`, `contentKeyEpoch`, `bundleHash`, `linkSetManifestHash`, `contentKeyCommitment` |
| `purge_proof` | Terminal `container.delete` / `document.purge` | `objectKind`, `objectId`, `organizationId`, `eventHash`, `terminalManifestHash` |
| `document_content_head` *(reserved for `#4643` Phase 5)* | Document update commit (optional / per-org shard) | `documentId`, `organizationId`, `sequence`, `writeHeaderHash`, `committedVersionVectorHash` |

### Root Identity Proof Of Possession

`users` currently stores raw root public keys without a root self-signature.
Gate 2 unifies root identity representation with a root-signed identity
proof-of-possession statement (`root_identity_pop`, consistent with the
root-signed genesis `UserDeviceState`), served by `GET /auth/user-identity/:userId`
and logged on registration so root-identity leaves prove key possession rather
than logging unauthenticated raw keys.

### Sharding And Privacy

- All tables, checkpoints, and proofs key on `logId` (initially one global log
  per tier, e.g. `tearleads.transparency.v1.prod`).
- Leaves contain only canonical IDs, counters/epochs, and SHA-256 digests —
  never cleartext folder names, document contents, or contact PII.
- Keeping `document_content_head` reserved behind an explicit Phase 5 / per-org
  policy prevents high-frequency editing volume from leaking into a global log
  or adding contention to Gate 2 keying writes.
- Terminal purges remain clean: deleted payloads and live rows are removed
  normally while the log retains only the `purge_proof` commitment hash.

## Forward-Compatible Combined Checkpoint And Proof Envelope

### Combined Checkpoint (`v1`)

```json
{
  "version": 1,
  "logId": "tearleads.transparency.v1.prod",
  "treeSize": 1024,
  "logRoot": "<64-hex sha256>",
  "mapRoot": null,
  "issuedAt": "2026-12-28T18:30:00.000Z",
  "logKeyFingerprint": "<64-hex sha256>",
  "signature": "<base64 ML-DSA-87 over tearleads.keying.transparency-checkpoint-signing>"
}
```

- `mapRoot` is always `null` under Option A and carries the 64-hex verifiable
  map root under Option A+ or Option B.
- `witnessCosignatures` travel beside the checkpoint as an array of C2SP-style
  hash-only cosignatures (`witnessId`, `witnessKeyFingerprint`, `timestamp`,
  `signature`) over the canonical checkpoint note (`logId`, `treeSize`,
  `logRoot`, `mapRoot`).

### Unified Gate 3 Proof Envelope

Every response path that seeds trusted identity, device-chain, principal
policy, container/document writer projection, mutation acknowledgement, sync
state, or purge proof carries one deduplicated `transparencyProof` envelope:

- `currentCheckpoint`: synchronous log-signed checkpoint covering all returned
  leaves.
- `witnessedCheckpoint`: latest witness-cosigned checkpoint (≤ 60 s lag under
  normal operation) plus `witnessConsistencyProof` proving `currentCheckpoint`
  extends `witnessedCheckpoint`.
- `clientConsistencyProof`: optional RFC 9162 consistency proof from the
  caller's declared `knownTreeSize` (supplied via request header/parameter) to
  `currentCheckpoint`.
- `inclusions`: deduplicated inclusion proofs keyed by `leafHash` (one per
  signed head returned in the response).

## Publication, Witnessing, Freshness, And Infrastructure

1. **Transactional append (existing PlanetScale Postgres):** each authoritative
   write transaction assigns a dense `leaf_index` per `log_id`, inserts the
   canonical leaf row, updates logarithmic Merkle tile/node rows (and an
   `(log_id, object_kind, object_id, leaf_index)` index for proof lookup and
   future map projection), and commits the new checkpoint atomically with the
   mutation. Signing stays at the service/workflow boundary using the Worker
   secret `TRANSPARENCY_LOG_SIGNING_KEY` — private key material is never passed
   into low-level storage helpers.
2. **Monitor feed (existing API Worker):** read-only public/authenticated
   endpoints expose the latest checkpoint, paged dense entries
   (`GET /transparency/logs/:logId/entries`), and Merkle tiles so independent
   monitors and org auditors can verify the full log.
3. **Asynchronous hash-only witnessing (existing one-minute Cron Trigger):** the
   API's existing `* * * * *` cron
   ([`wrangler.jsonc`](../../packages/api/wrangler.jsonc)) submits the latest
   checkpoint and consistency proof to pinned external C2SP-compatible
   hash-only witnesses and stores returned cosignatures.
   - Authoritative writes never block on external witness RTT or witness
     outages.
   - Clients check witness quorum and checkpoint freshness (`issuedAt` and
     witness `timestamp` bounded against local clock skew); stale/frozen
     witnessed checkpoints fail closed for online key-seeding reads while
     offline reads continue against locally pinned checkpoints and locally
     verified attribution ledgers.
4. **Cutover:** greenfield cutover builds a witnessed genesis snapshot covering
   live retained heads and purge reservations with no compatibility shims.

## Client Verification And Attribution Integration (`#4643`)

- **`tearleads-core`:** owns canonical leaf hashing, checkpoint/witness
  verification, and Lean-verified RFC 9162 inclusion/consistency verification
  (compiled into `tearleads-wasm`, `tearleads-engine-wasm`, `tearleads-native`,
  and `tearleads-cli`).
- **`tearleads-client`:** persists durable `logId`-keyed combined checkpoints
  in SQLite integrated into the backup security-anchor merge contract
  ([`anchors.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors.rs))
  and `.tbu` v19 backup/restore lifecycles.
- **`tearleads-engine`:** enforces proof, witness, freshness, and consistency
  verification atomically before key unwrap, decryption, recipient wrapping,
  mutation publication, or retained-cache publication.
- **Attribution alignment (`#4643`):**
  - Phase 1's local `document_verified_attribution` ledger in `tearleads-client`
    reserves nullable `transparency_log_id`, `transparency_tree_size`, and
    `transparency_leaf_index` columns so Gate 3 binds verified attribution to
    witnessed checkpoints with zero schema churn.
  - Phase 2's device-level attribution and `PeerClaim` verification inherit
    witnessed `UserDeviceState` and `root_identity_pop` protection from Gate 3.
  - Phase 5's offline `.tlproof` provenance bundles embed the verified Gate 3
    inclusion/consistency proofs and witnessed checkpoints directly.

## Upgrade Path: Option A To Option A+ And Option B

1. **Option A+ (Auditable verifiable map):** the API maintains a per-object
   verifiable map derived from the Option A log and publishes `mapRoot` in the
   existing `v1` combined checkpoint. External hash-only witnesses remain
   metadata-blind, while authorized clients and org monitors audit that
   `mapRoot` matches the append-only log and detect fraudulent map state
   permanently.
2. **Option B (Organization-operated semantic witnesses):** high-assurance
   organizations can run a standalone Rust `tearleads-witness` binary built on
   `tearleads-core` over their own `logId` shard, validating Tearleads policy,
   manifest, and device-chain transitions before cosigning `mapRoot`. This
   closes inline cold-start currentness and the colluding-revoked-admin
   residual without exposing organization graph metadata to third-party
   operators.
