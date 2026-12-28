# Formal Verification

![Tearleads formal verification stack: bounded TLA+ models, unbounded Lean 4 proofs with vector replays, Kani Rust proof harnesses, and fast-check plus Bolero property and fuzz suites.](../docs/diagrams/formal-verification-stack.svg)

This directory holds Tearleads' executable formal-verification suites. They
complement the runtime grammar in
[`docs/protocol-specification.md`](../docs/protocol-specification.md) and the
property and fuzz tests in [`packages/crypto`](../packages/crypto/) and
[`packages/core`](../packages/core/); they do not replace schema validation,
cryptographic verification, database constraints, or integration tests.

## Layout

| Suite | Tool | What it checks | Guide |
| --- | --- | --- | --- |
| [`tla/`](./tla/README.md) | TLA+ / TLC | Bounded state-space safety and liveness models across concurrency, keying, sync, attachments, local trust, realtime, and backup restore, plus fault-injected implementation trace bridges and negative controls | [TLA+ guide](./tla/README.md) and [model index](./tla/models.md) |
| [`lean/`](./lean/README.md) | Lean 4 + `leanchecker-paranoid` | Unbounded machine-checked proofs for the keying transparency log (Gate F3 of #2192), container path-access, checkpoint, and KEK lineage algebra (Gate F4 of #2682), canonical UTF-16 ordering, `.tbu` v19 backup security-anchor merges, sync create-adoption / system-slot fold algebra, and HTTP slot admission, bound to production code via committed vector fixtures | [Lean proofs guide](./lean/README.md) |
| [`tearleads-fuzz`](../packages/core/crates/tearleads-fuzz/src/lib.rs) | Kani (CI) + Bolero (`cargo test` & nightly `libFuzzer`) | 34 `#[kani::proof]` harnesses over production Rust functions (Merkle split, transparency `verify_inclusion`/`verify_consistency` guards and `digest_from_hex`, canonical UTF-16 order, `.tbu` headers/IV injectivity and backup table classification, Gregorian date bijection, access-manifest / principal-policy / document-purge checkpoint transitions, global & organization-scoped identity pin supersession, and sync settlement / reconciliation / catch-up / lane / pause / HTTP slot / held-placement / purge-placement state machines) plus single-`check!()` Bolero fuzz harnesses with committed UTF-8 `.hex` seed corpora | [Lean Charon/Kani decision](./lean/README.md#charon-and-aeneas-rust-to-lean-extraction-evaluation) |
| [`verification-gates.md`](./verification-gates.md) | Cross-layer matrix | Maps the no-bricked-device requirement, keying verifier properties, and member identity admission rules to the TLA+ models, `fast-check` property suites, and Lean proofs that enforce them | [Verification gates](./verification-gates.md) |

## How the layers fit together

- **TLA+ models ([`tla/`](./tla/README.md))** exhaustively check finite protocol
  state machines under small bounds: concurrent sync lanes, KEK/DEK rotations,
  ancestor recovery, attachment binding, local trust anchors, and realtime
  delivery. Each model carries at least one single-rule negative control, an
  executable abstraction map checked by `bun run lint:formal-maps`, and (for
  `RestartProbeConvergence`, `NoBrickedDevice`, `MemberIdentityCommitment`, and
  `MemberIdentityChain`) implementation-to-model trace projections.
- **Lean 4 proofs ([`lean/`](./lean/README.md))** prove properties over
  arbitrary sizes and histories—every Merkle tree size for transparency
  inclusion and consistency, arbitrary container path lengths, checkpoint
  chains, and KEK epoch histories, canonical UTF-16 ordering across all Unicode
  scalars, `.tbu` v19 security-anchor restore merges, sync
  create-adoption, reconciliation-target, and system-slot fold rules, and HTTP
  slot admission for any set of operations in flight—with zero Lake
  dependencies, zero proof escapes, and an independent
  `leanchecker-paranoid` kernel check. Committed JSON fixtures under
  [`lean/vectors/`](./lean/vectors/) replay `transparency.json` and
  `access.json` (`pathAccess`, `pathIntegrity`, `checkpoint`, `lineage`) through
  both `cargo test` in `@tearleads/core` and `test:protocol-conformance` in
  `@tearleads/crypto`, replay the `#2167` lineage-floor sections of
  `access.json` (21 cases) through `tearleads-engine` under `cargo test`, and
  replay `backup_anchors.json` (35 cases), `sync_adoption.json` (61 cases), and
  `sync_http_slots.json` (988 cases) directly through Rust in
  [`lean_backup_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_backup_vectors.rs),
  [`lean_sync_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_sync_vectors.rs),
  and
  [`lean_http_slot_vectors.rs`](../packages/core/crates/tearleads-fuzz/src/lean_http_slot_vectors.rs).
- **Kani harnesses and Bolero fuzzing
  ([`packages/core/crates/tearleads-fuzz/`](../packages/core/crates/tearleads-fuzz/))**
  verify production Rust trust-kernel, transparency verifier and wire-hex,
  framing, date-math, checkpoint/epoch
  transition, and sync state-machine predicates directly without modeling
  indirection. The 34 `#[kani::proof]` harnesses run under real CBMC in CI via
  [`.github/workflows/kani-and-fuzz.yml`](../.github/workflows/kani-and-fuzz.yml)
  (`Kani proofs`) whenever [`packages/core/`](../packages/core/) changes and on
  the nightly schedule; the same workflow runs `libFuzzer` nightly across all
  `tearleads-fuzz` harnesses hydrated from the UTF-8 ASCII `.hex` seed corpora
  in [`seeds/`](../packages/core/crates/tearleads-fuzz/seeds/). In
  CI's `Rust and WASM core` workflow (`core.yml`), `Test other Rust crates`
  also compiles and samples the shared proof predicates via Bolero and
  deterministically replays all committed seed corpora.
- **Property tests (`test:protocol-conformance`)** exercise signed manifests,
  policy chains, ancestor paths, and Merkle mutations directly against the
  production Rust and TypeScript verifiers.

## Running the checks

TLA+ models, negative controls, projections, and harness fixtures use the
mise-pinned Java 25 LTS and TLA+ tools; CI runs the pure TLC passes in
`Protocol models (...)` (setting `CI_DEFER_PROTOCOL_MODELS=1` on `Lint` and
`lint-static`), runs `lint:formal-maps` and `test:protocol-models` in
`lint-static`, and runs projections and `test:protocol-conformance` (which
needs no Java or TLC) in `Lint`:

```sh
mise install java github:tlaplus/tlaplus
bun run test:protocol-models
bun run check:protocol-models
bun run check:protocol-negative-controls
bun run check:protocol-projection
bun run check:no-brick-projection
bun run check:member-identity-projection
bun run lint:formal-maps
bun run test:protocol-conformance
```

Lean 4 proofs use a separate ~2.8 GB toolchain pinned in
[`.mise.toml`](../.mise.toml) and [`lean/lean-toolchain`](./lean/lean-toolchain),
so CI runs them in the conditional `Lean proofs` job whenever
[`lean/`](./lean/README.md) or its tooling changes (while TypeScript replays
the transparency and access vector suites in `Lint`, and Rust replays all five
committed vector suites in `Rust and WASM core` whenever
[`packages/core/`](../packages/core/) or
[`formal/lean/vectors/`](./lean/vectors/) change):

```sh
mise install github:leanprover/lean4
bun run check:protocol-proofs
bun run generate:protocol-proof-vectors
```

Bolero fuzz tests, seed-corpus replays, Kani proofs, and `libFuzzer` runs execute
under Cargo (`check:kani` requires pinned `kani-verifier`, and `fuzz:libfuzzer`
requires pinned `cargo-bolero` + nightly Rust; both run in
[`.github/workflows/kani-and-fuzz.yml`](../.github/workflows/kani-and-fuzz.yml)):

```sh
bun run --cwd packages/core test:fuzz
bun run --cwd packages/core test:rust
bun run --cwd packages/core check:kani
bun run --cwd packages/core fuzz:libfuzzer
```

See the [TLA+ guide](./tla/README.md) for sharding, duration ordering, negative
controls, bounded-suite limits, the
[Apalache decision](./tla/README.md#apalache-evaluation), and adding models,
and the [Lean proofs guide](./lean/README.md) for theorem tables, proof
strategy, vector replays, and symbolic-model boundaries.
