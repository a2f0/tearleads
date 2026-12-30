# Rust core architecture and host topologies

[`packages/core`](../../packages/core/README.md) is the Rust workspace
([`Cargo.toml`](../../packages/core/Cargo.toml)) that powers Tearleads'
cryptography, keying verifiers, client state machines, ViewModels, native
SQLite/storage bindings, target-neutral stateful client runtime, co-located
browser engine worker, deterministic simulator, and standalone native CLI. For
lint, safety, and binary-hygiene rules, see [Rust standards](rust-standards.md);
for the binary ABI, schema options, and 7-effect host runtime specification, see
[Core host runtime & binary ABI contract](core-host-runtime-contract.md).

![Three-tier map of the Rust workspace crates under packages/core across pure Sans-I/O crates, runtime engines and verification crates, and four delivery topologies: tearleads-wasm, tearleads-engine-wasm, tearleads-native, and tearleads-host plus tearleads-cli.](../diagrams/rust-core-and-hosts.svg)

## Workspace crates

| Layer | Crate | `unsafe_code` | Role |
| --- | --- | --- | --- |
| Contracts & core | [`tearleads-proto`](../../packages/core/crates/tearleads-proto/) | `forbid` | Generated Protobuf types, handler traits, RPC dispatchers, and `Drop` zeroization |
| Contracts & core | [`tearleads-core`](../../packages/core/crates/tearleads-core/) | `forbid` | Pure Sans-I/O crypto and protocol trust kernel (ML-KEM-1024, ML-DSA-87, canonical JSON, keying verifiers, BIP39) |
| Contracts & core | [`tearleads-client`](../../packages/core/crates/tearleads-client/) | `forbid` | Pure Sans-I/O client engine: I/O port traits, canonical SQLite schema & append-only migrations ([`schema/`](../../packages/core/crates/tearleads-client/src/schema/)), repositories, `.tbu` v19 header framing, and domain state machines |
| Contracts & core | [`tearleads-viewmodels`](../../packages/core/crates/tearleads-viewmodels/) | `forbid` | Headless slice-scoped ViewModels (`documents`, `runtime`, `slice`, `slices`, `store`) backed by `viewmodels/v1/*.proto` schemas |
| Runtime engines | [`tearleads-engine`](../../packages/core/crates/tearleads-engine/) | `forbid` | Native + `wasm32` client runtime: Loro CRDT, document projectors ([`tearleads-client/src/projectors/`](../../packages/core/crates/tearleads-client/src/projectors/) via [`projectors/`](../../packages/core/crates/tearleads-engine/src/projectors/)), FTS5 materializer, encrypted blob store v2, `.tbu` v19 backup/restore, VFS projection/note updates, and `SyncEngine` |
| Runtime engines | [`tearleads-runtime`](../../packages/core/crates/tearleads-runtime/) | `forbid` | Target-neutral stateful client runtime: `EngineHostCallbacks`, `WasmEngineState`, Protobuf `tearleads.engine.*` RPC command dispatch, live SQLite-backed ViewModel slice materializers, and `WasmSyncRuntime` shared by `tearleads-engine-wasm`, `tearleads-native`, `tearleads-sim`, and `tearleads-fuzz` |
| Runtime engines | [`tearleads-sqlite`](../../packages/core/crates/tearleads-sqlite/) | `deny` | Native `SQLite3MultipleCiphers` (`sqlite3mc-src` 208.0, ChaCha20) driver and POSIX VFS (`0600` mode, symlink and temp-file refusal) |
| Runtime engines | [`tearleads-ffi`](../../packages/core/crates/tearleads-ffi/) | `forbid` | Shared Protobuf RPC router (`dispatch_bytes`, used by both `tearleads-wasm` and `tearleads-native`) plus non-`wasm32` `NativeHostRuntime` and hardware-accelerated `NativeBulkCrypto` |
| Delivery boundaries | [`tearleads-wasm`](../../packages/core/crates/tearleads-wasm/) | `deny` | `wasm32-unknown-unknown` 6-symbol `tearleads_wasm_*` Protobuf RPC modules (`0` host imports): full core (`tearleads_wasm_bg.wasm`, ≤ 540,000 B gzip) and slim `page-only` helpers (`page/tearleads_page_wasm_bg.wasm`, ≤ 118,000 B gzip) |
| Delivery boundaries | [`tearleads-engine-wasm`](../../packages/core/crates/tearleads-engine-wasm/) | `deny` | Thin `wasm32-wasip1` co-located worker ABI wrapper around `tearleads-runtime`: 6 `tearleads_engine_*` exports (`tearleads_engine_proto_call`), 5 synchronous `tearleads_host` imports, and the binary SQL/blob host frame codec (≤ 2,447,000 B gzip) |
| Delivery boundaries | [`tearleads-native`](../../packages/core/crates/tearleads-native/) | `deny` | Native C ABI v7 shared/static library (`native-abi.json`, [`tearleads_native.h`](../../packages/core/include/tearleads_native.h)) exposing SQLite, AEAD, OS keychain, unified Rust engine handles, and the in-process native sync / background sync driver for Electrobun and Capacitor iOS/Android builds |
| Delivery boundaries | [`tearleads-host`](../../packages/core/crates/tearleads-host/) | `forbid` | Reusable native host runtime (`ureq` TLS HTTP, `tungstenite` WS, `StoreLock`, OS keychain, `NativeAccountStore`, mountable VFS) |
| Delivery boundaries | [`tearleads-cli`](../../packages/core/crates/tearleads-cli/README.md) | `forbid` | Standalone zero-Bun native Rust `tearleads` CLI binary over `tearleads-host` and `tearleads-engine` |
| Verification & perf | [`tearleads-sim`](../../packages/core/crates/tearleads-sim/) | `forbid` | Seeded deterministic multi-device and dishonest-API sync simulator asserting TLA+ safety invariants, and the app's engine runtime on the same server, asserted on its slices and request budgets |
| Verification & perf | [`tearleads-fuzz`](../../packages/core/crates/tearleads-fuzz/) | `forbid` | Bolero property/fuzz harnesses, Lean 4 backup-anchor/UTF-16, sync-adoption/fold, and HTTP-slot vector replays, and Kani proof harnesses |
| Verification & perf | [`tearleads-bench`](../../packages/core/crates/tearleads-bench/) | `deny` | Native microbenchmarks, from core primitives to the engine command bus and document sync, and counting-allocator heap/peak-memory profiler |

## Four host topologies

1. **Core WASM (`tearleads-wasm` — `@tearleads/core/wasm` and
   `@tearleads/core/page-wasm`)**: zero host imports, compiled in two
   profiles from one crate:
   - **Full core (`pkg/tearleads_wasm_bg.wasm` / `pkg/inline.js`)**: handles
     all synchronous Protobuf RPCs for `tearleads-core`, `tearleads-client`,
     and `tearleads-viewmodels`; statically imported on Cloudflare Workers
     ([`packages/api/src/worker/core/index.ts`](../../packages/api/src/worker/core/index.ts))
     and inlined for Node, Bun, tests, and the published
     `@tearleads/client-sdk` npm package.
   - **Slim page helpers (`pkg/page/tearleads_page_wasm_bg.wasm` /
     `pkg/page/inline.js`, Cargo feature `page-only`)**: routes only the
     stateless browser/renderer helper RPCs (`DocumentProjectorService` in
     `State` mode, `SliceViewModelService`, the 7 stateless
     `RuntimeViewModelService` methods, `ClassifyDatabaseErrorChain`,
     `ParseBackupFileHeader`, `HashService/Sha256`, `IdentityService`
     seed-phrase normalization/validation and `UserIdentityBundleFingerprint`,
     and `UserDeviceStateService/ParseDevicePairingToken`), stripping PQC,
     envelope, keying verification, transparency, canonical/HMAC/streaming-hash
     helpers, non-`State` document extractors, and stateful ViewModel
     sessions. Downloaded as [a file of its
     own](../../packages/app-web/README.md#the-page-core) by the production web
     app and inlined into Capacitor and Electrobun renderer WebViews.
2. **Co-located Engine WASM (`tearleads-engine-wasm` —
   `@tearleads/core/engine-wasm`)**: browser Dedicated Worker runtime
   (`engine-worker.js` + `tearleads_engine_wasm.wasm`) co-locating
   `tearleads-engine`, `sqlite3.wasm` (`opfs-sahpool`), live
   SQLite-backed ViewModel slices, and a `TLB2` dual-pack OPFS blob store.
   Wired into `app-web` (precached in the service worker and served from a
   directory named by its content) and Capacitor's non-native browser dev shell
   via `AppHostConfig.createEngineClient`. See
   [Co-located browser Rust engine worker](client-sdk/co-located-engine-worker.md).
3. **Native C ABI v7 (`tearleads-native` — `@tearleads/core/native`)**: built
   from one manifest ([`native-abi.json`](../../packages/core/native-abi.json))
   into both
   [`generatedNativeAbi.ts`](../../packages/core/src/generatedNativeAbi.ts)
   and the C header
   [`include/tearleads_native.h`](../../packages/core/include/tearleads_native.h),
   exposing both low-level SQLite/AEAD/keychain symbols and the unified Rust
   engine handle bus (`openNativeMemoryEngine`, `openNativePersistentEngine`,
   `NativeEngineHost.callRawProto`, `createEngineProtoClients`,
   `createAsyncEngineProtoClients`, and `createAsyncEngineHost`).
   - **Electrobun desktop**: loads `libtearleads_native.{dylib,so}` or
     `tearleads_native.dll` in the Bun main process for native SQLite, atomic
     disk blobs, and native Rust engine handles
     ([`nativeHost.ts`](../../packages/app-electrobun/src/bun/nativeHost.ts),
     [`nativeEngineManager.ts`](../../packages/app-electrobun/src/nativeEngineManager.ts)).
   - **Capacitor iOS & Android:** `build:mobile:ios` builds
     `TearleadsNative.xcframework` (staticlib + `tearleads_native.h`) for
     [`TearleadsEnginePlugin.swift`](../../packages/app-capacitor/ios/App/App/TearleadsEnginePlugin.swift)
     and
     [`TearleadsNativeEngineManager.swift`](../../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineManager.swift),
     and `build:mobile:android` builds `libtearleads_native.so` plus the C JNI
     shim [`tearleads_jni.c`](../../packages/core/mobile/android/tearleads_jni.c)
     (`libtearleads_native_jni.so`) for
     [`TearleadsEnginePlugin.kt`](../../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsEnginePlugin.kt)
     and
     [`TearleadsNativeEngineManager.kt`](../../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeEngineManager.kt).
     Both mobile shells enable the in-process Rust `NativeSyncDriver` on open
     handles (`enableNativeSync` + `enginePush` event polling) and expose
     disabled-by-default opt-in headless background sync (`BackgroundSyncPlugin`
     over `BGTaskScheduler` on iOS and `WorkManager` on Android) whenever PIN
     lock is off.
     Fastlane release lanes
     ([`ios.rb`](../../packages/app-capacitor/fastlane/lanes/ios.rb),
     [`android.rb`](../../packages/app-capacitor/fastlane/lanes/android.rb))
     build, bundle, and verify these artifacts, and native mobile boot requires
     them fail-closed
     ([`storageBootRecoveryState.ts`](../../packages/app-capacitor/src/native/storageBootRecoveryState.ts))
     rather than falling back to WebView storage.
4. **Standalone native Rust CLI (`tearleads-host` + `tearleads-cli`)**:
   compiles the zero-Bun native `tearleads` binary (invoked by
   `bun run tearleads` via
   [`scripts/dev/runRustCli.sh`](../../scripts/dev/runRustCli.sh)), including
   encrypted on-disk storage, OS keychain integration, `.tbu` backup/restore,
   and OS-disk VFS export (`vfs_export_tree`). Target-neutral Virtual Filesystem
   projection and sync-ready in-place note updates live in `tearleads-engine::vfs`.
   The CLI calls them directly, and the native library exposes them through
   `EngineVfsService` (`vfs.proto`, Cargo feature `dev-services`), which the
   app's engine file leaves out. Host-specific KeePass `.kdbx` archive
   interchange, internal dev `matrix-secrets` `.env` workflows, and Continuity
   `seed`/`verify-seed` harnesses intentionally remain in `tearleads-cli` rather
   than entering the shared WASM/engine Protobuf contract. See
   [`crates/tearleads-cli/README.md`](../../packages/core/crates/tearleads-cli/README.md).

## TypeScript-to-Rust bridge singletons

Production TypeScript code accesses `tearleads-client` and
`tearleads-viewmodels` synchronously over `defaultCoreTransport` (WASM by
default, or the native C ABI in a Bun process that calls
`installNativeCoreTransport()`) through two focused hubs, and reaches the
stateful engine through the reactive `EngineClient`:

- **Client SDK bridge
  ([`rustClient.ts`](../../packages/client-sdk/src/data/shared/rustClient.ts))**:
  lazily constructs `ClientBackupServiceClient` and
  `ClientPersistenceServiceClient` plus `unwrapRustInvalidArgument`,
  consumed by SDK backup and SQLite-availability modules under
  [`packages/client-sdk/src/data/`](../../packages/client-sdk/src/data/).
- **App Domain ViewModel bridge
  ([`rustViewModels.ts`](../../packages/app-domain/src/utils/rustViewModels.ts))**:
  lazily constructs `RuntimeViewModelServiceClient`,
  `DocumentProjectorServiceClient`, and `SliceViewModelServiceClient`
  for [`packages/app-domain`](../../packages/app-domain/) and
  [`packages/app`](../../packages/app/).
- **Reactive Rust Engine Client & React hooks
  ([`engineClient.ts`](../../packages/client-sdk/src/engine/engineClient.ts),
  [`EngineProvider.tsx`](../../packages/app/src/providers/engine/EngineProvider.tsx),
  [`useEngineSlice.ts`](../../packages/app/src/providers/engine/useEngineSlice.ts))**:
  exposes `createEngineClient` over worker, direct, and remote native-bridge
  transports (`createWorkerEngineTransport`, `createDirectEngineTransport`,
  `createRemoteEngineTransport`) for the live SQLite-backed ViewModel slices
  (`runtime`, `explorer`, `document-session`, `document-history`, `calendar`,
  `sync-queues`, `org-manager`, `favorites`, `contacts`, `system-monitor`).
  `AppRuntimeProvider` always mounts `EngineProvider`, which opens the client
  each host shell supplies as `AppHostConfig.createEngineClient`. Calendar,
  System Monitor Environment, and store domains under
  [`packages/app/src/stores/`](../../packages/app/src/stores/) read slices
  through `useOptionalEngineSlice` and `useEngineSyncStatus`, which both return
  `null` while no client matching the active identity is ready. No runtime
  mode selects a legacy TypeScript store: the app's SDK object is always
  [`createEngineRuntimeShell`](../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts),
  whose `documents.open()` and `deviceFirst.open()` return idle no-op handles
  and whose retired facade methods reject. Once a client is ready, Explorer,
  Contacts, and Documents write through engine-backed stores
  (`getOrCreateEngineContainerContentsStore`,
  `getOrCreateEngineDocumentStore`). The Recovery summary
  ([`useRecoverySummary.ts`](../../packages/app/src/stores/sync-queues/useRecoverySummary.ts))
  takes full counts from `loadEngineRecoverySummary` and marks counts
  projected from the `sync-queues` slice alone as `partial: true`.
