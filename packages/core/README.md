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
   A module that outgrows one file keeps its parts in a directory of the same
   name, as [`canonical`](crates/tearleads-core/src/canonical/) does.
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

## Canonical JSON and keying refusals

Every keying hash and signature covers canonical JSON, and
[`canonical`](crates/tearleads-core/src/canonical.rs) is the one place that
produces it. A keying verifier written in Rust builds on these:

| Item | Use |
| --- | --- |
| `parse_canonical_json(&str) -> Result<CanonicalJson<'_>, KeyingVerificationError>` | Read a JSON text. Strings the text spells without an escape are borrowed from it. |
| `CanonicalJson`, `CanonicalObject`, `CanonicalNumber` | The value: `as_str`, `as_number`, `as_bool`, `as_array`, `as_object`, `is_null`; `CanonicalObject::get` and `entries`; `CanonicalObject::from_entries` and `From` impls to build one in code. |
| `CanonicalJson::write_canonical(&mut String)`, `to_canonical_string()`, `canonicalize_json(&str)` | Write canonical JSON. |
| `KeyingHashDomain` (`ALL`, `as_str`, `parse`) | The closed list of hash domains. `@tearleads/crypto` mirrors it; add a domain here first. |
| `encode_domain_payload(domain, &payload) -> Vec<u8>` | The bytes a signature covers. |
| `keying_domain_hash(domain, &payload) -> [u8; 32]` | SHA-256 of those bytes. |
| `compare_canonical_strings(&str, &str) -> Ordering` | UTF-16 code unit order. Sort every set a hash covers with it; `str` order differs for supplementary characters. |
| `check_signed_name`, `parse_artifact_signer`, `device_signer_name`, `same_artifact_signer_device` | Signed device names and the key one designates. |
| `MAX_CANONICAL_JSON_DEPTH` | 128 levels of arrays and objects. |

Canonical JSON has object keys in UTF-16 code unit order, strings and numbers
spelled as ECMAScript `JSON.stringify` spells them, and no whitespace. Reading
refuses, as `invalid_shape`, a repeated key, input after the value, nesting
past the depth limit, an escaped lone surrogate, and a number that reads as
negative zero or as no finite double. A `__proto__` key is an ordinary key.
The [vectors](crates/tearleads-core/src/canonical/vectors/) pin the bytes the
TypeScript serializer produced before the core replaced it.

A verifier answers a refused input with a
[`KeyingVerificationError`](crates/tearleads-core/src/verification.rs): one
`KeyingVerificationCode` and a message. A refusal is an answer, not an RPC
error, so a response message holds either its result or a `KeyingRefusal`
([`keying.proto`](proto/tearleads/core/v1/keying.proto)), which
`KeyingVerificationError` converts into. `@tearleads/crypto` turns it back into
the error its callers catch
([`coreRefusal.ts`](../crypto/src/keying/core/coreRefusal.ts)). Reserve
`CoreError` for requests that are not well-formed at all.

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
