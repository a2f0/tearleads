# @tearleads/core

Sans-I/O Rust protocol and cryptography core cross-compiled to WebAssembly with
Protobuf-generated TypeScript bindings.

## Layout

| Path | Responsibility |
| --- | --- |
| `proto/tearleads/core/v1/` | Protobuf v3 schemas in one package, linted with Buf: [`rpc.proto`](proto/tearleads/core/v1/rpc.proto) holds the RPC envelope and error codes, and each service has its own file |
| `crates/tearleads-proto/` | Generated Rust message types, service handler traits, and RPC dispatchers (`protox` + `prost-build`), plus `Drop` zeroization for secret-bearing messages |
| `crates/tearleads-core/` | Pure, Sans-I/O Rust crypto and protocol logic (no WASM/JS/I/O): one module per domain and one [handler](crates/tearleads-core/src/handlers/) file per service |
| `crates/tearleads-wasm/` | Thin `wasm32-unknown-unknown` `wasm-bindgen` FFI boundary |
| `src/` | Generated Protobuf TypeScript codecs + synchronous service clients and minimal RPC transport |
| `scripts/` | WASM build, `@bufbuild/protoplugin` client generator, and Protobuf codegen freshness scripts |

## Adding a service

Each service owns its files, so services added in parallel meet only at the
one-line steps. Keep those lists alphabetical.

1. **Schema**: add `proto/tearleads/core/v1/<name>.proto` in package
   `tearleads.core.v1`, defining `<Name>Service` and its messages. Both
   generators discover the file. Never renumber or rename a published field
   or method.
2. **Domain module**: add `crates/tearleads-core/src/<name>.rs` with the pure
   logic and its tests, and one `pub mod <name>;` line in
   [`lib.rs`](crates/tearleads-core/src/lib.rs).
   [`hash.rs`](crates/tearleads-core/src/hash.rs) and
   [`canonical.rs`](crates/tearleads-core/src/canonical.rs) already exist for
   their services to extend.
3. **Handler**: add `crates/tearleads-core/src/handlers/<name>.rs` implementing
   the generated `<Name>ServiceHandler` for a `pub(super) struct <Name>Handler`
   with `type Error = CoreError`. Test it through
   `handlers::testing::rpc_call`, which takes the fully qualified method name.
4. **Dispatch**: in
   [`handlers/mod.rs`](crates/tearleads-core/src/handlers/mod.rs) add
   `mod <name>;` and one `route_services!` line:
   `dispatch_<name>_service => <name>::<Name>Handler,`.
5. **Zeroization**: add a `Drop` impl in
   [`tearleads-proto`](crates/tearleads-proto/src/lib.rs) for every message
   that carries a secret.
6. **TypeScript**: run `generate:proto`, commit `src/generated`, and export
   `create<Name>ServiceClient` and its client type from
   [`src/index.ts`](src/index.ts).
7. **Benchmark**: give the slice's
   [benchmark suite](../performance/rust-core-benchmarks.md#migrating-a-suite)
   its Rust arm.

## Commands

```sh
bun run --cwd packages/core generate:proto
bun run --cwd packages/core lint:proto
bun run --cwd packages/core lint:proto:fresh
bun run --cwd packages/core lint:rust
bun run --cwd packages/core lint:rust:deny
bun run --cwd packages/core build
bun run --cwd packages/core test:all
```

See [Rust repository standards](../../docs/developer/rust-standards.md) for the
lint policy, WASM binary hygiene rules, and Protobuf canonicalization rule.
