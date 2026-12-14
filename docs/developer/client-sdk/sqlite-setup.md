# SQLite setup for SDK hosts

Hosts that own API routing, encrypted blob storage, keyring-derived
`localKeys` (see [Local Keyring](local-keyring.md#local-keyring)),
and logging can pass those adapters explicitly:

```ts
import {
  createEncryptedBlobStore,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createSQLiteRuntime,
} from "@tearleads/client-sdk/sqlite";

const sqliteRuntime = createSQLiteRuntime();
await sqliteRuntime.client.init({
  dbName: "/app-identity.db",
  cipher: "chacha20",
  key: localKeys.sqliteKey,
  persistence: "opfs-sahpool",
});

const tearleads = new Tearleads({
  apiBaseUrl: "http://localhost:3000",
  blobStoreFactory: (namespace) =>
    createEncryptedBlobStore(namespace, { key: localKeys.blobStoreKey }),
  database: {
    client: sqliteRuntime.client,
    id: sqliteRuntime.id,
  },
  logger: {
    log: console.log,
    logError: console.error,
  },
});

const { rootContainerId } = await tearleads.identity.generate();
```

SQLite defaults to `"memory"`, which loses its database on worker restart or
page reload. This example explicitly uses
[durable OPFS storage](../../cipher-suites.md#opfs-local-storage), requiring a
[secure context](../../limits-soft.md#browser-storage). If OPFS is unavailable,
initialization fails; it does not silently fall back to memory. The host must
retain the [keyring](../../glossary/keys.md#local-keyring) to reopen the
[encrypted database](../../cipher-suites.md#at-rest-database).
[Storage layout](../../storage-layout.md#the-sqlite-pool) shows where the
database's files land in OPFS.

Serve the worker and WASM assets as described in the
[SDK README](../../../packages/client-sdk/README.md#quick-start). To initialize
SQLite after constructing the SDK, await `client.init(...)` first, then call
`tearleads.database.configure(...)` with the initialized runtime's `client` and
`id`.
See [database
lifecycle](configuration/options-and-runtime.md#constructor-options) for
initialization
and failure states.

A worker that serves several clients on one database, as the SDK's own worker
does for browser tabs, must keep each client's transaction to itself. One SQLite
handle holds one transaction at a time, so without that, one tab's statements
run inside another tab's transaction, and a rollback can undo them. The SDK's
worker does this with its
[transaction lease](../../../packages/sqlite-worker/README.md#transaction-lease).
While another client holds a transaction, a statement waits up to 5 seconds.
If it is still waiting then, the worker refuses it without running it. A host
that supplies its own worker must give the same guarantee. A host that calls
the SDK's SQLite client directly should treat a refusal that
[`isDatabaseTransactionBusyError`](../../../packages/client-sdk/src/data/sqlite/availability/databaseUnavailable.ts)
matches as a reason to retry, not a failure:
[`classifyDatabaseFailure`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts)
tells it apart from an unavailable database, and
[`retryWhileDatabaseBusy`](../../../packages/client-sdk/src/data/sqlite/availability/databaseBusyRetry.ts)
runs refused work again a bounded number of times. A client that sits idle in
its transaction while another one waits is rolled back and fails as a
[`DatabaseConnectionLostError`](../../../packages/sqlite-worker/src/workerCrash.ts),
which the host handles by opening the database again.

## Co-located browser Rust engine worker

Browser hosts can also co-locate `tearleads_engine_wasm.wasm`, `sqlite3.wasm`
(`opfs-sahpool` + ChaCha20), and synchronous OPFS `FileSystemSyncAccessHandle`
dual-pack blob storage inside one Dedicated Worker per database
([`engine-worker/README.md`](../../../packages/client-sdk/src/sqlite/engine-worker/README.md)):

- Construct the multi-tab leader coordinator with
  [`createBrowserRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts)
  (exported from `@tearleads/client-sdk/sqlite`), targeting `/engine-worker.js`
  with `/tearleads_engine_wasm.wasm` and `/sqlite3.wasm` served beside it.
- Adapt the worker's dual-pack `TLB2` OPFS blob store to the SDK `BlobStore`
  contract with
  [`createCoLocatedRustBlobStore`](../../../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts)
  (or open the pack store directly inside a worker with
  [`openOpfsSahPoolBlobStore`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)).
- Because all SQLite statements, Loro operations, and encrypted blob reads/writes
  run inside one owner Dedicated Worker serialized per `dbName` via Web Locks +
  `BroadcastChannel`, this path eliminates per-statement SQL `postMessage`,
  `SharedWorker`, and `TransactionLease`.

## Native Rust SQLite hosts

Non-browser and native shells bypass WASM SQLite and OPFS by running native Rust
`SQLite3MultipleCiphers` (`sqlite3mc-src`, ChaCha20) over OS app-data files
([storage layout](../../storage-layout.md#native-desktop-and-mobile-storage)):

- **CLI (`tearleads-cli`) and Electrobun desktop:** open encrypted databases
  through `tearleads-host`
  ([`account_store.rs`](../../../packages/core/crates/tearleads-host/src/account_store.rs))
  and `@tearleads/core/native` (`openNativePersistentEngine` in
  [`packages/app-electrobun/src/nativeEngineManager.ts`](../../../packages/app-electrobun/src/nativeEngineManager.ts)).
- **Capacitor mobile (iOS and Android):** route engine storage and OS keystore
  operations through the native `TearleadsEngine` plugin
  ([`tearleadsEnginePlugin.ts`](../../../packages/app-capacitor/src/native/tearleadsEnginePlugin.ts)).
