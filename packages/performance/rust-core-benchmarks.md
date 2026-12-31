# Rust core benchmarks

`bun run perf:rust-core` measures the `@tearleads/crypto` operations that are
moving onto `@tearleads/core` (Rust WASM + Protobuf FFI), one suite per
migration slice. It records the committed
[benchmark ledger](results/rust-core/benchmarks.json) that the
[metrics site](../metrics/README.md) renders as its Rust / WASM Core tab.

Build the WASM core (and native library for `--native`) first: the run reads
the WASM artifact's size, times cold instantiation (`WebAssembly.Module` +
`initSync`), and calls it.

```sh
bun run --cwd packages/core build
bun run perf:rust-core -- --samples 3
bun run perf:rust-core -- --suite hash --suite envelope
bun run perf:rust-core -- --native --suite hash --suite client-engine
bun run perf:rust-core -- --ffi-profile --native --samples 5
bun run perf:rust-core -- --record --id <NNN-name> --label '<what changed>' \
  --pr <merged-pr-number>
```

| Flag | Meaning |
| --- | --- |
| `--samples <n>` | Timed batches per operation; the median is recorded. Default 7. |
| `--suite <id>` | Run only this suite; repeat for several. Not with `--record` or `--ffi-profile`. |
| `--native` | Also benchmark `@tearleads/core/native` (`bun:ffi` RPC transport, direct AES-256-GCM vs WebCrypto/WASM, and native `tearleads-sqlite`). Requires `bun run --cwd packages/core build:native`. Not with `--record`. |
| `--ffi-profile` | Measure WASM cold-init breakdown (`compileMs` + `instantiateMs`) and decompose `callCoreRpc` latency into `Dispatch+Rust` vs `JS Wrapper` across 7 representative operations (combine with `--native` to compare both transports). Not with `--record` or `--suite`. |
| `--record` | Append the run to the ledger. Needs `--id` and `--label`, and measures every suite. |
| `--id`, `--label`, `--pr` | The recorded checkpoint's id, description, and merged pull request. |
| `--output <path>` | Read and write another ledger file. |

Companion Rust/WASM profiling commands live in [`@tearleads/core`](../core/README.md#commands):
`bun run perf:wasm-size` (`--symbols --top 40 --out <path> --diff <base.json>`,
plus `--engine` for `tearleads-engine-wasm`) attributes WASM binary sections
and crate/function code size against the `540,000 B` (`2,528,000 B` for
`--engine`) gzip budget, and `bun run perf:rust-native` (`bench:rust` /
`profile:rust`) measures pure native Rust latency and per-operation heap churn
(`Allocs/op`, `Alloc B/op`, `Peak Live B`).

For browser OPFS-SAHPool benchmarking of `/engine-worker.js` across Chromium,
Firefox, and WebKit, run `bun run perf:engine-worker`
([`benchmarkEngineWorker.ts`](../app-web/scripts/benchmark/benchmarkEngineWorker.ts));
its committed baseline lives in
[`results/engine-worker/cross-browser-baseline.md`](results/engine-worker/cross-browser-baseline.md),
and `bun run perf:engine-worker:record` appends checkpoints to the
[engine-worker ledger](results/engine-worker/README.md).

There is no backend flag. Each operation declares its backend in its suite
file, which is the source of truth.

## Suites

Each file under [`src/rustCore/suites`](src/rustCore/suites/) exports one
[`BenchmarkSuite`](src/rustCore/suite.ts): it builds deterministic fixtures,
cross-checks them (a published test vector, a round trip, or agreement with
`@tearleads/core`), and returns its operations. The
[registry](src/rustCore/suites/index.ts) lists the suites in display order.

| Suite id | Migration slice | File |
| --- | --- | --- |
| `pqc` | ML-DSA-87 and ML-KEM-1024 (migrated) | [`pqc.ts`](src/rustCore/suites/pqc.ts) |
| `hash` | 1A `HashService` (migrated) | [`hash.ts`](src/rustCore/suites/hash.ts) |
| `identity` | 1B `IdentityService` (migrated) | [`identity.ts`](src/rustCore/suites/identity.ts) |
| `envelope` | 1C `EnvelopeService` | [`envelope.ts`](src/rustCore/suites/envelope.ts) |
| `canonical` | 2A `CanonicalService` (migrated) | [`canonical.ts`](src/rustCore/suites/canonical.ts) |
| `transparency` | 2B `TransparencyService` (migrated) | [`transparency.ts`](src/rustCore/suites/transparency.ts) |
| `keying-document` | 3A `DocumentKeyingService` | [`keyingDocument.ts`](src/rustCore/suites/keyingDocument.ts) |
| `keying-container` | 3B `ContainerKeyingService` | [`keyingContainer.ts`](src/rustCore/suites/keyingContainer.ts) |
| `keying-principal` | 3C `PrincipalKeyingService` | [`keyingPrincipal.ts`](src/rustCore/suites/keyingPrincipal.ts) |
| `keying-user-device` | 3D `UserDeviceStateService` | [`keyingUserDevice.ts`](src/rustCore/suites/keyingUserDevice.ts) |
| `client-engine` | 2.0 `ClientEngineService` and `ViewModelService` | [`clientEngine.ts`](src/rustCore/suites/clientEngine.ts) |

The keying suites build their signed artifacts from the test fixtures
`@tearleads/crypto` exports. Verifiers that remember accepted signatures are
timed at first sight: the suite clears those
[caches](src/rustCore/suites/signatureCaches.ts) before each call.

## What a run records

Every operation records `activeCryptoMs`, the latency of the `@tearleads/crypto`
export the product calls. Each run also records `wasm.rawBytes`,
`wasm.gzipBytes`, and optional machine-local `wasm.initMs` (median cold
`new WebAssembly.Module` + `initSync` duration). The other figures depend on
how far it has migrated:

| Operation state | In the suite spec | Recorded |
| --- | --- | --- |
| Not yet migrated | `activeBackend: "js"`, no `runRust` | `rustWasmMs` and `speedup` are `null`; left out of every geometric mean and Rust total |
| Rust service exists, not wired | `activeBackend: "js"`, `runRust` set | Both arms; counted in the Rust/WASM speedup |
| Migrated | `activeBackend: "rust-wasm"`, `runRust` set | Both arms; counted in the wired total and the active speedup |

`jsBaselineMs` is carried, not measured again: it is the operation's latency
in the earliest recorded run that measured it on a JavaScript backend, named
by `jsBaselineRunId`. A baseline recorded before a slice lands therefore
survives the JavaScript code being deleted. A run refuses to start when an
operation is active on `rust-wasm` and no recorded run measured it on
JavaScript, so record the baseline before migrating. Only the latest recorded
run can be recorded again; earlier runs are the source of later baselines.

## Migrating a suite

A slice that moves a suite's operations onto its Rust service edits only its
own suite file:

1. Create the generated client from the suite context, for example
   `createHashServiceClient(context.transport)`, and cross-check its output
   against the JavaScript result in `prepare`.
2. Add `runRust` to each operation: the same input through that client.
3. In the pull request that makes `@tearleads/crypto` call the Rust service,
   set those operations to `activeBackend: "rust-wasm"`.

Keep operation ids stable: baselines are carried by id. Do not edit the ledger
in a feature pull request; the checkpoint is recorded from merged `main`.
