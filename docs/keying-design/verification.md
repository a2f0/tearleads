# Keying Design: Verification

Part of the [keying design](../keying-design.md).

## Transparency And Checkpointing

Signed manifests prevent unauthorized mutation but do not alone prove
latest-state freshness. Alongside local monotonic checkpoints, Gate 1–3 of the
[transparency architecture ADR](./transparency-adr.md)
([#3771](https://github.com/a2f0/tearleads/issues/3771)) are implemented in
Rust, verified in witnessed live-API parity and `tearleads-sim`, and wired
across `@tearleads/client-sdk`, web, Electrobun, and Capacitor hosts; when a
deployment supplies its tier trust manifest (staging/production manifest
publication and external witness rollout remain pending), proof verification is
mandatory and fails closed across online sync, auth, and admin
routes.

Minimum:

- clients durably [pin](../glossary/principals.md#identity-pin) each first-seen
  complete identity bundle;
- clients persist highest-seen principal policy version/hash per principal;
- clients persist highest-seen access manifest epoch/hash per object;
- clients refuse to move backwards without explicit recovery UX.

Production uses an exact durable identity pin (with provenance) plus two
checkpoints:

- [`PrincipalPolicyCheckpoint`](../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts):
 `principalType`, `principalId`, `version`, `stateHash`.
- [`AccessManifestCheckpoint`](../../packages/crypto/src/keying/access/accessManifestTypes.ts):
 `objectKind`, `organizationId`, `objectId`, `epoch`, `manifestHash`.

Verifier rules are fail-closed:

- lower version/epoch than the local checkpoint is rollback;
- same version/epoch with a different hash is equivocation;
- higher version/epoch is accepted only when the returned signed chain or
 predecessor proof extends the local checkpoint;
- a container is compared with its checkpoint before any of its keys is opened,
 wrapped or rotated, not when the server's answer to the write is stored;
- a user's device chain and a group's policy are compared right before a key is
 wrapped for them, and a policy right before the next one is signed.

Transparency architecture (Gate 1–3 implemented per
[#3771](https://github.com/a2f0/tearleads/issues/3771); see
[transparency-adr.md](./transparency-adr.md)):

- append root identity proofs of possession, user device-state heads, principal
  policy heads, object manifest heads, document content-key bundles, attachment
  binding events, and client-signed purge proofs to an append-only RFC 9162
  Merkle log;
- return deduplicated inclusion, witness consistency, and client consistency
  proofs with API responses;
- verify pinned external witness cosignatures and let clients optionally gossip
  checkpoints across devices.

The shared verifier provides RFC 6962 inclusion and consistency verification
over tree checkpoints, canonical `v1` leaf encoding (`root_identity_pop`,
`user_device_state_head`, `principal_policy_head`, `access_manifest_head`,
`document_content_key_bundle`, `attachment_binding_event`, `purge_proof`, and
reserved `document_content_head`), lineage validation, ML-DSA-87
`root_identity_pop` verification, C2SP `tlog-checkpoint` / dual-signature
verification, witness cosignature quorum and freshness checks, the bounded
`unwitnessed_checkpoints` queue, and versioned trust-manifest routing in
`tearleads-core`, paired with the Gate 2 API log pipeline and Gate 3 durable
`transparency_log_pins` (`.tbu` anchor merge) plus fail-closed `tearleads-engine`
enforcement (staging/production trust-manifest and external witness rollout
pending). Inclusion proofs bind a leaf to a checkpoint root; consistency proofs
bind a newer checkpoint to a previous pinned checkpoint. A first-contact client
with no pinned checkpoint, gossip peer, or witness can still be shown a
self-consistent split view.

Public blockchain anchoring is optional. It can timestamp an aggregate log root
and make server equivocation harder to hide, but it does not authorize object
grants, solve first-contact identity trust, or prevent withholding. If used,
anchor only aggregate tree roots, not object ids or metadata-bearing leaves.

## Client Verification API

The async verification entry points live in `@tearleads/crypto`, shared by the
API and the client SDK, while the canonical serialization, domain hashing, and
protocol verification rules run in Rust inside `@tearleads/core`
([`packages/core/crates/tearleads-core/src/keying/`](../../packages/core/crates/tearleads-core/src/keying/)).
`@tearleads/crypto` provides the TypeScript facade, discharges batched
signature-verification obligations, and streams oversize policy artifacts across
the core boundary (`StepPrincipalPolicy`). Each entry point returns
`KeyingVerificationResult<T>`: `{ ok: true, value: T }` or
`{ ok: false, error: KeyingVerificationError }`.

```text
verifyUserDeviceChain(input) -> UserDeviceChainProgress;
verifyPrincipalPolicyBundle(input) -> VerifiedPrincipalPolicy;
verifyAccessManifest(input) -> VerifiedAccessManifest;
verifyContainerKekState(input) -> VerifiedContainerKekState;
deriveDocumentKekTargets(input) -> VerifiedDocumentKekTargets;
deriveBlobKekTargets(input) -> VerifiedBlobKekTargets;
verifyWriteHeader(input) -> VerifiedWriteHeader;
verifyDocumentContentKeyBundle(input) -> VerifiedDocumentContentKeyBundle;
verifyTransparencyInclusionProof(input) -> TransparencyTreeCheckpoint;
verifyTransparencyConsistencyProof(input) -> TransparencyTreeCheckpoint;
```

The two standalone transparency verifiers work on tree checkpoints (log id,
size, root) rather than signed heads, so a client can check that a served
head extends its persisted checkpoint without an unrelated leaf or inclusion
proof. The Merkle engine underneath is the Rust core's
[`verify_inclusion`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs)
and
[`verify_consistency`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs),
which a [Lean model](../../formal/lean/README.md) proves complete and sound.
Gate 2's canonical `v1` leaf framing and ML-DSA-87 `root_identity_pop` verifier
live beside them in
[`leaf.rs`](../../packages/core/crates/tearleads-core/src/transparency/leaf.rs)
and
[`root_identity_pop.rs`](../../packages/core/crates/tearleads-core/src/transparency/root_identity_pop.rs).

These functions are deterministic and side-effect free. API routes use them
for validation, but the security guarantee comes from clients running the same
verification before encrypting or decrypting.

## Programmable Proof Obligations

Keying treats verifier functions as the executable security specification.
Each verifier returns a branded verified value, and later derivation functions
accept only those values, so unverified API JSON cannot flow into encryption
decisions by type accident.

Proof obligations:

- [`UserDeviceChainProgress`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts)
 proves that a user's device states form one chain, each signed by the pinned
 root identity or by a device that the state before it held active. It does not
 prove whose root identity was pinned; first-contact trust remains a deployment
 boundary.
- [`VerifiedPrincipalPolicy`](../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts)
 proves the group/org policy chain is signed, contiguous, projection-bound,
 payload-bound, and key-epoch-correct for any shrink transition.
- [`VerifiedAccessManifest`](../../packages/crypto/src/keying/access/accessManifestTypes.ts)
 proves the object graph transition was signed by a user/device authorized under
 the previous verified manifest.
- [`VerifiedContainerKekState`](../../packages/crypto/src/keying/containerKek/containerKekTypes.ts)
 proves each container KEK wrap is justified by the verified manifest, recipient
 key epoch, and parent KEK edge.
- [`VerifiedDocumentKekTargets`](../../packages/crypto/src/keying/containerKek/contentKeyTargetTypes.ts)
 and
 [`VerifiedBlobKekTargets`](../../packages/crypto/src/keying/containerKek/contentKeyTargetTypes.ts)
 prove the exact target set implied by the verified graph, not by an
 API-provided recipient list.
- [`VerifiedWriteHeader`](../../packages/crypto/src/keying/writeHeader/writeHeaderTypes.ts)
 proves encrypted content metadata commits to the object id, manifest hash,
 content key epoch, target hash, ciphertext hash, and writer identity; that the
 signer had write access under the committed manifest state; and that the
 ciphertext used a unique, domain-separated encryption record id, nonce, or
 subkey for the object/content-key epoch.
- [`VerifiedRootIdentityPop`](../../packages/core/crates/tearleads-core/src/transparency/root_identity_pop.rs)
 and the Rust RFC 6962 proof verifiers
 ([`rfc6962_verify_inclusion`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs),
 [`rfc6962_verify_consistency`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs))
 prove root-key possession, leaf inclusion in a checkpoint, and prefix
 consistency across pinned checkpoints (wired fail-closed across sync, auth,
 and admin routes when a tier trust manifest is active).

Two classes of guarantees follow:

- Impossible without key compromise or broken first-contact trust: forging a
 grant, adding a recipient target, swapping a recipient key, or authorizing a
 write target that was not signed by an authorized principal.
- Detectable under checkpoint/transparency assumptions: replaying an old valid
 state or showing split views to different clients.

Withholding data, refusing proofs, delaying publication, and returning no state
remain availability failures. Clients fail closed.

## API Attack Outcomes

| API behavior | outcome |
| --- | --- |
| Adds unauthorized object grant | Missing authorized signed access event; client refuses to encrypt. |
| Changes group/org projection rows | Signed policy projection/hash mismatch; fail closed. |
| Reuses principal key after membership shrink | Policy transition rejected by verifier. |
| Swaps recipient public key | Identity/principal key fingerprint mismatch; fail closed unless first-contact trust was never established. |
| Omits a linked container target | Derived target hash differs; write/read verification fails. |
| Drops blob targets for another active binding | Blob target derivation from signed bindings catches mismatch. |
| Replays older manifest | Local highest-seen checkpoint or transparency consistency proof rejects when client has seen newer state. |
| Shows split views | Detectable through transparency consistency/gossip/witnessing; otherwise still an availability/equivocation gap. |
| Withholds state or proofs | Availability failure; clients fail closed. |
