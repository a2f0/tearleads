---
name: rust-core-optimization
description: Profile and optimize Tearleads' Rust/WASM/native core under packages/core — covering WASM gzip binary size attribution, cold-init compile latency, JS/Protobuf FFI overhead, native bun:ffi vs WASM throughput, and Rust CPU and heap-allocation profiling. Use for Rust/WASM/FFI/native-SQLite performance or binary-size passes; not for API Postgres or sync-protocol audits (database-efficiency-audit, protocol-efficiency-audit) or general web page loads (performance-pass).
---

# Rust Core Optimization

Profile and optimize `@tearleads/core` (`packages/core`), its Protobuf FFI
boundary (`packages/core/src/rpc.ts`, `rpcWire.ts`, `nativeCore.ts`), and its
native `SQLite3MultipleCiphers` driver (`crates/tearleads-sqlite`) using
measured before-and-after baselines.

Keep byte-identical copies of this skill under
`.agents/skills/rust-core-optimization/SKILL.md` and
`.claude/skills/rust-core-optimization/SKILL.md`.

## Invariants (Never Trade Away)

1. **Memory and panic safety**: `unsafe_code = "forbid"` stays intact across
   all pure crates (`tearleads-proto`, `tearleads-core`, `tearleads-client`,
   `tearleads-viewmodels`, `tearleads-ffi`). Only narrow, documented `unsafe`
   blocks inside `tearleads-sqlite`, `tearleads-native`, `tearleads-wasm`, and
   the non-shipping `tearleads-bench` (its allocator shim and its caller of the
   `tearleads-native` C ABI, `native_engine.rs`) are allowed.
2. **Secret isolation and zeroization**: Rust `Drop` zeroizers in
   `tearleads-proto`, linear-memory wipes in `tearleads-wasm` /
   `wasmRuntime.ts`, `readUnknownFields: false`, `detachBytesFields` for every
   `bytes`-bearing response schema, and unconditional `.fill(0)` on wire
   buffers in `rpc.ts` must stay intact (`rpcSecurity.test.ts`,
   `rpcWire.test.ts`).
3. **Vector, wire, and proof parity**: Every crypto, canonicalization,
   transparency, and keying verifier must preserve exact test-vector parity
   with `@tearleads/crypto` and alignment with `formal/lean/` theorems.
4. **WASM gzip budget**: `packages/core/scripts/buildWasm.sh` enforces
   `TEARLEADS_WASM_MAX_GZIP_BYTES` (default `540000` B via `gzip -c`). Never
   raise the ceiling to hide avoidable bloat.
5. **Supply-chain hygiene**: `bun run --cwd packages/core lint:rust:deny` must
   stay green with zero unnecessary third-party crates and zero committed
   binaries.

## 1. Capture Clean Baselines

On clean `main` (or before editing code), rebuild both WASM and native
artifacts and save baselines outside the repository (for example under your
scratch directory):

```sh
bun run agent:run --label core-build -- bun run --cwd packages/core build
bun run perf:wasm-size
bun run perf:wasm-size -- --symbols --top 40 --out /tmp/wasm-base.json
bun run perf:rust-native -- --samples 9
bun run perf:rust-core -- --ffi-profile --native --samples 7
bun run perf:rust-core -- --native --samples 5
```

What each command measures:

- `bun run perf:wasm-size`: inspects shipped
  `packages/core/pkg/tearleads_wasm_bg.wasm` (raw size, gzip size, headroom,
  section sizes, largest single functions).
- `bun run perf:wasm-size -- --symbols --top 40`: builds with
  `--profile wasm-profiling`, preserves `custom:name` through `wasm-opt`, and
  attributes code bytes by Rust crate/module and demangled function (supports
  `--json`, `--out <path>`, `--diff <base.json>`, and optional `--twiggy`).
- `bun run perf:rust-native` (`packages/core` `bench:rust`): runs
  `tearleads-bench` under `--profile release-native` (`opt-level = 3`),
  reporting median/p95 latency (`ns`/`us`/`ms`) plus per-operation heap churn
  (`Allocs/op`, `Alloc B/op`, `Peak Live B`) across `pqc`, `hash`, `envelope`,
  `canonical`, `transparency`, `rpc`, `client`, `viewmodels`, `sqlite`, and
  `engine`. Supports `--list`, `--filter <substr>`, `--samples <n>`, `--json`,
  and `--duration-ms <ms>`.
  - The `engine` suite drives `tearleads-engine` through the C ABI a native
    host calls (`tearleads_native_engine_proto_call`, `callRawProto` in
    `nativeEngine.ts`) on an in-memory `NativeSqliteConnection`:
    `engine.schema.*` (the full schema migration, cold and repeated),
    `engine.native.*` (the fixed cost of one round trip), `engine.edit.*`
    (session keystrokes, field and row edits, and `SaveDocument`, through the
    Loro commit, the projector, and the FTS5, contact, and calendar indexes),
    `engine.read.*` (listings, FTS5 search, `ReadDocument`), and
    `engine.slice.*` (`GetSliceSnapshot`).
  - `engine.sync.document-*` times one `SyncEngine::step` on a `tearleads-sim`
    `SimDevice` (an on-disk `ChaCha20` SQLite database). The step includes the
    simulator's in-process server, and its lane executor calls the production
    push, pull, and apply functions with keys it already holds, so it leaves
    out the key recovery and projection verification of
    `DefaultSyncLaneExecutor`.
  - `engine.sync.proto-step-*` times a full `EngineSyncService/SyncStep` +
    `SyncDeliverHttpResponse` cycle on a `tearleads-sim` `AppDevice` (including
    the simulator's in-process HTTP server), covering Protobuf framing,
    `WasmSyncRuntime`, `DocumentSyncStepMachine`, ML-DSA-87 signing/verification,
    and on-disk `ChaCha20` SQLite I/O; `proto-step-push` reuses the cached
    verified projection, whereas `proto-step-pull-apply` and
    `proto-step-pull-idle` fetch and verify the live document projection (plus
    key recovery, Loro apply, and FTS5 indexing on pull-apply).
  - A case that writes rebuilds its workspace for every sample batch, in an
    untimed phase, because a write costs more the more history its document
    has. Such a case measures the first writes to a fresh document unless its
    name says otherwise, as
    `engine.edit.note-splice-immediate-after-200-edits` does. Timings on a
    shared machine are noisy; `Allocs/op` and `Peak Live B` are the same on
    every run.
- `bun run perf:rust-core -- --ffi-profile --native`: reports WASM cold-init
  (`compileMs` + `instantiateMs`) and decomposes `callCoreRpc` latency into
  `Dispatch+Rust` vs `JS Wrapper` across 7 representative tiny/medium/large
  operations on both WASM and native `bun:ffi` transports.
- `bun run perf:rust-core -- --native`: compares native `bun:ffi` RPCs against
  WASM across all selected suites, plus direct native AES-256-GCM vs WebCrypto
  and direct native `tearleads-sqlite` queries.

## 2. Native Rust CPU Profiling

`bun test --cpu-prof` profiles JavaScript only. To collect symbolicated CPU
flame graphs for Rust core operations, run `tearleads-bench` under
`--profile profiling` (`opt-level = 3`, `debug = true`, `strip = false`)
filtered to a **single operation** so unrelated operations are not mixed:

```sh
# Build the symbolicated profiling binary first:
bun run --cwd packages/core profile:rust -- --list

# macOS `sample` (or Instruments `xctrace record --template 'Time Profiler'`):
BENCH_BIN="${CARGO_TARGET_DIR:-packages/core/target}/profiling/tearleads-bench"
"$BENCH_BIN" --filter pqc.ml-dsa-87.sign --duration-ms 5000 &
sample "$!" 5 -f /tmp/pqc-sign.sample.txt

# Cross-platform `samply` or Linux `perf`:
samply record "$BENCH_BIN" --filter canonical.serialize --duration-ms 5000
```

An `engine` case that writes spends part of a `--duration-ms` run in untimed
setup (rebuilding its workspace, authoring the edit it will upload), and
`sample` records that too. Read such a profile under its
`<… as tearleads_bench::bench_case::PhasedOp>::run` frame, which only the
timed operation runs under. `tearleads_native_engine_proto_call` and
`SyncEngine::step` are not enough to select it: the setup calls them too.

You can also profile Rust unit tests directly with
`cargo test --profile profiling --no-run` in `packages/core` and launch the
resulting test binary under `sample`, `xctrace`, `samply`, or `perf`.

## 3. High-Leverage Optimization Checklist

Inspect baseline evidence before editing code:

- **WASM gzip & cold-init regressions**:
  - Check the top single function in `bun run perf:wasm-size`. Unbounded
    Binaryen one-caller inlining can collapse thousands of functions into one
    giant `tearleads_wasm_dispatch` function, breaking gzip's 32 KB window and
    slowing WASM compilation; keep `--one-caller-inline-max-function-size=20`
    in sync across `buildWasm.sh` and `profileWasmSize.ts`.
  - Check `core` and `alloc` in `perf:wasm-size -- --symbols` for unexpected
    heavy formatters (for example `f64::Display` or `f64::clamp` pulling
    `core::num::imp::flt2dec`, or Unicode `.to_lowercase()`/`.to_uppercase()`
    on ASCII-only enums). Use `tearleads_core::canonical::format_js_number` for
    error formatting on `f64` values.
  - Inspect `.data` for duplicated RPC/error strings or unremapped paths;
    `buildWasm.sh` and `profileWasmSize.ts` share `CARGO_ENCODED_RUSTFLAGS`
    `--remap-path-prefix` so zero local home paths ship in `.wasm`.
- **WASM linear-memory peak & heap churn**:
  - WASM linear memory never shrinks back to the host. Sort `perf:rust-native`
    results by `Peak Live B` and `Allocs/op` to eliminate intermediate `Vec` or
    `String` clones, unnecessary `realloc` growth, and per-iteration temporary
    buffers on hot paths.
- **JS/Protobuf FFI overhead**:
  - Use `perf:rust-core -- --ffi-profile` to check `JS %` on tiny RPCs. Avoid
    extra schema reflection, per-call typed-array allocations, or `Uint8Array`
    traversals on byte-free response schemas (`schemaMayContainBytes` in
    `packages/core/src/rpcWire.ts`), and batch fine-grained calls when FFI
    boundary overhead dominates compute.
- **Native `bun:ffi` & `tearleads-sqlite`**:
  - Ensure native binaries build with `--profile release-native`
    (`opt-level = 3`), reuse synchronous `BigUint64Array(1)` output slots in
    `nativeCore.ts`, and prefer `rowMode: "array"` over `"object"` in
    `tearleads-sqlite` when column names are fixed (`json_exec.rs` allocates
    roughly half as many heap objects in array mode).

## 4. Verify, Prove Security, and Record

1. Re-run the exact baseline commands and compare before/after:
   - `bun run agent:run --label core-build -- bun run --cwd packages/core build`
   - `bun run perf:wasm-size -- --symbols --top 40 --diff /tmp/wasm-base.json`
   - `bun run perf:rust-native -- --samples 9`
   - `bun run perf:rust-core -- --ffi-profile --native --samples 7`
2. Run validation gates through the output-capture harness:
   - `bun run agent:run --label core-lint -- bun run --cwd packages/core lint:rust`
   - `bun run agent:run --label core-deny -- bun run --cwd packages/core lint:rust:deny`
   - `bun run agent:run --label core-test -- bun run --cwd packages/core test:all`
   - `bun run agent:run --label crypto-test -- bun run --cwd packages/crypto test`
   - `bun run agent-tool bun test --log -- packages/performance/src/rustCore`
   - `bun run agent:run --label tsc -- bun tsc --build --pretty false`
   - `bun run agent:run --label check-fast -- bun run check:fast`
3. Whenever you touch `rpc.ts`, `rpcWire.ts`, `wasmRuntime.ts`, or a verifier,
   prove the corresponding security test fails with the guard reverted before
   trusting it.
4. Ship the optimization PR via `ship-pr` with the measured before/after table
   in the PR body. Never edit
   `packages/performance/results/rust-core/benchmarks.json` inside a feature
   PR.

## 5. Record and Ship Updated Metrics

After the optimization PR merges and the checkout is reset to clean `main`
(so `HEAD` is a merged `main` commit, never an unmerged branch SHA):

1. Rebuild `@tearleads/core`, record the new Rust/WASM checkpoint, and refresh
   codebase line counts and API surface:

   ```sh
   bun run agent:run --label core-build -- bun run --cwd packages/core build
   bun run perf:rust-core -- --record --id <NNN-name> \
     --label '<what changed>' --pr <merged-pr-number>
   bun run agent:run --label metrics-lines -- bun run metrics:lines
   ```

2. Build and test the metrics site to confirm the new checkpoint (including
   WASM gzip size, machine-local `wasm.initMs`, and operation timings) renders
   cleanly:

   ```sh
   bun run agent:run --label metrics-build -- bun run build:metrics
   bun run agent-tool bun test --log -- --cwd packages/metrics src scripts
   bun run agent-tool bun test --log -- packages/performance/src/rustCore
   ```

3. Ship `packages/performance/results/rust-core/benchmarks.json`,
   `packages/metrics/data/codebaseLines.json`, and
   `packages/metrics/data/apiSurface.json` via `ship-pr` as
   `chore(metrics): record <NNN> <slug>`.
4. Once the metrics PR merges and the checkout is reset to clean `main`,
   publish the updated metrics site when deployment is authorized (refresh the
   external reviews summary via matrix's `bun run reviews:report` first, or
   pass `--without-reviews`):

   ```sh
   bun run agent:run --label deploy-metrics-staging -- \
     scripts/deploy/deployStagingMetrics.sh --skip-terraform
   bun run agent:run --label deploy-metrics-prod -- \
     scripts/deploy/deployProductionMetrics.sh --skip-terraform
   ```

   Confirm `https://metrics-staging.tearleads.com` and
   `https://metrics.tearleads.com` serve the new checkpoint id and latest
   commit day.
