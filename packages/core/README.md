# @tearleads/core

Sans-I/O Rust protocol and cryptography core cross-compiled to WebAssembly with
Protobuf-generated TypeScript bindings.

## Layout

| Path | Responsibility |
| --- | --- |
| `proto/tearleads/core/v1/` | Core trust-kernel Protobuf v3 schemas (`rpc.proto` + one file per service) |
| `proto/tearleads/client/v1/` | Client-engine Protobuf v3 schemas (`engine.proto`, `sync.proto`, `backup.proto`, `persistence.proto`) |
| `proto/tearleads/engine/v1/` | Stateful client-engine Protobuf v3 schemas (`system.proto`, `blobs.proto`, `thumbnails.proto`, `slices.proto`, `backup.proto`, `vfs.proto`, `sync_types.proto`, `sync.proto`, `remote_types.proto`, `remote.proto`, `containers.proto`, `documents.proto`, `documents_blame.proto`, `sessions.proto`, `queries_types.proto`, `queries.proto`, `org.proto`) compiled into `&mut self` Rust handler traits and dispatchers. Cargo feature `dev-services` adds the handlers of `vfs.proto` and of the seeding commands; the app's engine file is built without it |
| `proto/tearleads/engine/billing/v1/` | Optional commercial billing Protobuf v3 schema (`billing.proto`) compiled into Rust only when Cargo feature `billing` is enabled |
| `proto/tearleads/viewmodels/v1/` | Headless slice-scoped ViewModel Protobuf v3 schemas (`documents.proto`, `runtime.proto`, `slices.proto`, `slices_history.proto`, `viewmodel.proto`) |
| `crates/tearleads-proto/` | Generated Rust message types, service handler traits, and RPC dispatchers (`protox` + `prost-build`), plus `Drop` zeroization for secret-bearing messages |
| `crates/tearleads-core/` | Pure, Sans-I/O Rust crypto and protocol trust kernel (no WASM/JS/I/O) |
| `crates/tearleads-client/` | Pure, Sans-I/O Rust client engine, core I/O port traits (`StoragePort`, `HttpPort`, `WebSocketPort`, `ClockPort`, `RngPort`, `BulkCryptoPort`, `HostCapabilityPort`), canonical SQLite schema catalog + append-only migrations runner (`schema`, drift-checked against `generated/database/sqlite.json`), typed SQLite repositories (`repos`: security checkpoints, transparency log pins, global & org-scoped identity pins, organization founders & grant retirements, containers, watermarks, intents, notices, security incidents, documents, history/compaction, attachments, FTS5 search, and calendar), and domain state machines (no WASM/UI) |
| `crates/tearleads-viewmodels/` | UI-framework-agnostic, slice-scoped ViewModel layer (`documents`, `runtime`, `slice`, `slices`, `store`: `SliceId`, `SliceRevision`, `ViewModelSession`, zero WASM/DOM/UI) |
| `crates/tearleads-engine/` | Native + `wasm32` Rust client engine runtime uniting Loro CRDT documents (`crdt`: deterministic peer IDs, full-history snapshots, version vectors, structured document shape), document projectors (`projectors`: titles, field/row validation, secret-filtered search, calendar extraction, `contact_projection`), single-savepoint SQLite projection materialization (`materializer`), encrypted blob store v2 (`blobs`: chunked AES-256-GCM + RFC 2898 PBKDF2-HMAC-SHA256 + random-access range reads over an in-memory buffer `BlobStorePort`), end-to-end `.tbu` v19 backup export/restore (`backup`: chunked codec, principal-identity & DDL validation, security-anchor merge, purge-conflict `security_incidents` recording, blob rollback undo, FTS5 rebuild), mountable Virtual Filesystem projection & in-place sync-ready note updates (`vfs`), atomic multi-log transparency proof enforcement & dual-pin CAS commitment (`transparency`: pin capture, savepoint-composed verification, `security_incidents` recording, and freshness gating), and imperative sync primitives (`sync`: actor-bound HTTP transport with `202` prep-retry, `/events` WebSocket codec & ticket resolver, PQC/AEAD/HKDF signer & opener, ML-DSA-87 challenge auth, user identity pinning, user device-chain verification & key-epoch recovery, and principal policy sync). Kept outside `tearleads-wasm` so `tearleads-wasm` preserves `0` host imports and zero `wasm-bindgen` |
| `crates/tearleads-runtime/` | Target-neutral stateful Rust client runtime (`unsafe_code = "forbid"`) over `tearleads-engine`, `tearleads-client`, `tearleads-core`, and `tearleads-viewmodels`: `EngineHostCallbacks`, `WasmEngineState`, Protobuf `tearleads.engine.*` command dispatch, once-per-instance encrypted blob keys, step-driven Sans-I/O `WasmSyncRuntime`, and live SQLite-backed ViewModel slices, shared by `tearleads-engine-wasm`, `tearleads-native`, `tearleads-sim`, and `tearleads-fuzz` |
| `crates/tearleads-engine-wasm/` | Thin `wasm32-wasip1` co-located browser Dedicated Worker ABI wrapper (`build:engine-wasm`, `@tearleads/core/engine-wasm`) around `tearleads-runtime` with zero `wasm-bindgen` glue, a 6-symbol `extern "C"` export boundary (`tearleads_engine_proto_call`), 5 synchronous `tearleads_host` imports, and the binary `host_sql_exec` / `host_blob_op` frame codec wired to in-worker `sqlite3.wasm` (`opfs-sahpool`) and synchronous blob storage |
| `crates/tearleads-wasm/` | Thin `wasm32-unknown-unknown` 6-symbol `extern "C"` FFI boundary routing core, client, and ViewModel namespaces (zero `wasm-bindgen`, zero host imports) |
| `crates/tearleads-ffi/` | Native-target host FFI boundary and non-`wasm32` `NativeHostRuntime` / `NativeBulkCrypto` composition (zero `wasm-bindgen`, zero `unsafe`) backing `tearleads-native` for desktop, mobile, and Bun FFI hosts |
| `crates/tearleads-sqlite/` | Native `SQLite3MultipleCiphers` driver (`StoragePort` + JSON query executor + POSIX VFS enforcing `0600` mode, symlink refusal, and temp-file refusal) for non-`wasm32` hosts |
| `crates/tearleads-native/` | Native C ABI v7 library (`cdylib` / `rlib`, plus `--crate-type staticlib` via `buildMobileNative.sh` for iOS) exposing `tearleads-sqlite`, unified Rust engine handles (`openNativeMemoryEngine`, `openNativePersistentEngine`, `NativeEngineHost.callRawProto`, `createEngineProtoClients`, `createAsyncEngineProtoClients`, and `createAsyncEngineHost`), an in-process Rust `NativeSyncDriver` with event polling and bounded headless background sync (`tearleads_native_engine_enable_native_sync`, `tearleads_native_engine_poll_events`, `tearleads_native_engine_run_background_sync`, `tearleads_native_engine_cancel_background_sync`), `tearleads-ffi` RPC dispatch, `NativeBulkCrypto` AEAD, and native OS keychain storage (macOS Security.framework, Windows Credential Manager, and Linux pure-Rust D-Bus Secret Service) to Bun FFI callers (`@tearleads/core/native`), Electrobun desktop, and Capacitor iOS (`TearleadsNative.xcframework`) / Android (`libtearleads_native_jni.so`) builds; exports are compile-time checked against [`native-abi.json`](native-abi.json) |
| `crates/tearleads-host/` | Reusable native Rust host runtime (`test:host`) providing production `NativeHttpPort` (`ureq` + `rustls` with `ring` + `WebPKI` roots + cross-origin Bearer refusal), `NativeWebSocketPort` (`tungstenite` + `rustls` + non-blocking frame polling), `NativeClock`/`NativeRng`, OS Keychain/Secret Service multi-identity `RecoveryKeyStore`, cross-process `StoreLock` + HKDF-derived `NativeAccountStore` (`ChaCha20` SQLite + HMAC-named encrypted `DiskBlobStore`), and OS-disk VFS tree export (`vfs_export_tree`) wrapping `tearleads-engine::vfs` for CLI, desktop, mobile, and FUSE/`FileProvider` hosts |
| [`crates/tearleads-cli/`](crates/tearleads-cli/README.md) | Standalone zero-Bun native Rust `tearleads` CLI binary (`test:cli-rust`, `build:cli-rust`, `scripts/packageCliBinary.sh`) over `tearleads-host`, `tearleads-engine`, `tearleads-client`, and `tearleads-core`, implementing OS Keychain identity lifecycle (`login`/`register`/`identities`/`switch`/`logout`), ML-DSA-87 authenticated account queries (`whoami`/`orgs` with mandatory `POST /auth/logout` revocation and `--key-stdin`/`--api-url`), local encrypted folder listing (`ls`), `.tbu` v19 backup/inspect/restore (`backup`/`restore`), lock-guarded storage inspection/cleanup (`storage`), and VFS inspection/export/in-place note updates (`fs`) |
| `crates/tearleads-bench/` | Native Rust microbenchmark and counting-allocator heap/peak-memory profiler (`bench:rust`, `profile:rust`, root `perf:rust-native`) covering `tearleads-core`, `tearleads-ffi`, `tearleads-client`, `tearleads-viewmodels`, `tearleads-sqlite`, and `tearleads-engine` (schema migration, editing, reads, and ViewModel slices through the `tearleads-native` C ABI; document sync through `tearleads-sim`) |
| `crates/tearleads-fuzz/` | Single-`check!()` Bolero property/fuzz harnesses (`test:fuzz` and `fuzz:libfuzzer` via `runLibfuzzer.sh`), deterministic UTF-8 `.hex` seed corpora (`seeds/`), Lean 4 backup-anchor/UTF-16, sync-adoption/fold, and HTTP-slot vector replays (`lean_backup_vectors.rs`, `lean_sync_vectors.rs`, `lean_http_slot_vectors.rs`), and Kani proof harnesses (`kani_proofs*.rs`, verified under CBMC by `check:kani` / `.github/workflows/kani-and-fuzz.yml` and sampled by Bolero in `cargo test`) without adding bytes to `tearleads-wasm` |
| `crates/tearleads-sim/` | Pure-Rust seeded deterministic multi-device and adversarial-API sync simulator (`test:sim`, also run in `test:rust` with Bolero schedule fuzzing) driving real `SyncEngine`, `tearleads-sqlite` ChaCha20 databases, and `loro` documents under partitions, crashes, clock skew, and dishonest-API faults while asserting TLA+ safety invariants, and running the app's engine runtime to assert its ViewModel slices and [request budgets](../../docs/sync/rust-sync-engine-and-simulator.md#the-apps-runtime-on-the-simulator) |
| `native-abi.json` | Single-source-of-truth C ABI manifest checked by `tearleads-native/build.rs` and rendered to [`src/generatedNativeAbi.ts`](src/generatedNativeAbi.ts) and [`include/tearleads_native.h`](include/tearleads_native.h) |
| `include/tearleads_native.h` | Generated C ABI header consumed by iOS `TearleadsNative.xcframework` and Android `tearleads_jni.c` |
| `mobile/android/tearleads_jni.c` | C JNI shim compiled into `libtearleads_native_jni.so` for Capacitor Android (`build:mobile:android`), verified with the host ASan/UBSan C harness (`mobile/android/tearleads_jni_test.c`) |
| `src/` | Generated Protobuf TypeScript codecs + synchronous service clients, minimal RPC transport, and `bun:ffi` native bridge (`@tearleads/core/native`) |
| `scripts/` | Direct `cargo` WASM builds (`buildWasm.sh`, `buildEngineWasm.sh`), native `cdylib` (`buildNative.sh`), mobile native (`buildMobileNative.sh`), standalone CLI binary packaging (`packageCliBinary.sh`), Kani verification (`runKani.sh`), hydrated `libFuzzer` runner (`runLibfuzzer.sh`, with its seed and target helper `libfuzzerCorpus.ts`), Miri ABI/buffer runner (`runMiri.sh`), ASan/UBSan/TSan + JNI C sanitizer runner (`runSanitizers.sh`), type-checked WASM runtime (`wasmRuntime.ts`), `@bufbuild/protoplugin` client generator, and Protobuf + native-ABI freshness scripts |

## Adding a service

Each service owns its files, so services added in parallel meet only at the
one-line steps. Keep those lists alphabetical. The four keying services exist
already: see [porting a keying verifier](#porting-a-keying-verifier).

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
5. **Zeroization**: annotate every secret or user-plaintext field (`string`,
   `bytes`, `optional`/`repeated` `string`/`bytes`, `string`/`bytes` `oneof`
   arms, or `map<K, string|bytes>`) with `[(tearleads.core.v1.zeroize) = true]`
   in `.proto`. [`build_zeroize.rs`](crates/tearleads-proto/build_zeroize.rs)
   generates `Zeroize`, `ZeroizeOnDrop`, and `Drop` automatically for Rust, and
   both generators reject unsupported field types.
6. **TypeScript**: run `generate:proto`, commit `src/generated`, and export
   `create<Name>ServiceClient` and its client type from
   [`src/index.ts`](src/index.ts) (when a service needs a hardened host wrapper
   for CSPRNG defaults or response invariants, export only the wrapper factory
   and the client type from `src/index.ts`). Stateful `tearleads.engine.*`
   services are handled in `tearleads-runtime` via
   `dispatch_engine_proto_with_state` and stay off `src/index.ts` so callers
   cannot wire them to the stateless `tearleads-wasm` transport. Commercial
   billing contracts live under `tearleads.engine.billing.v1` behind the Cargo
   `billing` feature (`default = ["billing"]`) and the isolated
   `@tearleads/core/engine-billing` TypeScript entrypoint
   ([`engineProtoBillingClients.ts`](src/engineProtoBillingClients.ts)); set
   `TEARLEADS_CORE_OSS=1` for `--no-default-features` builds, run
   `bun run --cwd packages/core check:oss-billing` to verify Rust/WASM/native
   OSS artifacts contain zero Stripe, RevenueCat, or billing symbols, and run
   `bun run --cwd packages/core check:oss-proto` to verify the OSS TypeScript
   generation profile (`generate:proto:oss`) emits zero billing terms and
   typechecks cleanly without `src/generated/tearleads/engine/billing/`.
   Annotate security-sensitive string fields with `[(require_well_formed) = true]`
   in Protobuf so generated clients reject lone UTF-16 surrogates automatically.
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
| `check_signed_name`, `parse_artifact_signer`, `device_signer_name` | Signed device names and the key one designates. |
| `MAX_CANONICAL_JSON_DEPTH` | 128 levels of arrays and objects. |

Canonical JSON has object keys in UTF-16 code unit order, strings and numbers
spelled as ECMAScript `JSON.stringify` spells them, and no whitespace. Reading
refuses, as `invalid_shape`, a repeated key, input after the value, nesting
past the depth limit, an escaped lone surrogate, and a number that reads as
negative zero or as no finite double. A `__proto__` key is an ordinary key.
The [vectors](crates/tearleads-core/src/canonical/vectors/) pin the bytes the
TypeScript serializer produced before the core replaced it.

The canonical module answers a refused input with a
[`KeyingVerificationError`](crates/tearleads-core/src/verification.rs): one
`KeyingVerificationCode` and a message. A refusal is an answer, not an RPC
error, so a response message holds either its result or a `KeyingRefusal`
([`keying.proto`](proto/tearleads/core/v1/keying.proto)), which
`KeyingVerificationError` converts into. `@tearleads/crypto` turns it back into
the error its callers catch
([`coreRefusal.ts`](../crypto/src/keying/core/coreRefusal.ts)). Reserve
`CoreError` for requests that are not well-formed at all.

## Porting a keying verifier

The keying verifiers of `@tearleads/crypto` move into
[`keying`](crates/tearleads-core/src/keying/mod.rs) one at a time. A port
accepts what its TypeScript accepted and refuses what it refused, with the same
error class, code, and message, checked in the same order. Its adapter in
`@tearleads/crypto` keeps the TypeScript function's name, signature, and
`async`.

### Where a port lives

| Service | Schema | Rust module | Handler | TypeScript client |
| --- | --- | --- | --- | --- |
| `DocumentKeyingService` | [`keying_document.proto`](proto/tearleads/core/v1/keying_document.proto) | [`keying/document/`](crates/tearleads-core/src/keying/document/mod.rs) | [`handlers/keying_document.rs`](crates/tearleads-core/src/handlers/keying_document.rs) | [`documentKeyingClient.ts`](../crypto/src/keying/core/documentKeyingClient.ts) |
| `ContainerKeyingService` | [`keying_container.proto`](proto/tearleads/core/v1/keying_container.proto) | [`keying/container/`](crates/tearleads-core/src/keying/container/mod.rs) | [`handlers/keying_container.rs`](crates/tearleads-core/src/handlers/keying_container.rs) | [`containerKeyingClient.ts`](../crypto/src/keying/core/containerKeyingClient.ts) |
| `PrincipalKeyingService` | [`keying_principal.proto`](proto/tearleads/core/v1/keying_principal.proto) | [`keying/principal/`](crates/tearleads-core/src/keying/principal/mod.rs) | [`handlers/keying_principal.rs`](crates/tearleads-core/src/handlers/keying_principal.rs) | [`principalKeyingClient.ts`](../crypto/src/keying/core/principalKeyingClient.ts) |
| `UserDeviceStateService` | [`keying_user_device.proto`](proto/tearleads/core/v1/keying_user_device.proto) | [`keying/device/`](crates/tearleads-core/src/keying/device/mod.rs) | [`handlers/keying_user_device.rs`](crates/tearleads-core/src/handlers/keying_user_device.rs) | [`userDeviceStateClient.ts`](../crypto/src/keying/core/userDeviceStateClient.ts) |

A schema that outgrows one file keeps its service where it is and moves a
family of messages into a file beside it, which the service's file imports:
[`keying_container_kek.proto`](proto/tearleads/core/v1/keying_container_kek.proto)
holds the container KEK messages of `ContainerKeyingService`,
[`keying_container_delete.proto`](proto/tearleads/core/v1/keying_container_delete.proto)
holds its container-deletion messages, and
[`keying_container_events.proto`](proto/tearleads/core/v1/keying_container_events.proto)
holds its access-event, referenced-principal-head, and identity-state messages.

A port adds RPCs and messages to its service's schema, functions and files to
its service's module, methods to its handler, and vector files under its
service's directory in
[`keying/vectors/`](crates/tearleads-core/src/keying/vectors/). The four
services are registered, so a port does not touch `lib.rs`, `handlers/mod.rs`,
`keying/mod.rs`, `src/index.ts`, or `keying.proto`. A directory name takes no
underscore here, so a module that outgrows its `mod.rs` adds files beside it,
and a handler's tests sit beside the handler (`keying_document_tests.rs`).
The other files of `keying/`, and `keying/core/` in `@tearleads/crypto`, are
shared: change one in a pull request of its own, and add a limit to
[`limits.rs`](crates/tearleads-core/src/keying/limits.rs) in the pull request
that first needs it.

### What crosses

- **An untrusted artifact** crosses as `ArtifactJson`: its JSON text and a note
  for each value the text cannot say.
  [`encodeArtifactJson`](../crypto/src/keying/core/artifactJson.ts) writes it and
  `keying::read_artifact` reads it as a `JsValue`, the JavaScript value it was.
  `undefined`, negative zero, a number that is not finite, a string or property
  name with a lone surrogate, and an object that is not plain all read as what
  the TypeScript reader saw, so the port refuses them as it did.
- **Trusted evidence**, a value another verifier already accepted, crosses as
  typed fields of the port's own request message, without signatures or
  public keys. Check a string with `isWellFormed()` before it crosses: a
  Protobuf `string` replaces a lone surrogate silently.
- **Keys and secrets** cross as `bytes`. A message that carries a secret gets a
  `Drop` impl in [`tearleads-proto`](crates/tearleads-proto/src/lib.rs).
- **A refusal** crosses as `KeyingRefusal`, which names the error class
  (`KeyingVerificationError`, `PrincipalPolicyValidationError`, or a plain
  `Error`), its code, and its message. In Rust, `keying::refuse(code, message)`
  is `throwVerification`; `refuse_error` and `refuse_principal_policy` are the
  other two. `keyingRefusalToError` and `throwCoreRefusal` rebuild the error.
- **A signature is never checked in the core.** Where the TypeScript checked
  one, the port calls `Obligations::require` and goes on as if it held. Its
  response carries `repeated SignatureObligation obligations` and
  `oneof outcome { <value> value; KeyingRefusal refusal }`, where the refusal is
  one reached after the last signature. A refusal reached before any signature
  is the whole answer, with no obligations.
  [`settleKeyingOutcome`](../crypto/src/keying/core/coreKeying.ts) checks the
  obligations in order through `signing/`, throws the refusal of the first that
  does not verify, and only then reads the outcome. Build a `Verified*` value
  from nothing but what it returns. It takes the check to use:
  `verifyHistorySignature.acceptedPrefixLength` where the TypeScript
  remembered and batched signatures, and `verify` on each otherwise.

### What a request may carry

The core never gives back memory a request grew it to, so an artifact is
bounded before it crosses:

- An adapter passes `encodeArtifactJson` the longest JSON text an artifact of
  its kind has when every collection in it is at its `@tearleads/validators`
  limit, and the refusal an artifact over those limits gets.
  `recordArtifactBound` is the bound of a record of scalar fields: 64 KiB.
- No artifact is longer than `MAX_KEYING_ARTIFACT_JSON_LENGTH` (512 KiB of
  UTF-16 code units, the code units its notes carry counted in), holds more
  than `MAX_KEYING_ARTIFACT_VALUES` (32,768) values, or needs more than
  `MAX_KEYING_ARTIFACT_NOTES` (64) notes. The core holds a request to the
  same three bounds and answers one over them with an RPC error.
- An artifact whose size has no limit does not cross whole. Hash it in pieces,
  as [`canonicalPieces.ts`](../crypto/src/keying/core/canonicalPieces.ts) does,
  or send it in bounded parts.

At those ceilings one request grows the core's memory to at most about 12 MiB
(11.6 MiB measured for the costliest shape found: 16,370 one-entry objects and
one long string, all in three-byte characters, through a verifier that copies
its artifact into what it hashes). The largest artifact a client writes, a
write header of about 430 KiB, takes 3.1 MiB, and a record at its 64 KiB bound
at most 1.9 MiB. An idle core holds 1.1 MiB.

Depth is counted from an artifact's root, and canonical JSON nests at most 128
levels. A value whose depth is its own, such as a free-form event body, gets
an `ArtifactJson` field of its own (`keying::read_artifacts`).

### What to build with

| Item | Use |
| --- | --- |
| `keying::read_artifact(message, field, verify)`, `read_artifacts` | Reads a request's artifacts and runs `verify` on them. A malformed artifact is a `CoreError`. |
| `JsValue`, `JsType`, `JsRecord`, `JsArray`, `JsString` | The artifact as a JavaScript value: `classify`, `as_string`, `as_number`, `as_array`, `as_record`, `is_null`, `is_undefined`; `JsRecord::get`, `entries`, `own_keys`. |
| [`keying::reader`](crates/tearleads-core/src/keying/reader.rs) | Every reader of `shared.ts` by its name in snake case: `assert_exact_keys`, `read_string`, `read_hash_string`, `read_positive_integer`, `read_signed_at`, `normalize_sorted_unique_array`, and the rest. A `*_value` function reads a value in hand. Integers are the `f64` the TypeScript reads. A set is keyed by a `SortKey`, built from the strings its TypeScript key is. |
| [`keying::enums`](crates/tearleads-core/src/keying/enums.rs) | `AccessEventType`, `ContainerAccessLevel`, and the other closed sets, with their `normalize_*` readers. |
| [`keying::signed_name`](crates/tearleads-core/src/keying/signed_name.rs) | `read_signed_name`, `read_writer_device_id`, `read_access_event_name`, `read_bundle_signer_device_id`. |
| `Draft`, `keying::domain_hash`, `domain_frame`, `canonical_text`, `normalize_canonical_json_value` | A payload as the TypeScript hands it to the serializer: build the object in the order the TypeScript writes it, from what readers returned. The guard refuses the first value JSON cannot say, in the serializer's words. |
| `Obligations`, `decode_canonical_signature`, [`keying::base64`](crates/tearleads-core/src/keying/base64.rs) | The signatures left to check, and canonical base64: the one spelling an artifact may give bytes in. |
| [`keying::limits`](crates/tearleads-core/src/keying/limits.rs) | The `@tearleads/validators` limits, held equal by `keyingLimits.test.ts`. |

A reader returns a string as a `JsString` and an integer as an `f64` because
the TypeScript reader accepts a string with a lone surrogate and a negative
zero, and refuses neither until it serializes them. A `JsString` compares,
sorts, and measures by its UTF-16 code units, as the string does in
JavaScript, so compare strings and not their `as_str()`, which spells a lone
surrogate as `U+FFFD`. Hand both to a `Draft` as they are and the port refuses
them where the TypeScript does. If a port accepts after a reader handed it
either, `read_artifact` turns its answer into an `invalid_shape` refusal:
neither is canonical JSON, so the TypeScript never accepted one it serialized.

The parsed text and its notes are private to
[`keying::artifact`](crates/tearleads-core/src/keying/artifact/mod.rs). A port
reaches an artifact only as a `JsValue` and serializes what it read only as a
`Draft`.

### Vectors

A port is held to its TypeScript by vectors recorded from it.

1. Before changing the TypeScript, write a test beside it that lists cases and
   calls [`expectKeyingVectorFile`](../crypto/src/keying/core/keyingVectors.testFixtures.ts)
   with them, and record:
   `KEYING_VECTORS=record bun test <the test>` (from `packages/crypto`). A case
   is an operation name and its arguments; include every refusal the
   verifier's tests and its fast-check properties reach, and
   [`fieldProbeCases`](../crypto/src/keying/core/keyingVectorProbes.testFixtures.ts)
   for each field. The file lands in `keying/vectors/<service>/`.
2. Replay it in the service's Rust tests with
   [`keying::vectors::replay`](crates/tearleads-core/src/keying/vectors.rs):
   `replay(include_str!(..), |operation, args| ..)` runs the port on each
   vector's arguments and asserts the recorded answer.
3. Port, switch the TypeScript function to the service client, and delete the
   TypeScript it replaces. The vector test now runs through the adapter and
   keeps holding it to the file. Do not record again.

In short, to port `verifyThing(input)`:

```text
1. crypto: thingVectors.test.ts with cases; KEYING_VECTORS=record bun test it; commit the .jsonl.
2. keying_<service>.proto: rpc VerifyThing(VerifyThingRequest) returns (VerifyThingResponse);
   request:  ArtifactJson thing = 1; typed fields for trusted evidence; bytes for keys.
   response: repeated SignatureObligation obligations = 1;
             oneof outcome { ThingVerified value = 2; KeyingRefusal refusal = 3; }
3. bun run --cwd packages/core generate:proto
4. keying/<service>/thing.rs:
   pub fn verify_thing(thing: JsValue<'_>, .., obligations: &mut Obligations) -> KeyingResult<Thing>
   - assert_exact_keys, read_*, normalize_* in the TypeScript's order, with its labels;
   - refuse(code, "the TypeScript's message") where it throws;
   - domain_hash / domain_frame over a Draft built in the TypeScript's property order;
   - obligations.require(signature, frame, public_key, refusal) where it verifies a signature.
5. keying/<service>/tests.rs: replay(include_str!("../vectors/<service>/thing.jsonl"), ..).
6. handlers/keying_<service>.rs: read_artifact(request.thing.as_ref(), "thing", |thing| ..)?;
   a refusal before any obligation is the outcome; one after travels with the obligations.
7. crypto adapter, same name and signature, still async:
   const response = client.verifyThing({ thing: encodeArtifactJson(input.thing, BOUND), .. });
   const value = await settleKeyingOutcome(response.obligations, response.outcome);
   return makeVerifiedThing({ ..built from value and the caller's evidence });
8. Delete the TypeScript verifier; keep its tests and the vector test unchanged.
9. cargo test, bun test in packages/crypto, check:fast; report the WASM size.
```

Where the core differs from the TypeScript it replaced, by construction:

- A lone surrogate in a refusal's message is `U+FFFD`, and a property name
  with one is ordered as that spelling of it is: after `U+E000` to `U+FFFC`
  where JavaScript orders it before them. So `assertExactKeys` may list such
  a name in another place, and of two refusals in one object the guard that
  sorts keys may give the other.
- An array's hole reads as `undefined`. `Array.prototype.map` skips a hole, so
  a TypeScript reader that maps passes one on where the port refuses the item.
- A property that is not enumerable is listed among an object's keys and
  reads as `undefined`, where the TypeScript reads its value.
- An artifact over its bound is refused where the TypeScript hashed any size.

No artifact read from JSON has a hole or a property that is not enumerable,
and none an honest client writes is over its bound.

## Commands

Local WASM builds require both targets installed via Rustup:
`rustup target add wasm32-unknown-unknown wasm32-wasip1`.

```sh
bun run --cwd packages/core generate:proto
bun run --cwd packages/core generate:native-abi
bun run --cwd packages/core lint:proto
bun run --cwd packages/core lint:proto:fresh
bun run --cwd packages/core lint:native-abi:fresh
bun run --cwd packages/core lint:rust
bun run --cwd packages/core lint:rust:deny
bun run --cwd packages/core build
bun run --cwd packages/core build:wasm
bun run --cwd packages/core build:engine-wasm
bun run --cwd packages/core build:native
bun run --cwd packages/core build:mobile:ios
bun run --cwd packages/core build:mobile:android
bun run --cwd packages/core bench:rust
bun run --cwd packages/core profile:rust -- --filter pqc --duration-ms 5000
bun run --cwd packages/core profile:wasm-size -- --symbols
bun run --cwd packages/core profile:wasm-size -- --engine --symbols
bun run --cwd packages/core build:cli-rust
bun run --cwd packages/core test:cli-rust
bun run --cwd packages/core test:fuzz
bun run --cwd packages/core check:kani
bun run --cwd packages/core check:miri
bun run --cwd packages/core check:sanitizers
bun run --cwd packages/core fuzz:libfuzzer
bun run --cwd packages/core test:host
bun run --cwd packages/core test:sim
bun run --cwd packages/core test:all
```

Cargo profiles in [`Cargo.toml`](Cargo.toml): `release` (`opt-level = "z"`) keeps
`tearleads-wasm` under the gzip size ceiling, `release-native` (`opt-level = 3`)
optimizes `tearleads-native` and `tearleads-bench` (`bun run perf:rust-native`)
for speed, `test` optimizes dependencies and `tearleads-core` so that the suites
run faster, `profiling` adds debug symbols on top of `release-native` for CPU
sampling (`profile:rust -- --filter <op> --duration-ms 5000` under `sample`,
`xctrace`, `perf`, or `samply`), `wasm-profiling` preserves symbols for
`profile:wasm-size -- --symbols` (`bun run perf:wasm-size`; default mode
measures the shipped `pkg/tearleads_wasm_bg.wasm` gate, while `--symbols`
reports crate/function attribution), and `fuzz` (`opt-level = 2`, `debug = 1`,
`debug-assertions = true`, `overflow-checks = true`) builds `tearleads-fuzz`
for `cargo-bolero` / `libFuzzer`, and `tearleads-sim` for the nightly search.

`fuzz:libfuzzer` discards what it finds unless `FUZZ_CORPUS_DIR` names a folder
to keep each target's corpus in. The nightly run keeps its corpus as the
`libfuzzer-corpus` artifact and starts from the one of the night before.

See [Rust core architecture](../../docs/developer/rust-architecture.md) for the
workspace topology,
[Rust repository standards](../../docs/developer/rust-standards.md) for the lint
policy, WASM binary hygiene rules, Protobuf canonicalization rule, and
[maintainability conventions](../../docs/developer/rust-standards.md#6-maintainability-conventions),
and
[Core host runtime & binary ABI contract](../../docs/developer/core-host-runtime-contract.md)
for the cross-language C ABI v7 / WASM, schema options, OSS isolation, and
7-effect sync driver specification.
