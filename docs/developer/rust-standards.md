# Rust, WASM, and Protobuf standards

This document defines the maintenance standards for the Rust, WebAssembly, and
Protobuf core under [`packages/core`](../../packages/core/).

## 1. Git, binary, and CI policy

- **Zero committed binaries**: `agent-tool.json` sets
  `"binaries": { "allow": [] }`. Compiled artifacts (`target/`, `pkg/`,
  `*.wasm`) stay gitignored and are built from source in CI or local builds.
- **Scoped CI (`core` job)**: [ci.yml](../../.github/workflows/ci.yml) runs the
  Rust, WASM, and Protobuf checks in its conditional `core` job whenever
  [core](../../packages/core/) or shared toolchain files
  change, keeping TS-only pull requests free of Rust compilation overhead while
  gating `CI gate` on every core change.
- **Disk space cleanup**: Rust `target/` and `wasm-pack` `pkg/` directories can
  grow to several gigabytes across parallel checkouts. Use
  `bun run agent-tool space --builds --apply` to purge them per checkout, and
  `--machine` when `~/.cargo/registry/{cache,src}` needs trimming.

## 2. Toolchain pinning

- Pin Rust, `wasm-pack`, `binaryen` (`wasm-opt`), `buf`, and `cargo-deny` in
  root [`.mise.toml`](../../.mise.toml) and lock cross-platform checksums in
  [`mise.lock`](../../mise.lock) (format 4).
- Commit [Cargo.lock](../../packages/core/Cargo.lock) alongside
  `bun.lock` for deterministic builds.

## 3. Rust linting and safety baseline

Workspace-level lints live in
[Cargo.toml](../../packages/core/Cargo.toml) under `[workspace.lints]`
and every member crate opts in via `[lints] workspace = true`:

- **Memory and panic safety**:
  - `unsafe_code = "forbid"` across the workspace.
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
- **Dual-target Clippy**:
  - Run `bun run --cwd packages/core lint:rust` to check `rustfmt`,
    host `clippy --workspace --all-targets`, and
    `clippy -p tearleads-wasm --target wasm32-unknown-unknown`.
- **Supply-chain and license hygiene (`deny.toml`)**:
  - `bun run --cwd packages/core lint:rust:deny` checks RustSec
    advisories, an explicit OSI license allowlist, banned/wildcard dependencies,
    and crates.io-only sources.

## 4. WASM and Protobuf conventions

- **Sans-I/O core**: keep domain logic in the
  [tearleads-core crate](../../packages/core/crates/tearleads-core/)
  with zero WASM/JS/OS I/O dependencies so it tests natively at full speed,
  stays portable to native targets, and remains clean for formal verification
  (such as Lean 4 extraction).
- **Narrow Protobuf FFI**: `crates/tearleads-wasm` exposes a minimal
  bytes-in / bytes-out `dispatch` entrypoint. Untrusted input returns
  structured `ErrorResponse` payloads instead of panicking; out-of-memory traps
  under `panic = "abort"` still require the host to re-instantiate the module.
- **Canonical signing rule**: Protobuf wire encoding is not canonical. Never
  hash or sign raw Protobuf bytes; always compute cryptographic digests and
  signatures over explicit domain-separated, length-prefixed canonical frames.
- **Multi-runtime WASM loading**: build with `wasm-pack --target web` plus
  `wasm-opt -Oz` so Cloudflare Workers can use `initSync({ module })` with a
  static `.wasm` import while web, Capacitor, Electrobun, and Bun hosts load
  from bytes or URL.
- **Generated service boundaries**: define unary Protobuf `service` RPCs in
  [proto](../../packages/core/proto/).
  [build.rs](../../packages/core/crates/tearleads-proto/build.rs) generates Rust
  handler traits and binary RPC dispatchers, while
  [protocGenTearleads.ts](../../packages/core/scripts/protocGenTearleads.ts)
  generates synchronous TypeScript clients under
  [generated](../../packages/core/src/generated/). Avoid hand-rolled per-method
  boilerplate; layer thin helpers (such as
  [pqcClient.ts](../../packages/core/src/pqcClient.ts)) only for host CSPRNG
  defaults or transport-boundary response invariants.
- **Schema governance**: `buf lint` enforces Protobuf style;
  [checkProtoGenerated.sh](../../packages/core/scripts/checkProtoGenerated.sh)
  verifies committed TypeScript bindings under
  [generated](../../packages/core/src/generated/) match
  [proto](../../packages/core/proto/).
