# Core Host Runtime & Binary ABI Contract

This specification defines the language-agnostic contract between any host
runtime (TypeScript/Bun, Electrobun desktop, Capacitor iOS/Android, or a future
Swift, Kotlin, Go, or Python SDK) and the Tearleads Rust core under
[`packages/core`](../../packages/core/README.md).

A conformant host provides only OS/runtime primitives (FFI transport, HTTP,
WebSocket, timers, and for browser WASM, synchronous SQLite/blob callbacks).
Cryptography, canonical JSON verification, CRDT projection, `.tbu` v19 backup
framing, ViewModel slice materialization, and sync state machines live
exclusively inside Rust.

## 1. Binary boundaries

| Surface | Artifact | ABI manifest / exports | Storage & crypto I/O |
| --- | --- | --- | --- |
| Native C ABI v7 (`tearleads-native`) | `libtearleads_native.{dylib,so}` / `tearleads_native.dll` / `TearleadsNative.xcframework` | [`native-abi.json`](../../packages/core/native-abi.json) → [`tearleads_native.h`](../../packages/core/include/tearleads_native.h) (`TEARLEADS_NATIVE_ABI_VERSION = 7`) | Direct POSIX ChaCha20 SQLite (`tearleads-sqlite`), disk blobs, OS keychain, hardware AEAD, in-process native sync driver |
| Co-located Engine WASM (`tearleads-engine-wasm`) | `tearleads_engine_wasm.wasm` (`wasm32-wasip1`, ≤ `2,512,000 B` gzip) | 6 `extern "C"` exports + 5 `tearleads_host` imports ([`wasm_abi.rs`](../../packages/core/crates/tearleads-engine-wasm/src/wasm_abi.rs)), zero `wasm-bindgen` | Synchronous in-worker `sqlite3.wasm` (`opfs-sahpool`) and dual-pack OPFS blob store |
| Stateless Core WASM (`tearleads-wasm`) | `tearleads_wasm_bg.wasm` (`wasm32-unknown-unknown`, ≤ `540,000 B` gzip) and `page/tearleads_page_wasm_bg.wasm` (`page-only`, ≤ `118,000 B` gzip) | 6 `extern "C"` exports (`tearleads_wasm_*`), 0 host imports, zero `wasm-bindgen` | Full build serves all `tearleads.core.v1`, `tearleads.client.v1`, and `tearleads.viewmodels.v1` RPCs ([`packages/api`](../../packages/api/), Node, Bun); `page-only` build serves only browser/renderer UI helpers (`app-web`, `app-capacitor`, `app-electrobun`) |

### Native C ABI v7 lifecycle and memory ownership

Every `tearleads_native_*` symbol in
[`tearleads_native.h`](../../packages/core/include/tearleads_native.h) obeys
these rules (status and JSON error envelopes apply to calls returning `int32_t`
with output-buffer parameters; `tearleads_native_abi_version`,
`tearleads_native_free`, `tearleads_native_engine_cancel_background_sync`, and
`*_close` do not write JSON envelopes):

1. **ABI version check**: Call `tearleads_native_abi_version()` on load and
   refuse libraries whose version differs from `TEARLEADS_NATIVE_ABI_VERSION`
   (`7`).
2. **Return status codes**
   ([`buffer.rs`](../../packages/core/crates/tearleads-native/src/buffer.rs)):
   - `0` (`STATUS_OK`): success; `(out_ptr, out_len)` holds the response bytes
     (or `(0, 0)` when empty). For `tearleads_native_dispatch_rpc` and
     `tearleads_native_engine_proto_call`, RPC-level errors still return
     `STATUS_OK` with `RpcResponse.error` populated in `(out_ptr, out_len)`.
   - `1` (`STATUS_ERROR`): FFI-level failure (null/invalid pointers, unknown
     handle, or poisoned engine lock) or domain/I/O error on direct non-RPC
     calls; `(out_ptr, out_len)` (or `(out_err_ptr, out_err_len)` on open calls)
     holds a UTF-8 JSON error envelope
     (`{"kind": "...", "message": "...", "sqliteMessage"?: "..."}`).
   - `2` (`STATUS_PANIC`): caught panic at the FFI boundary; `(out_ptr, out_len)`
     (or `(out_err_ptr, out_err_len)` on open calls) holds a UTF-8 JSON panic
     envelope. On a stateful engine handle, a caught panic poisons the instance
     mutex until the handle is closed and reopened.
3. **Zeroizing buffer ownership**: Every non-empty `(out_ptr, out_len)`
   allocated by the library MUST be released exactly once by calling
   `tearleads_native_free(ptr_addr, len)`. `tearleads_native_free` wipes the
   buffer via `zeroize` before freeing and treats `(0, 0)` as a no-op. Hosts
   MUST copy needed bytes out before freeing.
4. **Unified stateful engine handles**
   ([`engine_abi.rs`](../../packages/core/crates/tearleads-native/src/engine_abi.rs)):
   - Open an ephemeral in-memory engine with
     `tearleads_native_engine_open_memory` or a persistent ChaCha20-encrypted
     engine with `tearleads_native_engine_open_persistent` (passing `db_path`,
     32-byte `key`, `blob_dir`, and `guard_fn_addr`).
   - `guard_fn_addr` is either `0` (unguarded) or an `extern "C" fn() -> int32_t`
     trampoline returning `0` while writes are permitted and non-zero once a
     cross-process store lock is lost; the callback MUST stay valid until
     `tearleads_native_engine_close(handle)` returns. When native sync is
     enabled (`tearleads_native_engine_enable_native_sync`) or headless
     background sync runs (`tearleads_native_engine_run_background_sync`),
     `guard_fn_addr` MUST also be thread-safe (safe to invoke from arbitrary OS
     threads).
   - Invoke any `tearleads.engine.v1.*` (and commercial
     `tearleads.engine.billing.v1.*`) unary RPC through
     `tearleads_native_engine_proto_call` (taking `handle`, request slice, and
     `(out_ptr, out_len)`).
   - Invoke stateless core/client/ViewModel RPCs through
     `tearleads_native_dispatch_rpc`.
   - **In-process native sync & bounded background sync**
     ([`sync/abi.rs`](../../packages/core/crates/tearleads-native/src/sync/abi.rs)):
     - `tearleads_native_engine_enable_native_sync` (taking `handle`, config
       slice, and `(out_ptr, out_len)`) enables or disables the in-process Rust
       `NativeSyncDriver` (driving HTTP, WebSocket, and timer effects directly
       via `tearleads-host` while stripping `SyncStatus.effects` from
       `proto_call` responses) and writes `{"ok": true, "epoch": N}` (`N >= 1`
       when enabled, `0` when disabled). Disabling or reconfiguring is rejected
       while a sync session or transport operation is active (call `SyncLogout`
       or `ClearSession` first).
     - `tearleads_native_engine_poll_events` (taking `handle`,
       `expected_epoch`, `timeout_ms`, and `(out_ptr, out_len)`) blocks up to
       `timeout_ms` (clamped to `30,000` ms) and returns UTF-8 JSON
       `{"closed": bool, "epoch": N, "events": [...]}` containing `syncStatus`,
       `invalidateSlices`, `httpMetric`, `paymentRequired`, `syncError`, and
       `syncTrace` push events. Disabling, reconfiguring, or closing the handle
       advances or closes the queue epoch so callers polling an older
       `expected_epoch` immediately receive `closed: true` without draining
       events belonging to a newer epoch.
     - `tearleads_native_engine_run_background_sync` (taking `handle`, request
       slice, and `(out_ptr, out_len)`) runs one bounded, cancellable headless
       sync pass (`mode: "cold_start"` on an idle handle or `mode: "drain"` on
       an active handle) and returns a UTF-8 JSON summary (including any
       renewed auth token). `cold_start` accepts an optional
       `transparencyTrustManifestJson` string forwarded to `SyncInit`: absent,
       `null`, or `""` disables proof enforcement, any non-string or invalid
       manifest fails the run, and `drain` ignores the field (reusing the
       active session). External `proto_call` invocations on `handle` are
       rejected while `cold_start` owns the handle, and `cold_start` drops only
       the in-memory sync runtime on exit without running logout-only
       persistent storage cleanup.
     - `tearleads_native_engine_cancel_background_sync(handle)` wakes and
       cancels an in-progress `run_background_sync` call promptly.
   - Always close handles with `tearleads_native_engine_close(handle)` (returns
     `STATUS_OK` on first close, `STATUS_ERROR` on invalid/double close). Close
     cancels any active background sync, drains active `proto_call`s, joins the
     sync worker thread, and synchronously drops the SQLite handle and blob
     write guard even if a caller is still exiting `poll_events`.

### Browser WASM ABI (`tearleads-engine-wasm` and `tearleads-wasm`)

- Both WASM binaries expose 6 `extern "C"` symbols with zero `wasm-bindgen`
  glue:
  - `tearleads-engine-wasm`: `tearleads_engine_alloc`, `tearleads_engine_free`,
    `tearleads_engine_proto_call`, `tearleads_engine_result_len`,
    `tearleads_engine_version_ptr`, `tearleads_engine_version_len`.
  - `tearleads-wasm`: `tearleads_wasm_alloc`, `tearleads_wasm_free`,
    `tearleads_wasm_dispatch`, `tearleads_wasm_result_len`,
    `tearleads_wasm_core_version_ptr`, `tearleads_wasm_core_version_len`.
- Call flow: allocate request memory via `*_alloc`, copy encoded `RpcRequest`
  bytes in, and call `tearleads_engine_proto_call` / `tearleads_wasm_dispatch`.
  Dispatch **takes ownership of the request buffer** and zeroizes/frees it
  internally; the host MUST NOT call `*_free` on the request pointer after
  dispatch. Read the response length via `*_result_len`, copy response bytes
  out, and release the returned response pointer exactly once via `*_free`
  (which zeroizes linear memory before freeing).
- `tearleads-engine-wasm` imports 5 synchronous functions from module
  `tearleads_host` (`host_sql_exec`, `host_blob_op`, `host_last_len`,
  `host_now_ms`, `host_random_bytes`) so SQLite and OPFS blob operations run
  inside the same Dedicated Worker without async re-entrancy. See
  [host import frames](#host-import-frames-host_sql_exec-host_blob_op) and the
  [co-located browser Rust engine worker](client-sdk/co-located-engine-worker.md).
- Under `panic = "abort"`, a WASM trap (`WebAssembly.RuntimeError`) poisons the
  instance. For stateless `tearleads-wasm`,
  [`createWasmTransport`](../../packages/core/scripts/wasmRuntime.ts) zeroizes
  linear memory and instantiates a fresh module. For a trapped
  `tearleads-engine-wasm` Dedicated Worker, the host terminates and respawns the
  worker and re-opens SQLite/OPFS.

### Host import frames (`host_sql_exec`, `host_blob_op`)

Each call passes one request frame `(ptr, len)` and returns one response frame
that the host allocates with `tearleads_engine_alloc` (its length is read with
`host_last_len`). Frames are binary, version `2`, and encoded by
[`sql_codec.rs`](../../packages/core/crates/tearleads-engine-wasm/src/sql_codec.rs)
and decoded by
[`engineWasmCodec.ts`](../../packages/core/src/engine-wasm/engineWasmCodec.ts)
(and the reverse for responses). Integers are little-endian; `len` and `count`
are `u32`; `text` is `u32 len` + strict UTF-8; `bytes` is `u32 len` + raw
bytes.

| Frame | Layout |
| --- | --- |
| SQL request | `u8 version`, `text sql`, `u32 binding count`, then one `value` per binding |
| SQL response, ok | `u8 version`, `u8 status = 0`, `u64 rows affected`, `u32 column count`, one `text` name per column, `u32 row count`, then `row count × column count` `value` cells, row by row |
| SQL response, error | `u8 version`, `u8 status` (`1` busy, `2` I/O, `3` unavailable, `4` invalid input, `5` crypto failed, `6` storage full), `text message` |
| Blob request | `u8 version`, `u8 op` (`0` read, `1` write, `2` delete), `text storage key`, and for a write only, `bytes data` |
| Blob response | `u8 version`, `u8 status`: `0` done (write, delete), `1` data + `bytes data` (read), `2` not found (read), `3` error + `text message`, `4` storage full + `text message` |

A `value` is a `u8` tag and its payload: `0` null, `1` integer (`i64`),
`2` real (`f64`, finite), `3` `text`, `4` `bytes`.

- One request runs one statement through `exec` with positional bindings and
  returns every row; `rows affected` is the change in SQLite's total change
  count across it, so reads, `SAVEPOINT`, and `PRAGMA` report `0`.
- A SQLite adapter that offers `execInto` writes a statement's result into the
  response frame while SQLite steps it
  ([`engineWasmSqlResult.ts`](../../packages/core/src/engine-wasm/engineWasmSqlResult.ts)),
  so a row is never a JavaScript array of strings on the way. The worker's
  `sqlite3.wasm` backend does so for the statements it caches: it copies
  blobs and ASCII text of up to 256 bytes out of the SQLite heap and decodes
  only other text. The frame is the one `exec` rows encode to, byte for byte.
- Integers never pass through a JavaScript `number` unchecked: the host hands
  SQLite a `bigint` outside the safe-integer range and refuses a result
  `number` outside it. `sqlite3.wasm` returns whole-number reals as integers,
  which the host encodes as tag `1`.
- Both sides reject a frame that is truncated, has trailing bytes, declares a
  length or count past its end, carries another version, an unknown tag, op,
  or status, a non-finite real, or text that is not UTF-8. The host answers a
  malformed request with an error frame without touching SQLite or the blob
  store; the engine reports a malformed response as an I/O error.
- Request and response buffers can carry bindings, row data, storage keys, and
  blob plaintext, so they are wiped on every path: Rust sizes a request, writes
  it into one allocation, and zeroizes it and the response after decoding; the
  host wipes its copy of the request, the response it built, and every buffer
  that response outgrew. A blob binding the host passes to SQLite aliases the
  request, so an adapter that keeps it must copy it.
- A change to any layout bumps the version byte. Both codecs are held to the
  golden vectors in
  [`host_frame_vectors.jsonl`](../../packages/core/crates/tearleads-engine-wasm/testdata/host_frame_vectors.jsonl).

## 2. Protobuf RPC framing, errors, and buffer isolation

Every stateless and stateful RPC uses the envelope defined in
[`rpc.proto`](../../packages/core/proto/tearleads/core/v1/rpc.proto):

- **Request (`tearleads.core.v1.RpcRequest`)**:
  - `method`: fully qualified RPC name, e.g.
    `"tearleads.core.v1.PqcService/MlDsa87Sign"` or
    `"tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse"`.
  - `payload`: binary-encoded Protobuf request message (`[(zeroize) = true]`).
- **Response (`tearleads.core.v1.RpcResponse`)**:
  - `payload`: binary-encoded Protobuf response message (`[(zeroize) = true]`),
    or
  - `error` (`ErrorResponse`): `{ code: ErrorCode, message: string }`.

| `ErrorCode` | Value | Host meaning |
| --- | --- | --- |
| `ERROR_CODE_UNSPECIFIED` | `0` | Reserved sentinel; never returned by conformant handlers |
| `ERROR_CODE_DECODE_ERROR` | `1` | Malformed `RpcRequest` or method payload wire bytes |
| `ERROR_CODE_INVALID_ARGUMENT` | `2` | Semantically invalid field, empty required identifier, bad enum, or mode conflict |
| `ERROR_CODE_INTERNAL` | `3` | Unexpected storage, cryptographic, or runtime failure |
| `ERROR_CODE_UNIMPLEMENTED` | `4` | Unknown RPC method or commercial billing RPC invoked on an OSS build |
| `ERROR_CODE_NOT_FOUND` | `5` | Target container, document, session, or blob does not exist |
| `ERROR_CODE_RESOURCE_EXHAUSTED` | `6` | Hard limit or local storage capacity exceeded (e.g., `storage_full` from native/WASM `SQLITE_FULL`, OS `ENOSPC`/`EDQUOT`, or host-surfaced `QuotaExceededError` — including browser `opfs-sahpool` `xWrite` quota errors captured via `@tearleads/sqlite-worker/vfs-error` and attached as `Error.cause` in `coLocatedSqliteWasmBackend.ts`; blob/backup byte ceiling, `backup_session_limit`, VFS `TooLarge`, or ViewModel `CapacityExceeded`) |

**Buffer isolation rule**: Decoders MUST ignore unknown fields
(`readUnknownFields: false` in TypeScript) and copy decoded `bytes` fields onto
fresh owned buffers before zeroizing the raw `RpcRequest` and `RpcResponse`
wire slabs so returned secret keys and public keys never share a backing memory
allocation (see [`rpc.ts`](../../packages/core/src/rpc.ts) and
[`rpcWire.ts`](../../packages/core/src/rpcWire.ts)).

**Canonical signing rule**: Protobuf wire serialization is not canonical. Hosts
and engine code MUST NEVER hash or sign raw Protobuf bytes; cryptographic
digests and signatures cover explicit domain-separated canonical frames computed
inside `tearleads-core`.

## 3. Custom Protobuf field options

Two custom `google.protobuf.FieldOptions` extensions in
[`rpc.proto`](../../packages/core/proto/tearleads/core/v1/rpc.proto) drive
cross-language safety code generation:

### `[(tearleads.core.v1.require_well_formed) = true]` (extension `50001`)

- Applies to security-sensitive `string` fields (identifiers, canonical JSON
  inputs, passphrases, hashes, document text).
- Host languages whose native strings allow unpaired UTF-16 surrogates
  (JavaScript/TypeScript, Java/Kotlin, Objective-C/Swift `NSString`, C#) MUST
  reject lone surrogates (`!str.isWellFormed()` in JS/TS) *before* UTF-8
  encoding so two distinct host strings can never silently collapse to `U+FFFD`
  and collide under a cryptographic commitment.
- Generated TypeScript clients
  ([`protocGenTearleads.ts`](../../packages/core/scripts/protocGenTearleads.ts))
  emit these checks automatically and throw `ErrorCode.INVALID_ARGUMENT` without
  crossing FFI.

### `[(tearleads.core.v1.zeroize) = true]` (extension `50002`)

- Marks every field carrying secret key material, auth tokens, recovery phrases,
  or sensitive user plaintext / opaque signed payloads.
- Supported field shapes: `bytes`, `string`, `optional`/`repeated`
  `bytes`/`string`, `bytes`/`string` `oneof` arms, and `map<K, string|bytes>`
  (zeroizes values). Unsupported field types (integers, bools, enums, messages)
  are rejected at codegen time by both Rust and TypeScript generators.
- **Rust**:
  [`build_zeroize.rs`](../../packages/core/crates/tearleads-proto/build_zeroize.rs)
  inspects the compiled `FileDescriptorSet`, propagates zeroization transitively
  through parent messages, and emits `Zeroize`, `ZeroizeOnDrop`, and `Drop`
  automatically (verified in
  [`tearleads-proto/src/tests.rs`](../../packages/core/crates/tearleads-proto/src/tests.rs)).
- **TypeScript & future hosts**: TypeScript validates annotated fields at
  codegen time, wipes intermediate secret `Uint8Array` buffers in `finally`
  blocks (including on mapper throw), and zeroes `RpcRequest`/`RpcResponse` wire
  buffers in [`rpc.ts`](../../packages/core/src/rpc.ts). Future language
  generators MUST read extension `50002` from the `FileDescriptorSet` and wipe
  mutable secret byte buffers on drop/close.

## 4. OSS vs. commercial billing isolation profile

All core cryptography, local SQLite/Loro storage, VFS, `.tbu` backups, sync,
auth, containers, and organization workflows live in OSS Protobuf packages
(`tearleads.core.v1`, `tearleads.client.v1`, `tearleads.viewmodels.v1`,
`tearleads.engine.v1`).

`EngineVfsService` (`vfs.proto`) and the seeding commands
(`SeedLocalContinuity`, `SeedLocalSyncRefusals`, `SeedVerifyLocal` of
`EngineRemoteWorkflowService`) are for tests, development, the demo, and native
hosts. Cargo feature `dev-services` of `tearleads-runtime` (forwarded by
`tearleads-engine-wasm`) adds their handlers, and `tearleads-native` always
turns it on. So
[`buildEngineWasm.sh`](../../packages/core/scripts/buildEngineWasm.sh) builds two
engine files, each with a size limit of its own:

- `pkg/engine/`, without the feature: what the app, the `@tearleads/client-sdk`
  package, and nearly all tests use. It answers those calls with
  `ERROR_CODE_UNIMPLEMENTED`.
- `pkg/engine-dev/`, with the feature: for the demo site and `bun run dev`.

Commercial billing and RevenueCat/Stripe remote workflows live exclusively in:

- **Schema**:
  [`packages/core/proto/tearleads/engine/billing/v1/billing.proto`](../../packages/core/proto/tearleads/engine/billing/v1/billing.proto)
  (`EngineBillingService`: `ResolveBillingView`, `RemoteBillingWorkflow`,
  `RemoteRootBillingAdmin`).
- **Rust**: gated behind Cargo feature `billing` (`default = ["billing"]`).
  Building with `--no-default-features` (or `TEARLEADS_CORE_OSS=1`) compiles
  zero billing schemas, handlers, or strings; dispatching any
  `tearleads.engine.billing.v1.*` method returns `ERROR_CODE_UNIMPLEMENTED`.
- **TypeScript**: isolated behind the `@tearleads/core/engine-billing` subpath
  ([`engineProtoBillingClients.ts`](../../packages/core/src/engineProtoBillingClients.ts)).
  Running `bun run --cwd packages/core generate:proto:oss` omits
  `src/generated/tearleads/engine/billing/` entirely.
- **CI gates**:
  - `bun run --cwd packages/core check:oss-billing`
    ([`checkOssBilling.ts`](../../packages/core/scripts/checkOssBilling.ts))
    runs `--no-default-features` Cargo tests across 11 OSS workspace crates
    (`tearleads-proto`, `tearleads-client`, `tearleads-ffi`, `tearleads-engine`,
    `tearleads-runtime`, `tearleads-engine-wasm`, `tearleads-native`,
    `tearleads-host`, `tearleads-cli`, `tearleads-sim`, `tearleads-fuzz`),
    builds all 4 OSS binaries (`tearleads_wasm.wasm`,
    `tearleads_engine_wasm.wasm`, `libtearleads_native.*`, `tearleads` CLI),
    and asserts **0** ASCII matches for `stripe`, `revenuecat`, or `billing`.
  - `bun run --cwd packages/core check:oss-proto`
    ([`checkOssProto.ts`](../../packages/core/scripts/checkOssProto.ts))
    runs `buf generate --exclude-path` into a scratch directory, verifies zero
    billing strings and byte equality against committed OSS generated files,
    and compiles the OSS TypeScript core surface under `@tsconfig/strictest`
    (including `exactOptionalPropertyTypes`).

## 5. Sans-I/O sync driver and the 7 `HostEffect` rules

Stateful sync and remote workflows never open sockets or spawn threads inside
Rust. Step-driven RPCs on `EngineSyncService`, `EngineRemoteWorkflowService`,
`EngineBillingService` (`RemoteBillingWorkflow`, `RemoteRootBillingAdmin`), and
sync-coupled container/document mutations return a `SyncStatus` message
containing an ordered list of `HostEffect` values
([`sync_types.proto`](../../packages/core/proto/tearleads/engine/v1/sync_types.proto));
local/utility RPCs (`ClearRemoteSyncState`, `TakeRemoteWorkflowResult`,
`SeedLocal*`, `SeedVerifyLocal`, `ResolveBillingView`) return their own typed
responses without `SyncStatus`. The host executes each effect asynchronously and
delivers results back via `EngineSyncService`:

| `HostEffect` | Host action | Feedback RPC | Required invariants |
| --- | --- | --- | --- |
| `send_http` (`SendHttpEffect`) | Execute HTTP request (`method`, `url`, `headers`, optional raw `body` bytes) | `SyncDeliverHttpResponse` or `SyncDeliverHttpError` with matching `request_id` | Preserve raw response body bytes, status code, and headers verbatim; refuse sending Bearer auth off the configured `api_origin` as defense in depth (enforced by [`NativeHttpPort`](../../packages/core/crates/tearleads-host/src/http_port.rs) alongside engine-built same-origin URLs); never silently retry non-idempotent requests; report failures via `SyncDeliverHttpError` setting `response_rejected = true` when the host refused a received response (e.g., size limit) and `false` for transport failures |
| `connect_web_socket` (`ConnectWebSocketEffect`) | Open WebSocket to `url` (contains single-use ticket, `[(zeroize) = true]`) | `SyncOnWsOpen`, `SyncOnWsFrame`, `SyncOnWsClose` | Never log the ticket URL; close any superseded socket before opening the replacement, and deliver none of its events after that, including queued ones |
| `send_web_socket` (`SendWebSocketEffect`) | Transmit text or binary frame on the active WebSocket | `SyncOnWsClose` if send fails | Preserve exact text/binary frame type |
| `close_web_socket` (`CloseWebSocketEffect`) | Close active WebSocket with optional `code` and `reason` | `SyncOnWsClose` once closed | Idempotent if already closed |
| `schedule_timer` (`ScheduleTimerEffect`) | Schedule single-shot timer `(timer_id, delay_ms)` | `SyncOnTimer(timer_id)` when due | Scheduling an existing `timer_id` replaces the previous deadline; never fire a cancelled timer |
| `cancel_timer` (`CancelTimerEffect`) | Cancel pending timer `timer_id` | None | Idempotent if already fired or unknown |
| `invalidate_slices` (`InvalidateSlicesEffect`) | Notify UI / subscribers for each canonical slice key in `slice_keys` | Subscribers re-query `EngineSliceService/GetSliceSnapshot` | Coalesce duplicate notifications per tick; never drop a slice key |

### Concurrency classes, session renewal, and secret workflow claims

- **Declarative workflow execution policies & HTTP slots**: Every remote
  operation declares its execution policy in
  [`remote_operations.rs`](../../packages/core/crates/tearleads-runtime/src/remote/remote_operations.rs)
  (mirrored for non-Rust hosts in
  [`workflow-policies.json`](../../packages/core/crates/tearleads-runtime/workflow-policies.json))
  using
  [`WorkflowExecutionPolicy`](../../packages/core/crates/tearleads-client/src/sync/workflow_policy.rs)
  (`LocalOnly` / `"local"`, `ForegroundConcurrent` / `"concurrent"`,
  `ForegroundExclusive` / `"exclusive"`, `PreemptAll` / `"preempt"`) and is
  admitted through
  [`http_slots.rs`](../../packages/core/crates/tearleads-client/src/sync/http_slots.rs).
  See
  [`SyncHttpSlotConcurrency.md`](../../formal/tla/document-sync/SyncHttpSlotConcurrency.md)
  for the TLA+ and Lean-proved admission rules:
  - Background discovery and intent replay run concurrently with up to
    `MAX_FOREGROUND_CONCURRENT_HTTP` foreground reads, while at most one
    read-model pass runs per organization.
  - Exclusive workflows (`ForegroundExclusive`) drain background work under a
    2-second renewable drain lease (`EXCLUSIVE_DRAIN_LEASE_MS`); when a call
    returns `sync_http_busy`, hosts retry periodically (e.g., every 25 ms) so the
    lease renews until in-flight work settles.
  - `PreemptAll` (`logout`) cancels all in-flight operations and reports
    terminal outcomes to every foreground waiter.
- **Automatic session renewal (`SESSION_STANDING_RENEWING`)**: When the server
  returns `401 session_refresh_required`,
  [`session_renewal.rs`](../../packages/core/crates/tearleads-runtime/src/auth/session_renewal.rs)
  pauses new authenticated work (`SessionGate::RenewalPending`), reports
  `SessionStanding = SESSION_STANDING_RENEWING` (hosts MUST NOT initiate
  interactive sign-in while renewing), signs in again once in-flight requests
  drain using the enrolled device key, and installs the refreshed token. Once
  renewed, `SyncStatus.renewed_session_workflow_id` is populated and the host
  collects the new session via `TakeRemoteWorkflowResult` using its previously
  held token as `claim_token`. If automatic renewal cannot recover,
  `SessionStanding` transitions to `SESSION_STANDING_SIGN_IN_REQUIRED` and the
  host must sign in interactively.
- **One-shot sensitive workflow claims (`TakeRemoteWorkflowResult`)**: Remote
  workflows that yield secrets (`secret`, `otpauthUri`, `recoveryCodes`,
  `deviceToken`) redact those
  fields from broadcast `SyncStatus.last_workflow_result`. Callers MUST supply a
  random `claim_token` nonce (16–256 chars, `[(zeroize) = true]`) on the
  initiating RPC and retrieve the unredacted payload exactly once via
  `EngineRemoteWorkflowService/TakeRemoteWorkflowResult(workflow_id, claim_token)`
  (verified in constant time).

## 6. Typed Protobuf fields vs. opaque wire JSON artifacts

All RPC operations, mode flags, identifiers, binary keys, and structured inputs
across `tearleads.engine.v1` and `tearleads.engine.billing.v1` use typed
Protobuf fields (zero `params_json` catch-all strings).

A narrow set of `*_json` fields intentionally carry **opaque HTTP wire JSON
objects** that originate from or are signed for the REST API. Hosts treat these
fields as opaque JSON without mutating key names or schema structure:

- **Request field** (`pairing_session_handoff_json`): carries both
  `[(require_well_formed) = true]` and `[(zeroize) = true]`.
- **Workflow result payload** (`data_json` on `TakeRemoteWorkflowResultResponse`
  and `RemoteWorkflowResult`, the `remote_workflow` arm of
  `SyncWorkflowResult`): carries `[(zeroize) = true]`.

## 7. Native C ABI vs. WASM runtime trade-offs

| Dimension | Native C ABI v7 (`tearleads-native`) | Co-located Engine WASM (`tearleads-engine-wasm`) |
| --- | --- | --- |
| Primary hosts | Bun CLI, Electrobun desktop, Capacitor iOS/Android, future native SDKs | Web browsers (`app-web`), Capacitor browser dev shell |
| SQLite & blobs | Native `SQLite3MultipleCiphers` (ChaCha20, POSIX `0600` + symlink/temp-file refusal) and disk blobs inside Rust | In-worker `sqlite3.wasm` (`opfs-sahpool`) + OPFS `TLB2` dual-pack blobs via 5 `tearleads_host` imports |
| Concurrency / isolation | Cross-process `StoreLock` + `guard_fn_addr` write guard | Multi-tab Web Locks + `BroadcastChannel` leader election |
| Read transactions | A file database locks around each statement outside a transaction, so `GetContainer`, `SearchDocuments`, and `ReadDocument` each run their statements in one read transaction ([`read_transaction.rs`](../../packages/core/crates/tearleads-runtime/src/read_transaction.rs)); `ListDocuments` is one statement and needs none; an in-memory engine does not | None: the host does not ask for them (`EngineHostCallbacks::locks_per_statement` is `false`) |
| Bundle / memory budget | `release-native` (`opt-level = 3`), hardware AES-NI / NEON | `release` (`opt-level = "z"`) + `wasm-opt -Oz`, ≤ `2,512,000 B` gzip |
| Panic / trap behavior | `catch_unwind` returns `STATUS_PANIC` (`2`) without terminating process; stateful handle mutex remains poisoned until closed and reopened | `panic = "abort"` traps WASM instance; host wipes stateless memory and re-instantiates or terminates/respawns the engine worker |

## 8. Checklist for adding a new host language binding

1. **Generate Protobuf codecs** from
   [`packages/core/proto/`](../../packages/core/proto/) (`core/v1`,
   `client/v1`, `viewmodels/v1`, `engine/v1`, plus optional `engine/billing/v1`
   only in commercial builds). Enforce field options `50001`
   (`require_well_formed`) and `50002` (`zeroize`).
2. **Bind `tearleads_native.h`** (checking `tearleads_native_abi_version() == 7`
   and releasing every output buffer via `tearleads_native_free`).
3. **Implement the unary `RpcRequest` / `RpcResponse` transport** with isolated
   response buffers, `ErrorCode` mapping, and zeroization of wire buffers on
   every exit path.
4. **Implement the 7-effect sync loop** (`send_http`, `connect_web_socket`,
   `send_web_socket`, `close_web_socket`, `schedule_timer`, `cancel_timer`,
   `invalidate_slices`) respecting `workflow-policies.json` and `sync_http_busy`
   retries.
5. **Pass offline, OSS, and live-API black-box conformance suites**:
   - Rust C ABI v7 offline conformance (default + `--no-default-features` OSS
     builds):
     [`conformance_offline.rs`](../../packages/core/crates/tearleads-native/tests/conformance_offline.rs)
     and
     [`backup.rs`](../../packages/core/crates/tearleads-native/tests/conformance-helpers/backup.rs)
     (also exercised by `bun run --cwd packages/core check:oss-billing`).
   - TypeScript/Bun WASM ↔ Native Protobuf parity conformance:
     [`protoConformance.test.ts`](../../packages/core/src/protoConformance.test.ts)
     (`bun run --cwd packages/core test:ts`).
   - Live-API black-box conformance (Rust C ABI + TypeScript
     `NativeEngineHost` drivers implementing the 7-effect loop and asserting
     HTTP, realtime WebSocket lifecycle, and slice invalidation against
     `@tearleads/api`):
     [`conformance_live_api.rs`](../../packages/core/crates/tearleads-native/tests/conformance_live_api.rs)
     and
     [`protoLiveApiConformance.test.ts`](../../packages/core/src/protoLiveApiConformance.test.ts)
     via `bun run test:rust-live-api`.
