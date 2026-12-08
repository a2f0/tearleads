# Formal Verification

This directory holds Tearleads' executable formal-verification suites. They
complement the runtime grammar in
[`docs/protocol-specification.md`](../docs/protocol-specification.md) and the
property tests in `@tearleads/crypto`; they do not replace schema validation,
cryptographic verification, database constraints, or integration tests.

## Layout

| Suite | Tool | What it checks | Guide |
| --- | --- | --- | --- |
| [`tla/`](./tla/README.md) | TLA+ / TLC | Bounded state-space safety and liveness models across concurrency, keying, sync, attachments, local trust, realtime, and backup restore, plus fault-injected implementation trace bridges and negative controls | [TLA+ guide](./tla/README.md) and [model index](./tla/models.md) |
| [`lean/`](./lean/README.md) | Lean 4 + `leanchecker-paranoid` | Unbounded machine-checked proofs for the keying transparency log (Gate F3 of #2192) and container path-access, checkpoint, and KEK lineage algebra (Gate F4 of #2682), bound to Rust and TypeScript via committed vector fixtures | [Lean proofs guide](./lean/README.md) |
| [`verification-gates.md`](./verification-gates.md) | Cross-layer matrix | Maps the no-bricked-device requirement, keying verifier properties, and member identity admission rules to the TLA+ models, `fast-check` property suites, and Lean proofs that enforce them | [Verification gates](./verification-gates.md) |

## How the layers fit together

- **TLA+ models ([`tla/`](./tla/README.md))** exhaustively check finite protocol
  state machines under small bounds: concurrent sync lanes, KEK/DEK rotations,
  ancestor recovery, attachment binding, local trust anchors, and realtime
  delivery. Each model carries at least one single-rule negative control, an
  executable abstraction map checked by `bun run lint:formal-maps`, and (for
  `RestartProbeConvergence` and `NoBrickedDevice`) implementation-to-model trace
  projections.
- **Lean 4 proofs ([`lean/`](./lean/README.md))** prove properties over
  arbitrary sizes and histories—every Merkle tree size for transparency
  inclusion and consistency, and arbitrary container path lengths, checkpoint
  chains, and KEK epoch histories—with zero Lake dependencies, zero proof
  escapes, and an independent `leanchecker-paranoid` kernel check. Committed
  JSON fixtures under [`lean/vectors/`](./lean/vectors/) replay those models
  through both `cargo test` in `@tearleads/core` and `test:protocol-conformance`
  in `@tearleads/crypto`.
- **Property tests (`test:protocol-conformance`)** exercise signed manifests,
  policy chains, ancestor paths, and Merkle mutations directly against the
  production Rust and TypeScript verifiers.

## Running the checks

TLA+ models and negative controls use the mise-pinned Java 25 LTS and TLA+
tools; CI runs them in `Protocol models (...)` and `Lint`:

```sh
mise install java github:tlaplus/tlaplus
bun run check:protocol-models
bun run check:protocol-negative-controls
bun run check:protocol-projection
bun run check:no-brick-projection
bun run lint:formal-maps
```

Lean 4 proofs use a separate ~2.8 GB toolchain pinned in
[`.mise.toml`](../.mise.toml) and [`lean/lean-toolchain`](./lean/lean-toolchain),
so CI runs them in the `Lean proofs` job whenever [`lean/`](./lean/README.md) or
its tooling changes (while Rust and TypeScript replay the committed vectors on
every matching change):

```sh
mise install github:leanprover/lean4
bun run check:protocol-proofs
bun run generate:protocol-proof-vectors
```

See the [TLA+ guide](./tla/README.md) for sharding, duration ordering, negative
controls, bounded-suite limits, and adding models, and the
[Lean proofs guide](./lean/README.md) for theorem tables, proof strategy, vector
replays, and symbolic-model boundaries.
