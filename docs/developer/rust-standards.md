# Rust, WASM, and Protobuf standards

This document defines the maintenance standards for the Rust, WebAssembly, and
Protobuf core under [`packages/core`](../../packages/core/).

## 1. Git, binary, and CI policy

- **Zero committed binaries**: `agent-tool.json` sets
  `"binaries": { "allow": [] }`. Compiled artifacts (`target/`, `pkg/`,
  `*.wasm`) stay gitignored and are built from source in CI or local builds.
- **CI artifact sharing (`core-wasm` and `core` jobs)**:
  [ci.yml](../../.github/workflows/ci.yml) runs
  [core-wasm.yml](../../.github/workflows/core-wasm.yml) (Turbo-cached) to build
  and upload `packages/core/pkg` in three parallel slices (`wasm-app`,
  `engine-dev`, `native`) once per CI run so downstream lint, build, test, web
  E2E, Postgres concurrency, Windows, and Android lanes restore and merge the
  prebuilt bundle via
  [use-core-wasm](../../.github/actions/use-core-wasm/action.yml) without
  installing Rust. The core's binding and live-API tests restore it too, and
  need Rust only for the tests they compile. Full Rust formatting, Clippy,
  Cargo advisory, Protobuf, and Rust unit-test checks run in the parts of the
  conditional `core` job ([core.yml](../../.github/workflows/core.yml)) whenever
  [core](../../packages/core/), the
  [Lean vector fixture](../../formal/lean/README.md#vectors) or the
  [schema reference](../../generated/README.md) its tests read, or shared
  toolchain files change.
- **Disk space cleanup**: Rust `target/` and built `pkg/` directories can
  grow to several gigabytes across parallel checkouts. Use
  `bun run agent-tool space --builds --apply` to purge them per checkout, and
  `--machine` when `~/.cargo/registry/{cache,src}` needs trimming.

## 2. Toolchain pinning

- Pin Rust, `binaryen` (`wasm-opt`), `buf`, and `cargo-deny` in
  root [`.mise.toml`](../../.mise.toml) and lock cross-platform checksums in
  [`mise.lock`](../../mise.lock) (format 4).
- Commit [Cargo.lock](../../packages/core/Cargo.lock) alongside
  `bun.lock` for deterministic builds.

## 3. Rust linting and safety baseline

Workspace-level lints live in
[Cargo.toml](../../packages/core/Cargo.toml) under `[workspace.lints]`; the 11
`forbid` crates opt in via `[lints] workspace = true`, while the 5 `deny` crates
restate the table locally with `unsafe_code = "deny"`:

- **Memory and panic safety**:
  - `unsafe_code = "forbid"` across 11 workspace crates
    (`tearleads-proto`, `tearleads-core`, `tearleads-client`,
    `tearleads-viewmodels`, `tearleads-engine`, `tearleads-runtime`,
    `tearleads-ffi`, `tearleads-host`, `tearleads-cli`, `tearleads-sim`,
    `tearleads-fuzz`).
    Foreign C/WASM ABI boundaries, and the non-shipping benchmark crate's
    `GlobalAlloc` shim and C ABI caller, are isolated strictly inside the
    remaining 5 crates
    (`tearleads-sqlite`, `tearleads-native`, `tearleads-wasm`,
    `tearleads-engine-wasm`, and `tearleads-bench`, each `unsafe_code = "deny"`
    with narrow `#[allow(unsafe_code)]` blocks and `// SAFETY:` comments).
  - `clippy::unwrap_used = "deny"`, `clippy::expect_used = "deny"`,
    `clippy::panic = "deny"`, `clippy::indexing_slicing = "deny"`,
    `clippy::todo = "deny"`, `clippy::unimplemented = "deny"`,
    `clippy::exit = "deny"`, `clippy::mem_forget = "deny"`.
  - Test code receives ergonomic allowances via
    [clippy.toml](../../packages/core/clippy.toml)
    (`allow-unwrap-in-tests = true`, etc.), never by weakening library crates.
- **Pedantic and API hygiene**:
  - `clippy::all = "deny"`, `clippy::pedantic = "warn"` (enforced with
    `-D warnings`).
  - `missing_docs = "warn"`, `missing_debug_implementations = "warn"`,
    `unreachable_pub = "warn"`, `unused_crate_dependencies = "warn"`.
  - `clippy::dbg_macro = "deny"`, `clippy::print_stdout = "deny"`,
    `clippy::print_stderr = "deny"`.
- **Multi-target Clippy**:
  - Run `bun run --cwd packages/core lint:rust` to check `rustfmt`,
    host `clippy --workspace --all-targets`, the core `wasm32-unknown-unknown`
    check (`tearleads-client`, `tearleads-viewmodels`, `tearleads-wasm`),
    a separate `clippy -p tearleads-engine --target wasm32-unknown-unknown`
    invocation (kept separate so Cargo does not unify `loro`'s JS features into
    `tearleads-wasm`), and
    `clippy -p tearleads-runtime -p tearleads-engine-wasm --target wasm32-wasip1`
    (requires `rustup target add wasm32-unknown-unknown wasm32-wasip1`).
- **Supply-chain and license hygiene (`deny.toml`)**:
  - `bun run --cwd packages/core lint:rust:deny` checks RustSec
    advisories, an explicit OSI license allowlist, banned/wildcard dependencies,
    and crates.io-only sources.

## 4. WASM and Protobuf conventions

- **Sans-I/O core, client engine, and ViewModels**: keep domain and presentation
  logic in the
  [tearleads-core](../../packages/core/crates/tearleads-core/),
  [tearleads-client](../../packages/core/crates/tearleads-client/), and
  [tearleads-viewmodels](../../packages/core/crates/tearleads-viewmodels/)
  crates with zero WASM/JS/DOM/UI dependencies so they test natively at full
  speed, stay portable to native targets via
  [tearleads-ffi](../../packages/core/crates/tearleads-ffi/), and keep
  `tearleads-core` clean for formal verification (such as Lean 4 extraction).
- **WASM size budgets and binary hygiene**:
  - [buildWasm.sh](../../packages/core/scripts/buildWasm.sh) builds
    `tearleads-wasm` (`wasm32-unknown-unknown`) in two profiles: the full core
    (`pkg/tearleads_wasm_bg.wasm`, gzip ceiling `TEARLEADS_WASM_MAX_GZIP_BYTES`,
    default `540000` bytes) and the slim `page-only` browser/renderer helper
    profile (`pkg/page/tearleads_page_wasm_bg.wasm`, gzip ceiling
    `TEARLEADS_PAGE_WASM_MAX_GZIP_BYTES`, default `118000` bytes), each after
    `wasm-opt -Oz --one-caller-inline-max-function-size=20` (capping one-caller
    inlining prevents a single mega-function from breaking gzip's 32 KB window
    and slowing cold compilation, as measured in PR #3756) and remaps local
    Cargo/workspace paths via `CARGO_ENCODED_RUSTFLAGS` so no developer home
    paths ship in `.data`. It then orders functions by similarity, as the
    engine build below does. Avoid pulling `core::num::imp::flt2dec` into
    `wasm32` (use `tearleads_core::canonical::format_js_number` instead of
    `f64::Display` or `f64::clamp` on error/clamp paths). Attribute regressions
    with `bun run perf:wasm-size -- --symbols --top 40 --diff <base.json>`.
  - [buildEngineWasm.sh](../../packages/core/scripts/buildEngineWasm.sh) builds
    `tearleads-engine-wasm` (`wasm32-wasip1`) for the co-located browser
    Dedicated Worker and enforces `TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES`
    (default `2635000` bytes, covering Loro CRDT, 26 projectors, `.tbu` v19
    streaming backups, PQC `fips203`/`fips204` + `tearleads-core::keying`,
    transparency proof/witness verification and checkpoint pin enforcement,
    `.tlproof` v1 export and offline verification, live step-driven
    `DocumentSync` & `AttachmentSync` verification, and
    container/auth/org/root remote workflows) on `pkg/engine/` and
    `TEARLEADS_DEV_ENGINE_WASM_MAX_GZIP_BYTES` (default `2722000` bytes, adding
    `dev-services`) on `pkg/engine-dev/` after `wasm-opt -Oz --converge` and two
    rounds of `--flatten --rereloop -Oz -Oz --merge-similar-functions`, which
    build the control flow of each function again from its basic blocks. Before
    that,
    [wasmBacktracePrinter.ts](../../packages/core/scripts/wasmBacktracePrinter.ts)
    empties the code of Rust's standard library that prints the frames of a
    backtrace, because there are none on WebAssembly.
    Both WASM builds share
    [wasmCargoFlags.sh](../../packages/core/scripts/wasmCargoFlags.sh), which
    passes LLVM's `--max-store-memcpy=1`, `--max-store-memmove=1`, and
    `--max-store-memset=1` so 12–64 byte moves and fills lower to single
    `memory.copy` / `memory.fill` instructions under `--enable-bulk-memory`
    instead of unrolled store sequences (~150 KB gzip on engine WASM).
    Both WASM builds also pass `--low-memory-unused`, which is safe only while the
    linker puts the stack at the bottom of memory;
    [wasmMemoryLayout.ts](../../packages/core/scripts/wasmMemoryLayout.ts) stops
    the build otherwise. `--dealign` clears the alignment hints of loads and
    stores, which change no result, so that equal code has equal bytes. The most
    called functions come first, where a call names them in one byte.
    [wasmFunctionOrder.ts](../../packages/core/scripts/wasmFunctionOrder.ts)
    then names each other function by the position it should have, so that
    `wasm-opt` lays functions with similar bodies out together and gzip finds
    their shared bytes inside its 32 KiB window. Duplicate code therefore costs
    less than its raw size suggests: judge a size change by the gate's number.
    Lookup tables cost their full size, so build them in memory, and keep
    `flate2`'s gzip types out of the engine: they bring in the 16 KB of tables
    of `crc32fast` (see
    [gzip.rs](../../packages/core/crates/tearleads-engine/src/backup/gzip.rs)).
    One call can bring in a lot: Loro's `apply_diff` alone held 31 KB (gzip) of
    undo, tree and movable list code, so `crdt::carry_edits` stands in for it
    and a lint forbids the original.
- **Narrow WASM ABIs**:
  - `crates/tearleads-wasm` exposes a minimal 6-symbol `extern "C"` bytes-in /
    bytes-out Protobuf ABI (`tearleads_wasm_alloc`, `tearleads_wasm_free`,
    `tearleads_wasm_dispatch`, `tearleads_wasm_result_len`,
    `tearleads_wasm_core_version_ptr`, `tearleads_wasm_core_version_len`) with
    zero `wasm-bindgen` glue and zero WASM host imports.
  - `crates/tearleads-engine-wasm`
    ([`wasm_abi.rs`](../../packages/core/crates/tearleads-engine-wasm/src/wasm_abi.rs))
    exposes 6 `extern "C"` symbols (`tearleads_engine_alloc`,
    `tearleads_engine_free`, `tearleads_engine_proto_call`,
    `tearleads_engine_result_len`, `tearleads_engine_version_ptr`,
    `tearleads_engine_version_len`) and imports
    5 synchronous `tearleads_host` callbacks (`host_sql_exec`, `host_blob_op`,
    `host_last_len`, `host_now_ms`, `host_random_bytes`) with zero
    `wasm-bindgen` glue.
  - Untrusted input returns structured error payloads instead of panicking;
    out-of-memory traps under `panic = "abort"` still require the host to
    re-instantiate the module.
- **Canonical signing rule**: Protobuf wire encoding is not canonical. Never
  hash or sign raw Protobuf bytes; always compute cryptographic digests and
  signatures over explicit domain-separated, length-prefixed canonical frames.
  Keying artifacts are canonical JSON: read and write them with the
  [canonical](../../packages/core/README.md#canonical-json-and-keying-refusals)
  module, and sort with its `compare_canonical_strings`, never with `str`
  order.
- **Keying verifiers**: a verifier ported from `@tearleads/crypto` answers as
  its TypeScript did, held to it by recorded vectors, and never checks a
  signature. Follow
  [porting a keying verifier](../../packages/core/README.md#porting-a-keying-verifier).
- **Multi-runtime WASM loading & trap recovery**: compile `tearleads-wasm`
  directly via `cargo build --release --target wasm32-unknown-unknown` plus
  `wasm-opt -Oz`, then bundle the type-checked
  [wasmRuntime.ts](../../packages/core/scripts/wasmRuntime.ts) into a URL-free
  `pkg/syncGlue.js`; [emitInlineWasm.ts](../../packages/core/scripts/emitInlineWasm.ts)
  writes base64-inlined `pkg/inline.js` (full core) and `pkg/page/inline.js`
  (`page-only` slim build), along with a thin `pkg/tearleads_wasm.js` re-export
  shim for local loaders.
  `@tearleads/core/wasm` initializes synchronously across Node, Bun, and the
  published `@tearleads/client-sdk` package; Capacitor
  ([vite.config.ts](../../packages/app-capacitor/vite.config.ts)) and Electrobun
  ([rendererEnvironment.ts](../../packages/app-electrobun/src/rendererEnvironment.ts))
  alias `@tearleads/core/wasm` to `@tearleads/core/page-wasm`
  (`pkg/page/inline.js`). Cloudflare Workers alias `@tearleads/core/wasm` to
  [worker/core/index.ts](../../packages/api/src/worker/core/index.ts) using a
  static full `.wasm` import, and the production web build to
  [webCoreTransport.ts](../../packages/app-web/src/page-core/webCoreTransport.ts),
  which downloads `pkg/page/tearleads_page_wasm_bg.wasm` before the app starts.
  All transports use `wasmRuntime.ts` (`createWasmTransport` and
  `createIsolatedWasmTransport`), which zeroizes linear memory and
  re-instantiates the module after a `WebAssembly.RuntimeError` trap. Local API
  Worker deploys
  ([sentryBuild.sh](../../packages/api/scripts/sentryBuild.sh)) build
  `@tearleads/core` via Turbo before `wrangler deploy --dry-run`, requiring the
  mise-pinned Rust and `binaryen` toolchain (or a prebuilt `packages/core/pkg`
  with `TEARLEADS_CORE_USE_PREBUILT_WASM=1`).
- **Secret isolation and zeroization across FFI**: secret-bearing Protobuf
  fields are annotated with `[(tearleads.core.v1.zeroize) = true]` in `.proto`;
  [`build_zeroize.rs`](../../packages/core/crates/tearleads-proto/build_zeroize.rs)
  generates `Zeroize`, `ZeroizeOnDrop`, and `Drop` automatically for Rust,
  `tearleads-wasm` zeroizes both owned request buffers and `tearleads_wasm_free`
  response buffers in WASM linear memory, and
  [rpc.ts](../../packages/core/src/rpc.ts) decodes responses with
  `readUnknownFields: false` and copies every decoded `Uint8Array` on
  `bytes`-bearing schemas (`schemaMayContainBytes` in
  [rpcWire.ts](../../packages/core/src/rpcWire.ts)) onto an isolated
  `ArrayBuffer` before zeroizing request and response wire buffers so public
  and secret keys never share a backing buffer. See
  [Core host runtime & binary ABI contract](core-host-runtime-contract.md) for
  the full cross-language ABI, option, OSS-isolation, and `HostEffect` rules.
- **Generated service boundaries**: define unary Protobuf `service` RPCs in
  [proto](../../packages/core/proto/), one file per service beside the shared
  RPC envelope in
  [rpc.proto](../../packages/core/proto/tearleads/core/v1/rpc.proto).
  [build.rs](../../packages/core/crates/tearleads-proto/build.rs) generates Rust
  handler traits and binary RPC dispatchers; each service implements its trait
  in its own file under
  [handlers](../../packages/core/crates/tearleads-core/src/handlers/), where
  [mod.rs](../../packages/core/crates/tearleads-core/src/handlers/mod.rs)
  routes a method to its service with one line per service. Follow
  [adding a service](../../packages/core/README.md#adding-a-service).
  [protocGenTearleads.ts](../../packages/core/scripts/protocGenTearleads.ts)
  generates synchronous TypeScript clients under
  [generated](../../packages/core/src/generated/), emitting `isWellFormed()`
  Unicode checks automatically for fields annotated with
  `[(require_well_formed) = true]`. Avoid hand-rolled per-method boilerplate;
  layer thin wrappers (such as
  [pqcClient.ts](../../packages/core/src/pqcClient.ts),
  [envelopeClient.ts](../../packages/core/src/envelopeClient.ts), and
  [identityClient.ts](../../packages/core/src/identityClient.ts)) only for host
  CSPRNG defaults or transport-boundary response invariants, and export only
  the hardened wrapper factory (not the raw generated factory) from
  [index.ts](../../packages/core/src/index.ts).
- **Native C ABI contract (`tearleads-native` across desktop and
  mobile)**: `crates/tearleads-native` exposes the unified C ABI library for
  Electrobun desktop (`@tearleads/core/native`,
  [`nativeHost.ts`](../../packages/app-electrobun/src/bun/nativeHost.ts)),
  Capacitor iOS (`TearleadsNative.xcframework` staticlib + C header, built by
  [`buildMobileNative.sh`](../../packages/core/scripts/buildMobileNative.sh)),
  and Capacitor Android (`libtearleads_native.so` + C JNI shim
  [`tearleads_jni.c`](../../packages/core/mobile/android/tearleads_jni.c) ->
  `libtearleads_native_jni.so`). `tearleads_native_dispatch_rpc` reuses all
  generated Protobuf clients, while bulk AES-256-GCM / `.tbu` chunk AEAD,
  POSIX-guarded SQLite with write-guard callbacks, and native OS keychain calls
  use direct C symbols. All C ABI symbols and `NATIVE_ABI_VERSION` are declared
  once in [native-abi.json](../../packages/core/native-abi.json), checked at
  Rust compile time by
  [tearleads-native/build.rs](../../packages/core/crates/tearleads-native/build.rs)
  plus an exhaustiveness unit test, and generated to both
  [generatedNativeAbi.ts](../../packages/core/src/generatedNativeAbi.ts) and
  [tearleads_native.h](../../packages/core/include/tearleads_native.h) by
  [generateNativeAbi.ts](../../packages/core/scripts/generateNativeAbi.ts)
  (enforced in CI via `lint:native-abi:fresh`). See
  [Rust core architecture](rust-architecture.md) for the workspace crate map.
- **Schema governance & OSS isolation**: `buf lint` enforces Protobuf style;
  [checkProtoGenerated.sh](../../packages/core/scripts/checkProtoGenerated.sh)
  and
  [checkNativeAbiGenerated.sh](../../packages/core/scripts/checkNativeAbiGenerated.sh)
  verify committed TypeScript bindings match
  [proto](../../packages/core/proto/) and
  [native-abi.json](../../packages/core/native-abi.json).
  [checkOssBilling.ts](../../packages/core/scripts/checkOssBilling.ts)
  (`check:oss-billing`) and
  [checkOssProto.ts](../../packages/core/scripts/checkOssProto.ts)
  (`check:oss-proto`) verify `--no-default-features` Rust/WASM/native binaries
  and the OSS TypeScript generation profile contain zero commercial billing,
  Stripe, or RevenueCat symbols.

## 5. Build profiles and profiling

- **Cargo profiles** in [Cargo.toml](../../packages/core/Cargo.toml):
  - `release` (`opt-level = "z"`, `lto = true`, `codegen-units = 1`,
    `panic = "abort"`): ships `tearleads-wasm` under the gzip ceiling.
  - `release-native` (`inherits = "release"`, `opt-level = 3`): builds
    `tearleads-native` (`buildNative.sh`) and `tearleads-bench`
    (`bun run perf:rust-native`) for throughput.
  - `test`: compiles dependencies and `tearleads-core` at `opt-level = 3`,
    because tests spend most of their time in cryptography. Debug assertions
    and overflow checks stay on, and the other workspace crates stay
    unoptimized, because CI compiles them again on every run. SQLite itself is
    always built at level 2 by `tearleads-sqlite/build.rs`.
  - `profiling` (`inherits = "release-native"`, `debug = true`,
    `strip = false`): symbolicated native CPU sampling via
    `bun run --cwd packages/core profile:rust -- --filter <op> --duration-ms 5000`
    or `cargo test --profile profiling --no-run` under `sample`, `xctrace`,
    `perf`, or `samply`.
  - `wasm-profiling` (`inherits = "release"`, `debug = true`, `strip = false`):
    preserves `custom:name` symbols for
    `bun run perf:wasm-size -- --symbols`.
- **Profiling workflows**: follow the `rust-core-optimization` skill and
  [rust-core-benchmarks.md](../../packages/performance/rust-core-benchmarks.md)
  to capture WASM size diffs (`perf:wasm-size`), native latency and heap churn
  (`perf:rust-native`), WASM cold-init and FFI overhead breakdown
  (`perf:rust-core -- --ffi-profile --native`), and native vs WASM comparisons
  (`perf:rust-core -- --native`).

## 6. Maintainability conventions

These rules apply to all crates under [`packages/core`](../../packages/core/),
especially `tearleads-engine` and `tearleads-runtime`:

- **Feature-folder module layout**: organize Rust modules by domain concept
  (e.g. `documents/`, `containers/`, `org/`, `auth/`, `sync/`, `backup/`) with
  tests beside the code they cover. Directory names must satisfy
  [`.ls-lint.yml`](../../.ls-lint.yml) (no underscores, so Rust module folders
  use single lowercase alphanumeric words). Keep file-move PRs separate from
  logic edits.
- **WASM-safe trust-boundary typing**:
  - Keep [`tearleads-core::keying`](../../packages/core/crates/tearleads-core/src/keying/)
    on its single `JsValue` verification layer so the Rust core, Cloudflare
    Workers (`@tearleads/api`), and Lean verification vectors execute one
    shared verifier surface without split-brain or `serde::Deserialize`
    code-size bloat. Only widen a `tearleads-core` verifier's return type to a
    typed struct when a verifier currently returns `()` and forces
    `tearleads-engine` to re-extract fields from raw `&Value`.
  - Do not pass unverified `serde_json::Value` across verification boundaries
    in `tearleads-engine` with only a variable name asserting it was checked.
    Prefer zero-cost `#[repr(transparent)]` or private-constructor `Verified*`
    wrapper types whose constructors stay private to the verifier. Non-wire
    `&Value` and `&[Value]` function parameters under
    [`tearleads-engine/src/sync`](../../packages/core/crates/tearleads-engine/src/sync/)
    and
    [`tearleads-engine/src/admin`](../../packages/core/crates/tearleads-engine/src/admin/)
    (outside explicit wire, HTTP, JSON-parse, and WebSocket-codec boundary
    modules) are ratcheted downward in
    [`sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
    (`rustNonWireValueParams`) via `bun run lint:source-shape`. That scanner
    counts `fn` parameter lists only, not struct fields, so moving an
    unverified `&Value` parameter into a context-struct field does not count
    as trust-boundary progress and must be rejected in review.
  - Prefer concrete, non-generic newtypes for identifiers and hashes
    (`DocumentId`, `OrganizationId`, `BlobId`, `ContainerId`, `ManifestHash`,
    `PrincipalId`, `StateHash` in
    [`tearleads-engine/src/sync/ids.rs`](../../packages/core/crates/tearleads-engine/src/sync/ids.rs))
    over raw `&str` when multiple IDs travel together.
  - Avoid adding `serde::Deserialize` derives or generic `impl AsRef<str>`
    monomorphization bloat to WASM-linked crates (`tearleads-engine`,
    `tearleads-runtime`); protect the gzip ceilings in
    [`buildEngineWasm.sh`](../../packages/core/scripts/buildEngineWasm.sh).
  - Replace long parameter lists with context structs instead of adding
    `#[allow(clippy::too_many_arguments)]`. Existing exemptions are ratcheted
    downward in
    [`sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
    via `bun run lint:source-shape`.
- **`Debug` of structs with secrets**: list what it shows with
  `tearleads_core::debug_fields!`, and do not derive it. A field that is not
  listed is not shown.
- **Narrow visibility (`pub(crate)` by default)**: keep items in
  `tearleads-engine` and `tearleads-runtime` `pub(crate)` unless another
  workspace crate calls them. Keeping the public surface minimal lets `rustc`'s
  `dead_code` and `unreachable_pub` lints catch production functions that only
  tests call.
- **Single runtime test path**: test `tearleads-runtime` through
  `dispatch_engine_proto_with_state` rather than adding new test-only JSON
  command wrappers or parallel slice-invalidation paths.
- **PR review checklist**: when reviewing Rust core diffs, explicitly check for
  unnecessary new `pub` exports in `tearleads-engine`/`tearleads-runtime`,
  unverified `serde_json::Value` crossing a trust boundary, new
  `too_many_arguments` suppressions, and production functions called only by
  tests.
- **Doc hygiene**: avoid hard-coding volatile crate, table, or line counts in
  hand-written prose; track open audit items in GitHub issues and archive
  finished migration audits.
