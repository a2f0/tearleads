# Co-Located Engine Dedicated Worker (Experimental)

Experimental Stage 2 host/coordinator primitives for co-locating
`@tearleads/core` WASM (`ClientStorageSessionService`) and `sqlite3.wasm`
(`opfs-sahpool` + ChaCha20) inside a single browser Dedicated Worker so
multi-statement transactions execute synchronously in-worker with zero
per-statement `postMessage`, zero `await`, zero `TransactionLease`, zero
COOP/COEP / `SharedArrayBuffer`, and zero WASM host imports. Hosts inject their
SQLite backend (`CoLocatedDatabaseBackend`) and core transport; Stage 4B wires
the shipped `app-web` Dedicated Worker entry point.

## Modules

- [`protocol.ts`](protocol.ts): coarse command/snapshot messages exchanged across
  the Dedicated Worker and `BroadcastChannel` boundaries.
- [`coLocatedStorageBridge.ts`](coLocatedStorageBridge.ts): synchronous in-worker
  trampoline executing prepared multi-row `batchBindings` and columnar query
  results against `CoLocatedSqliteDatabase`.
- [`coLocatedEngineWorker.ts`](coLocatedEngineWorker.ts): worker-side host
  driving `@tearleads/core` storage sessions over an injected
  `CoLocatedDatabaseBackend`.
- [`coLocatedRustEngineProtocol.ts`](coLocatedRustEngineProtocol.ts): coarse
  command/response protocol and explicit `status`-tagged lifecycle state
  machine for the compiled Rust `tearleads-engine-wasm` Dedicated Worker host.
- [`coLocatedRustEngineWorker.ts`](coLocatedRustEngineWorker.ts): worker-side
  host co-locating `@tearleads/core/engine-wasm` (Loro CRDT, 74-table schema,
  26 projectors, FTS5, and `.tbu` v19 backup/restore) directly with
  `sqlite3.wasm` (`opfs-sahpool` + ChaCha20) and synchronous blob storage.
  `tearleads-engine-wasm` always wraps `EngineWasmBlobStore` inside Tearleads'
  v2 chunked AES-256-GCM `EncryptedBlobStore` bound to `(scopeKey, storageKey)`
  (keyed by `blobKey` or HKDF-SHA-256 over `openOptions.key`) so plaintext
  attachment bytes never reach durable blob storage. `open` requires explicit
  `persistence` (`"memory"` or `"opfs-sahpool"`), and persistent opens require
  an explicit `blobs` store/factory, `deleteBlobs` (or a clearable static
  store), and `runtimePeerSeed`. `deleteBlobs(scopeKey)` also runs for explicit
  `delete({ options })` targets (after any active database is closed). While
  `closed` (after `close`) or `failed` (after a WASM trap), the worker retains
  the last `openOptions` (including the DB key) until `delete` or `dispose()`
  so post-close or post-trap `delete` can still purge the database and caller
  blob store.
- [`engineWorkerLeaderMachine.ts`](engineWorkerLeaderMachine.ts): explicit
  `status`-tagged multi-tab leader/follower state machine.
- [`coLocatedWorkerClient.ts`](coLocatedWorkerClient.ts): leader RPC client for
  Dedicated Worker boot, command execution, and graceful teardown.
- [`coLocatedCrossTabChannel.ts`](coLocatedCrossTabChannel.ts): cross-tab
  `BroadcastChannel` listener and forwarded-command request/reply correlation.
- [`coLocatedEngineCoordinator.ts`](coLocatedEngineCoordinator.ts): Web Locks +
  `BroadcastChannel` coordinator guaranteeing one active OPFS worker per origin
  with automatic follower failover on leader close or crash.
