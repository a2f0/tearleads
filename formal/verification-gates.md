# Verification Gates

This page maps two [keying](../docs/keying-design.md) requirements to the
executable evidence that enforces them: no device is ever bricked by another
device's cache or write, and the keying verifiers refuse forged, rolled-back, or
spliced state while accepting its honest twin. The TLA+ checks, projections,
formal-map checks, and `test:protocol-conformance` suites run in
`bun run check:fast` and in [CI](../docs/developer/ci-merge-gate.md), where
`Lint` and `lint-static` set `CI_DEFER_PROTOCOL_MODELS=1` so the pure TLC
passes run in `Protocol models (...)`, `lint-static` runs `lint:formal-maps`
and `test:protocol-models`, and `Lint` runs projections and conformance tests.
`bun run check:protocol-proofs` is excluded from `check:fast` because of
the ~2.8 GB Lean toolchain and runs in CI's conditional `Lean proofs` job when
[`formal/lean/`](./lean/README.md) or its tooling changes (while the committed
vector fixtures replay in `Lint` for TypeScript and in `Rust and WASM core`
whenever [`packages/core/`](../packages/core/) or
[`formal/lean/vectors/`](./lean/vectors/) change for Rust).

## No-bricked-device model

The [NoBrickedDevice model and mapping](./tla/container-keying/NoBrickedDevice.md)
carries this requirement. One dependent/authority relation represents either a
descendant [container](../docs/glossary/access.md#container) citing an ancestor
or a [group policy](../docs/glossary/principals.md#principal-policy-state) citing
[Admins](../docs/glossary/principals.md#organization-admins-group). The implementation
traces exercise both interpretations and a container's historical group
membership.

| Requirement | Executable evidence |
| --- | --- |
| Heads, independent checkpoints, lag, and revocation | [`NoBrickedDevice.tla`](tla/container-keying/NoBrickedDevice.tla): `AdvanceAuthority`, `RevokeLateSigner`, `CommitDependent`, and per-device `checkpoint` / `authorityCheckpoint` |
| Refuse forks, rollback, regressing citations, and authority below a citation | `HeldChainNeverContradictsCheckpoint`, `CheckpointsAreMonotone`, `HeldCitationsNeverRegress`, `HeldAuthorityCoversHeldCitation`; adversary configuration and matching negative controls |
| Progress without another device's cache or write | `DeviceEventuallyCurrent` (reads) and `DeviceEventuallyWrites` (the device's own `DeviceWrite`, accepted only at the current heads) with weak fairness only on each device's `HonestSync` and `DeviceWrite`; no fairness on server-side writes |
| Stale-head and stale-chain currency rules break liveness | `no-brick-stale-head-citation` and `no-brick-stale-chain-citation` in the [negative-control registry](../scripts/protocol/negative-controls/protocolNoBrickNegativeControls.ts) require the temporal violation of `DeviceEventuallyCurrent`; `no-brick-writer-waits-for-fresh-dependent` requires that of `DeviceEventuallyWrites` |
| Implementation-to-model projection | [Projection runner](../scripts/protocol/checkNoBrickProjection.ts): four scenario tests record six traces, covering container ancestor citations, group membership, historical policy, and principal-policy citations; six deliberately corrupted projections must fail |
| Registration and checked mapping | Both configurations in [protocol-models.txt](./tla/protocol-models.txt); mapping registered in [formalAbstractionMapRegistry.ts](../scripts/protocol/formalAbstractionMapRegistry.ts) |

The [model's configurations](./tla/container-keying/NoBrickedDevice.md#registered-configurations)
state its bounds and explored state counts. The authority's genuine history is
abstracted as version numbers; cryptographic verification and durable storage
are outside the model. Its [boundary](./tla/container-keying/NoBrickedDevice.md#boundary)
also explains the accepted, unobserved split-view residual.

## Verifier properties

`fast-check` is pinned in the root `testing` catalog and consumed only as a
crypto development dependency. The generators materialize signed
[events](../docs/glossary/access.md#access-event) and
[manifests](../docs/glossary/access.md#access-manifest), policy chains, key
states, and
[checkpoints](../docs/keying-design/verification.md#transparency-and-checkpointing)
for the production verifiers. `bun run test:protocol-conformance` runs every
suite below.

| Requirement | Test and generator evidence |
| --- | --- |
| Manifest/event/checkpoint generators | [keyingArbitraries.testFixtures.ts](../packages/crypto/src/keying/properties/keyingArbitraries.testFixtures.ts): grant/revoke/rekey plans, signed chain builders, local checkpoints, linked documents, and recipient key states |
| Policy generators | [keyingPolicyArbitraries.testFixtures.ts](../packages/crypto/src/keying/properties/keyingPolicyArbitraries.testFixtures.ts): signed add/remove chains and checkpoint selection |
| Ancestor path generators | [keyingPathArbitraries.testFixtures.ts](../packages/crypto/src/keying/properties/keyingPathArbitraries.testFixtures.ts): a generated root history and two or three child edges, each creation verified with its full authorizing path |
| Forged grant, omitted target, swapped recipient key | [keyingProperties.test.ts](../packages/crypto/src/keying/properties/keyingProperties.test.ts): mutated grants, missing document KEK targets, and swapped recipient fingerprints |
| Split projection, key-epoch reuse after shrink | Same suite: unsigned policy projection members and signed shrink without key rotation |
| Same-epoch fork and rollback below checkpoint | Same suite: container and policy checkpoint checks against independently valid signed alternatives |
| Stale manifest and inherited path authority | [keyingPathProperties.test.ts](../packages/crypto/src/keying/properties/keyingPathProperties.test.ts): old signed manifest under a requested newer hash, removal of the authorizing root or cited parent, splicing an unrelated or cross-organization authorizing root (`object_mismatch`), 3+ node signed `container.create` and `container.move` path mutations (skipped intermediate, duplicated ancestor/parent, swapped interior nodes, non-root start, cross-org splice), and benign F1 ancestor advancement |
| Fail-closed path resolver topology and authorization | [containerPathAccess.test.ts](../packages/crypto/src/keying/containerAccess/containerPathAccess.test.ts): exact `KeyingVerificationError` codes, messages, and check precedence across empty paths, non-root starts, cross-organization entries, duplicate roots/children, ancestor cycles, skipped intermediates, swapped interior nodes, `current` vs `referenced` membership, and F1 historical ancestor advancement |
| Exhaustive Merkle prefix and inclusion matrix | [transparencyProofs.test.ts](../packages/crypto/src/keying/transparency/transparencyProofs.test.ts): all 2,145 pairs `0 <= m <= n <= 64`, all 2,080 leaf positions through size 64, independent iterative root oracle, and explicit 5-to-6 proof shape |
| Merkle mutation negatives | [transparencyProofMutations.test.ts](../packages/crypto/src/keying/transparency/transparencyProofMutations.test.ts): every node position of every nontrivial prefix and every inclusion proof through size 32; deletion, replacement, adjacent swaps, extra nodes, wrong leaves/positions, and decoy checkpoints |
| Lean model parity | Transparency: [lean_vectors.rs](../packages/core/crates/tearleads-core/src/transparency/lean_vectors.rs) against the Rust engine and [transparencyLeanVectors.test.ts](../packages/crypto/src/keying/transparency/transparencyLeanVectors.test.ts) against its TypeScript callers (honest proofs through size 32, mutations through size 16, and 24 `checkpointConsistency`/`checkpointInclusion` checkpoint-wrapper cases). Access, path-integrity, checkpoint, and lineage algebra: [lean_vectors.rs](../packages/core/crates/tearleads-core/src/keying/container/lean_vectors.rs) against Rust and [accessLeanVectors.test.ts](../packages/crypto/src/keying/containerAccess/accessLeanVectors.test.ts) against TypeScript (`pathAccess`, `pathIntegrity`, `checkpoint`, and `lineage` from [`vectors/access.json`](./lean/vectors/access.json)), plus [`lean_lineage_vectors.rs`](../packages/core/crates/tearleads-engine/src/sync/mutations/lean_lineage_vectors.rs) replaying the 21 `#2167` lineage-floor cases against `tearleads-engine` under `cargo test`, each reaching the [Lean model's](./lean/README.md) outcome and refusal code. Canonical UTF-16 ordering and `.tbu` v19 backup security-anchor merges: [`lean_backup_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_backup_vectors.rs) replays the 35 cases in [`vectors/backup_anchors.json`](./lean/vectors/backup_anchors.json) directly against `tearleads-core` and `tearleads-client` under `cargo test` (Rust only; not part of `test:protocol-conformance`). Sync create-adoption, reconciliation-target, and system-slot fold algebra: [`lean_sync_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_sync_vectors.rs) replays the 61 cases in [`vectors/sync_adoption.json`](./lean/vectors/sync_adoption.json) directly against `tearleads-engine` under `cargo test` (Rust only; not part of `test:protocol-conformance`). HTTP slot admission: [`lean_http_slot_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_http_slot_vectors.rs) replays the 988 cases in [`vectors/sync_http_slots.json`](./lean/vectors/sync_http_slots.json) directly against `tearleads-client` under `cargo test` (Rust only) |

Each forged case has an accepted honest twin, and the mutation matrix checks
its own honest proofs before mutating them, even when run alone. The path
generators build genuine ancestor paths, and the path properties distinguish
requested-hash freshness from rollback against a local checkpoint.

Shared crypto authorization requires a
[path](../docs/glossary/access.md#authorizing-container-path) with a root, contiguous
parent IDs, one organization, and no repeated container IDs. The current and
historical access folds enforce this before combining
[grants](../docs/glossary/access.md#grant) from individually verified
[heads](../docs/glossary/sync.md#head); the state-only fold is a calculation over
already-trusted states. The API and SDK check path structure independently.
Creation-time parent hashes need not equal served heads: honest ancestor
advancement and historical citations remain accepted, as the no-brick projection
traces verify.

Keying properties run eight generated cases each; transparency properties run
forty each with trees up to 192 leaves. These randomized runs shrink failures
and report replay seeds. They are bounded tests, not exhaustive coverage of all
keying histories. The independent root oracle hashes nodes through the
TypeScript canonical JSON engine, apart from the Rust engine under test, and
the production generators produce the proofs. The [Lean](./lean/README.md)
theorems prove Merkle inclusion and consistency completeness, soundness, and
checkpoint-wrapper `log_id`/size checks for every tree size (Gate F3,
including [`Proof/Checkpoints.lean`](./lean/Tearleads/Transparency/Proof/Checkpoints.lean)),
as well as container path-access additivity, grant
monotonicity, ancestor-revoke semantics, fail-closed path topology integrity and
unbounded F1 parent-hash invariance, checkpoint descendancy, anti-rollback,
no same-epoch fork, `#2167` lineage-floor transitivity and unbounded F1
ancestor advancement, and KEK lineage non-latest epoch reuse refusal over
arbitrary lengths and histories (Gate F4), re-checked by
`leanchecker-paranoid`. They are about the symbolic models (see
[Limits](./lean/README.md#limits) for checks outside the models), which the
committed vector replays bind to production code on bounded inputs (through 32
leaves / 16-leaf mutations plus 24 checkpoint-wrapper cases for transparency;
11 path-access, 15 path-integrity, 11 checkpoint, and
7 KEK lineage cases for Gate F4 in both Rust and TypeScript plus 21 `#2167`
lineage-floor cases in Rust `tearleads-engine`; plus 35 canonical
UTF-16 ordering / `.tbu` v19 backup security-anchor cases, 61 sync
create-adoption / system-slot fold cases, and 988 HTTP slot and workflow
admission cases in Rust). Thirty-four direct Kani proof harnesses across
[`kani_proofs.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs.rs),
[`kani_proofs_backup_tables.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_backup_tables.rs),
[`kani_proofs_checkpoints.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_checkpoints.rs),
[`kani_proofs_checkpoint_decisions.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_checkpoint_decisions.rs),
[`kani_proofs_http_slots.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_http_slots.rs),
[`kani_proofs_identity_pins.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_identity_pins.rs),
[`kani_proofs_placements.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_placements.rs),
[`kani_proofs_sync.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_sync.rs),
[`kani_proofs_sync_lanes.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_sync_lanes.rs),
and
[`kani_proofs_transparency.rs`](../packages/core/crates/tearleads-fuzz/src/kani_proofs_transparency.rs)
(verified under CBMC in
[`.github/workflows/kani-and-fuzz.yml`](../.github/workflows/kani-and-fuzz.yml)
and continuously sampled by Bolero in `cargo test`) further cover Rust
transparency verifier guards and hex-digest normalization, framing, backup table
classification, ordering, date math, checkpoint/epoch transitions, global and
organization-scoped identity pin supersession, held-placement and
purge-placement preconditions, and sync state-machine guards. Broader
multi-party keying histories, signature verification, and storage atomicity
remain covered by the property tests and bounded TLA+ models.

## Member identity commitments and chains

The [commitment model](./tla/local-trust/MemberIdentityCommitment.md) checks complete
identity-link bundle binding in signed group/organization projections and
continuing-member immutability. The
[admission model](./tla/local-trust/MemberIdentityChain.md) checks the separate
operation-local proof from a current Members recipient through earlier signed
admissions to a self/link root. Departed but historically authorized signers
remain usable; conflicts, missing evidence, cycles, and forward trust refuse.

Both models and the admission model's deeper configuration are registered in
[protocol-models.txt](./tla/protocol-models.txt). Thirteen
[negative controls](../scripts/protocol/negative-controls/protocolMemberIdentityNegativeControls.ts)
exercise commitment, transition, pin, authorization, interval, cycle, and work
bounds, plus over-strict current-signer and always-refusing faults. Admission
progress checks the finite positive family under fair local work, not network
availability or unlimited histories. The existing
[durable-pin model](./tla/local-trust/identity/DurableIdentityBinding.md) still
covers direct self/link admission and new roster enrollment.

Two implementation-to-model trace projections run in `check:fast` under
`bun run check:member-identity-projection`:

| Requirement | Executable evidence |
| --- | --- |
| Complete bundle commitment & continuing-member immutability | [Member-identity projection runner](../scripts/protocol/checkMemberIdentityProjection.ts): [scenario suite](../packages/client-sdk/src/data/keyingProjectionVerification/memberIdentityCommitmentProjection.test.ts) drives `@tearleads/crypto` (`computeUserIdentityBundleFingerprint`, `verifyPrincipalPolicyBundle`, `getPrincipalPolicyTransitionMismatch`) across `group` and `organization` projections for the original bundle and all six single-field mutations on `Receive` and `Continue`; five flipped-outcome negative controls must deadlock TLC |
| Roster-vouched identity-chain admission | [Member-identity projection runner](../scripts/protocol/checkMemberIdentityProjection.ts): [scenario suite](../packages/client-sdk/src/data/keyingProjectionVerification/memberIdentityChainProjection.test.ts) drives the compiled Rust `tearleads-engine-wasm` `share` -> `refuse_unknown_person` -> `verify_roster_vouched_recipient` path across 19 of the model's 20 named scenarios (all five primary positive cases, `tooDeep` under `MaxDepth = 4`, and all 13 security/cycle/pin/authority/missing-evidence refusal cases), verifying exact terminal outcomes and committed `organization_observed_identity_pins` sets (`seen` and `depth`) against `MemberIdentityChain.tla`; seven tampered negative controls must deadlock TLC (`tooLong` remains an abstract 4-entry scan bound vs production's 512-page cap) |

## Reproduce the gates

With the mise-pinned tooling installed:

```sh
bun run check:protocol-models
bun run check:protocol-negative-controls
bun run check:no-brick-projection
bun run check:member-identity-projection
bun run lint:formal-maps
bun run test:protocol-conformance
```

The Lean proofs need their own toolchain (about 2.8 GB):

```sh
mise install github:leanprover/lean4
bun run check:protocol-proofs
```
