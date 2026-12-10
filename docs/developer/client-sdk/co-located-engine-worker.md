# Co-located browser Rust engine worker

The SDK exports an **opt-in** browser Dedicated Worker runtime that co-locates
`tearleads_engine_wasm.wasm`, `sqlite3.wasm` (`opfs-sahpool` + ChaCha20), and a
synchronous OPFS `FileSystemSyncAccessHandle` dual-pack blob store inside one
worker per database
([`engine-worker/README.md`](../../../packages/client-sdk/src/sqlite/engine-worker/README.md)).

> **Status:** Shipped shells still default to `createSQLiteRuntime()` (web,
> shipped Capacitor mobile releases, and Linux Docker / Windows Electrobun
> builds) or native Rust storage (Electrobun builds with `libtearleads_native`,
> and Capacitor builds that link the mobile native library).
> `createBrowserRustEngineCoordinator` is currently an opt-in SDK runtime
> exercised by browser E2E fixtures
> ([`rustEngineWorkerFixture.ts`](../../../packages/app-web/e2e/fixtures/rustEngineWorkerFixture.ts)).

![Multi-tab browser pages elect one leader via Web Locks and BroadcastChannel keyed by dbName; only the leader spawns /engine-worker.js, which co-locates tearleads_engine_wasm.wasm with synchronous sqlite3.wasm and TLB2 dual-pack OPFS blob storage alongside an async fetch and WebSocket sync effect runner.](../../diagrams/co-located-engine-worker.svg)

## Why co-locate inside one Dedicated Worker

Moving the Rust engine into the same Dedicated Worker that holds the OPFS
`SyncAccessHandle`s eliminates:

- per-statement SQL `postMessage` round trips between the main thread and the
  worker;
- `TransactionLease` contention and `SharedWorker` relays;
- `SharedArrayBuffer` / COOP / COEP cross-origin isolation requirements.

Instead, the main thread sends coarse JSON commands (`open`, projections,
document writes, search, backup/restore, sync control) and receives push events.

## Static assets to serve

Serve these three files side by side from the app origin (copied from
`@tearleads/client-sdk/sqlite/*` and bundled by
[`packages/app-web`](../../../packages/app-web/) in
[`buildStaticAssets.ts`](../../../packages/app-web/scripts/buildStaticAssets.ts)
and [`serverConfig.ts`](../../../packages/app-web/src/servers/serverConfig.ts)):

| Asset | Package export | Role |
| --- | --- | --- |
| `/engine-worker.js` | `@tearleads/client-sdk/sqlite/engine-worker.js` | Dedicated Worker bundle entrypoint ([`engineWorkerEntrypoint.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerEntrypoint.ts)) |
| `/tearleads_engine_wasm.wasm` | `@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm` | `tearleads-engine-wasm` `wasm32-wasip1` binary (≤ 1.35 MB gzip) |
| `/sqlite3.wasm` | `@tearleads/client-sdk/sqlite/sqlite3.wasm` | SQLite3MultipleCiphers WebAssembly loaded beside the worker |

## Host imports and WASM ABI

[`wasm_abi.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/wasm_abi.rs)
exposes 6 C exports (`tearleads_engine_alloc`, `tearleads_engine_free`,
`tearleads_engine_call`, `tearleads_engine_result_len`,
`tearleads_engine_version_ptr`, `tearleads_engine_version_len`) and imports 5
synchronous functions from `tearleads_host` (`host_sql_exec`, `host_blob_op`,
`host_last_len`, `host_now_ms`, `host_random_bytes`), with zero `wasm-bindgen`
glue.

## Multi-tab leader election and failover

[`coLocatedRustEngineCoordinator.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineCoordinator.ts),
[`coLocatedRustCrossTab.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustCrossTab.ts),
and
[`engineWorkerLeaderMachine.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerLeaderMachine.ts)
(exposed to browser hosts through
[`createBrowserRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts))
coordinate tabs on the same origin:

- Tabs contend for a Web Lock named after `dbName` (matching `opfs-sahpool`
  isolation). Only the lock holder spawns `/engine-worker.js`.
- Follower tabs proxy coarse commands to the leader over `BroadcastChannel`; the
  channel boundary validates scopes and rejects forged lifecycle commands or
  cross-scope conflicts.
- When the leader tab closes, the next waiting tab acquires the lock, spawns a
  fresh worker, and fires `onLeaderChange`.

## Encrypted dual-pack OPFS blobs and step-driven sync

- **Blob storage:** On `open`, `coLocatedRustEngineDispatch` derives a per-scope
  32-byte blob key via HKDF-SHA-256 and installs it once inside
  `tearleads-engine-wasm` (zeroized on `dispose()`). Encrypted blob v2 payloads
  are stored in
  [`opfsSahPoolBlobStore.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)
  under `/tearleads-blobs/scope-<sha256-40hex>/{blobs.active,blobs-{0,1}.pack}`
  (`TLB2` records with split header/body CRC-32, `PBLT` tail, atomic ping-pong
  compaction; see
  [storage layout](../../storage-layout.md#co-located-rust-engine-worker-dual-pack-blobs)).
  SDK callers can wrap this store with
  [`createCoLocatedRustBlobStore`](../../../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts).
- **Async sync runner:**
  [`coLocatedRustSyncRunner.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts)
  executes `fetch`, `WebSocket`, and timer effects emitted by the Sans-I/O
  `WasmSyncRuntime` without blocking synchronous local SQLite UI commands.
