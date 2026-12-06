# @tearleads/tearleads-core

Sans-I/O Rust protocol and cryptography core cross-compiled to WebAssembly with
Protobuf-generated TypeScript bindings.

## Layout

| Path | Responsibility |
| --- | --- |
| `proto/` | Protobuf v3 wire and FFI schemas, linted with Buf |
| `crates/tearleads-proto/` | Rust Protobuf bindings compiled via `protox` and `prost-build` |
| `crates/tearleads-core/` | Pure, Sans-I/O Rust crypto and protocol logic (no WASM/JS/I/O) |
| `crates/tearleads-wasm/` | Thin `wasm32-unknown-unknown` `wasm-bindgen` FFI boundary |
| `src/` | Generated Protobuf TypeScript codecs and typed WASM wrapper |
| `scripts/` | WASM build and Protobuf codegen freshness scripts |

## Commands

```sh
bun run --cwd packages/tearleads-core generate:proto
bun run --cwd packages/tearleads-core lint:proto
bun run --cwd packages/tearleads-core lint:proto:fresh
bun run --cwd packages/tearleads-core lint:rust
bun run --cwd packages/tearleads-core lint:rust:deny
bun run --cwd packages/tearleads-core build
bun run --cwd packages/tearleads-core test:all
```

See [Rust repository standards](../../docs/developer/rust-standards.md) for the
lint policy, WASM binary hygiene rules, and Protobuf canonicalization rule.
