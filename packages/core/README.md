# @tearleads/core

Sans-I/O Rust protocol and cryptography core cross-compiled to WebAssembly with
Protobuf-generated TypeScript bindings.

## Layout

| Path | Responsibility |
| --- | --- |
| `proto/` | Protobuf v3 service and message schemas, linted with Buf |
| `crates/tearleads-proto/` | Generated Rust message types, service handler traits, and RPC dispatchers (`protox` + `prost-build`) |
| `crates/tearleads-core/` | Pure, Sans-I/O Rust crypto and protocol logic (no WASM/JS/I/O) |
| `crates/tearleads-wasm/` | Thin `wasm32-unknown-unknown` `wasm-bindgen` FFI boundary |
| `src/` | Generated Protobuf TypeScript codecs + synchronous service clients and minimal RPC transport |
| `scripts/` | WASM build, `@bufbuild/protoplugin` client generator, and Protobuf codegen freshness scripts |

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
