# TLA+ Protocol Models

This directory holds executable bounded TLA+ safety and liveness models for
Tearleads. They complement the runtime grammar in
[`docs/protocol-specification.md`](../../docs/protocol-specification.md) and the
unbounded [Lean 4 proofs](../lean/README.md); they do not replace Zod
validation, cryptographic verification, database constraints, or integration
tests.

The [model index](./models.md) summarizes every registered model, grouped by
domain directory, and links each model's mapping document. See the
[formal verification overview](../README.md) and
[verification gates](../verification-gates.md) for how TLA+, Lean 4, and
property tests fit together.

## Running the models

Run every bounded model and the model-runner regression fixtures with:

```sh
mise install java github:tlaplus/tlaplus
bun run test:protocol-models
bun run check:protocol-models
```

In CI, `Lint` and `lint-static` set `CI_DEFER_PROTOCOL_MODELS=1` so the two
pure TLC passes run in the dedicated `Protocol models (...)` workflow (with
`CI_TURBO_PROTOCOL_CACHE=1`), while `lint-static` runs `test:protocol-models`
and `lint:formal-maps` and `Lint` runs `check:protocol-projection`,
`check:no-brick-projection`, `check:member-identity-projection`, and
`test:protocol-conformance`. Local
`bun run check:fast` runs every TLC pass inline.

The repository pins Java 25 LTS and the prebuilt TLA+ tools; TLC requires Java
11 or newer. No generated state directory or tool binary is committed.

[`protocol-models.txt`](./protocol-models.txt) registers `model|config` pairs
in this directory. The checker validates every pair and rejects unregistered
models or configurations before running Java. Each invocation has isolated
state, JVM temporary files, and hosts files. `PROTOCOL_TLC_PARALLELISM` controls
concurrency (default 2; CI's negative-control job uses 4). Four or more
overlapping JVMs share three quarters of physical memory for their heaps instead
of taking the JVM's default quarter each. `PROTOCOL_MODEL_SHARD=<index>/<count>`
checks one shard of the models, as CI's three model jobs do, and
`sh scripts/checks/checkProtocolModels.sh --list` prints the runs a shard would
check without starting Java.

Both TLC checks start their longest runs first, by the seconds recorded in
[`protocol-model-durations.txt`](./protocol-model-durations.txt) and
[`protocol-negative-control-durations.txt`](./protocol-negative-control-durations.txt),
so a long run never starts last and stretches the check. A run with no entry
starts before all of them. The files only order runs, so an entry for a run
nothing registers any more, left by a rename or removal, is ignored with a note
naming it; a malformed or repeated entry fails the check. Shards take the runs
in that order, each to the shard with the least recorded time so far; an
unrecorded run counts as long as the longest recorded one. Model results print
in that launch order. After adding a slow model or control, or when a check's
log shows the order has drifted, rewrite both files from a CI
`Protocol models (...)` job log or local check output:

```sh
bun run generate:protocol-durations <log>...
```

## Abstraction maps

Model documentation that maps abstract actions to production seams does so in
`Model action … | Production …` tables; the registry in
[`scripts/protocol/formalAbstractionMapRegistry.ts`](../../scripts/protocol/formalAbstractionMapRegistry.ts)
pins which documents carry them. `bun run lint:formal-maps` (part of
`check:fast`) verifies every backticked model token is declared in the module
the table documents and every backticked production seam occurs in production
package source code, so a rename or removal on either side fails the check
instead of leaving the map prose-only. The check proves that names exist, not
that an action and its implementation are semantically equivalent.
`AncestorRecovery` documents its seams in prose in the
[model index](./models.md) and carries no map table.

## Trace bridges

Three checks run in the implementation-to-model direction.
`bun run check:protocol-projection` (part of `check:fast`) records
fault-injected runs of the real probe and interest seams and replays them as
action sequences through `RestartProbeConvergence` with TLC, failing on any
trace the model rejects. See the
[trace projection section](./document-sync/RestartProbeConvergence.md#implementation-trace-projection)
for the recorded scenarios, negative controls, and boundaries.
`bun run check:no-brick-projection` (also in `check:fast`) replays recorded runs
of the real container-path and principal-policy verifiers through
`NoBrickedDevice` the same way; see its
[trace projection section](./container-keying/NoBrickedDevice.md#implementation-trace-projection).
`bun run check:member-identity-projection` (also in `check:fast`) replays
recorded runs of `@tearleads/crypto`'s bundle-commitment and transition
verifiers through `MemberIdentityCommitment` and the compiled Rust
`tearleads-engine-wasm` roster-vouched admission path through
`MemberIdentityChain`; see
[MemberIdentityCommitment.md](./local-trust/MemberIdentityCommitment.md#implementation-trace-projection)
and
[MemberIdentityChain.md](./local-trust/MemberIdentityChain.md#implementation-trace-projection).

## Negative controls

`bun run check:protocol-negative-controls` (part of `check:fast`) checks
selected properties for sensitivity to faults: each entry in
[`scripts/protocol/protocolNegativeControls.ts`](../../scripts/protocol/protocolNegativeControls.ts)
flips one rule or lock in a registered configuration and requires TLC to report
exactly the named violation.

A control shows that removing one rule produces a failing path. It does not show
that every other property in the model is meaningful, that every action is
reachable, or that the intended successful path stays reachable with every
production rule on. Every registered model has at least one control.

## Limits of the suite

The models are exhaustive bounded checks, not proofs. Each registered
configuration runs in `check:fast`, so bounds stay small; there is no separate
broader-bound suite, and per-configuration action coverage is not recorded.
Cryptography, signatures, and SQL atomicity are abstracted at the seams each
mapping names. Many models include an always-enabled stuttering action, so a
clean TLC deadlock check is not evidence of useful progress; only the temporal
properties a configuration lists establish progress, and `[][A]_vars` action
properties are safety properties.

Model-specific gaps:

- `ProfileDocumentIdentity` checks positive completion for existing materialized
  profiles under stable scope and fair successful local work. Discovery after
  a lookup miss may refuse that invocation; transparent retry is not assumed.
  Runtime capture is a boundary assumption, not a second-database simulation.
- `CanonicalMeSelection` collapses candidate enumeration and revalidation; it
  does not cover retained remove/move/purge action authority or changing access.
- `ContactAddressRecovery` checks one draft and retry for safety, not eventual
  recovery under persistent failure. It abstracts content and does not prove
  Loro merge correctness or per-cell attribution.
- `ContainerGrantScope` treats [grant](../../docs/glossary/access.md#grant)
  preparation and roster removal as atomic transitions, with no concurrent
  transaction model or group membership.
- `KeyringReachability` assumes every current member already holds the current
  [KEK](../../docs/glossary/keys.md#container-kek), and its properties share
  `Closure` with the recovery they check. It does not model what a revoked
  member already knows, so excluding revoked members from recovery is not a
  proof that they cannot derive later keys.
- `DeferredTailSettlement` checks durability and generation safety only; it has
  no eventual-settlement property.
- `OutgoingQueueMerge` checks safety only; it has no eventual-sending property.
  It leaves out the merge byte cap, the per-pass row limit, and the rekey
  budget.
- `VoidUpdateProgress` lets honest writers depend only on earlier updates;
  a dishonest writer's forged dependency on a later update is outside it. It
  leaves out content keys and AEAD failures, which `ContentKeyCommitment`
  checks, and devices' own writes.
- `ContentKeyCommitment` treats the key derivations and AES-GCM as ideal: a
  commitment names one key, and a plaintext hash matches under at most one.
  Its liveness covers a reader whose stored wraps hold the committed keys; a
  reader handed an equivocated wrap waits for a rotation.
- `DiscoveryLaneResumption` bounds crashes, deferrals, and post-sign-in peer
  writes, so its liveness properties check convergence to a quiescent server;
  `DocumentListingConvergence` covers content edits for documents the device
  holds. It assumes a pending connect attempt resolves, acknowledged or ended.
- `RestartProbeConvergence` and the honest `NoBrickedDevice` configuration bound
  the number of server writes, so their eventual-convergence checks reach a
  quiescent server; they do not show catch-up under unbounded writes.
- `NoBrickedDevice` stops following a device after it accepts an undetectable
  forged branch.
- `MemberIdentityChain` explores twenty explicit history scenarios, not all
  histories at its bounds. Progress assumes evidence calls return and a
  self/link-rooted proof fits the admission-work budgets; it does not solve
  missing independent anchors or cold-start rollback.

## Apalache evaluation

Issues #2192 and #2682 considered adopting Apalache as a symbolic TLA+ model
checker to push beyond TLC's explicit small bounds:

- **No bound-miss driver**: No defect in Tearleads' history has resulted from a
  registered TLC bound being too small. Every protocol regression caught since
  the suite landed involved an unmodeled seam or missing invariant, not an
  insufficient TLC bound.
- **Liveness and translation cost**: Tearleads' load-bearing TLA+ guarantees
  include temporal liveness properties (`DeviceEventuallyCurrent`,
  `DeviceEventuallyWrites`, `EventuallyConverges`), whereas Apalache targets
  bounded symbolic safety (`--length`) and requires Snowcat type annotations
  plus rewriting `RECURSIVE` operators and `SUBSET` idioms across the suite, on
  top of maintaining a Z3/JVM toolchain alongside TLC, Lean 4, and Kani.
- **Better fit in existing layers**: Unbounded algebraic invariants (Merkle
  trees, container path topology, checkpoint partial orders, `#2167` lineage
  floors, and sync adoption/slot rules) now live in zero-dependency
  [Lean 4 proofs](../lean/README.md), and direct compiled-Rust checks over full
  integer/byte domains live in Kani
  ([`tearleads-fuzz`](../../packages/core/crates/tearleads-fuzz/src/lib.rs)).
- **Decision**: Retain TLC for bounded safety and temporal liveness with
  single-rule negative controls and implementation trace projections; do not
  adopt Apalache. Revisit only if a concrete defect ever slips past a
  registered TLC bound.

## Adding a model

To add a model, commit its `.tla` and bounded `.cfg` files under a domain
directory here and register the pair in
[`protocol-models.txt`](./protocol-models.txt). One module may appear with
multiple configurations, but each configuration must appear exactly once. Keep
registered bounds small enough for `check:fast`.

Document the model beside its module, register any abstraction-map table it
carries, and add a summary under its directory in the
[model index](./models.md).
