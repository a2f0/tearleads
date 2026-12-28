# @tearleads/sqlite-worker

Low-level browser SQLite3MultipleCiphers WebAssembly and OPFS SAHPool helpers
used inside the co-located Rust engine Dedicated Worker (`/engine-worker.js`).
It loads the [SQLite WebAssembly build](../sqlite-instance/README.md), opens
encrypted databases in memory or in OPFS (through the SAH pool VFS), executes
synchronous statements on the worker thread, and provides OPFS purge/wipe and
back/forward-cache eviction helpers.

The legacy per-statement SQL-proxying worker (`/worker.js`), cross-tab SQL
coordinator, and `TransactionLease` machinery have been retired: browser vaults
now run the Rust engine co-located with `sqlite3.wasm` inside one owner
Dedicated Worker per database, coordinating tabs with coarse ViewModel commands
instead of proxied SQL statements.

Hosts do not import this package directly: the
[client SDK](../client-sdk/README.md) wraps it under
`@tearleads/client-sdk/sqlite`, and
[SQLite setup for SDK hosts](../../docs/developer/client-sdk/sqlite-setup.md)
describes the host-facing contract. It may depend on `@tearleads/sqlite-instance`
only.

## Entry points

| Entry point | Use for |
| --- | --- |
| `./assets` | `sqlite3.wasm` and license file URLs |
| `./cached-page-eviction` | `evictCachedDatabasePages` back/forward-cache eviction broadcast |
| `./cipher-vfs` | SQLite3MultipleCiphers VFS registration helpers |
| `./load-sqlite3` | Load SQLite and open, execute, close, or delete a database |
| `./purge-opfs-database` | Remove a database's OPFS storage |
| `./sah-pool-hang-timeout` | Bounded timeout guard (`withSahPoolStepHangTimeout`) for OPFS SAHPool handle acquisition |
| `./types` | Cipher, persistence mode, and SQL statement types |
| `./vfs-error` | Synchronous `sqlite3.config.error` VFS error capture (`recordSqliteVfsErrorFromArgs`, `clearLastSqliteVfsError`, `takeLastSqliteVfsError`) for `opfs-sahpool` quota errors |
| `./wipe-opfs-storage` | Remove everything in the origin's OPFS (device reset) |

A persistent connection holds its file lock until it closes and keeps one
rollback journal, capped at 1 MiB between transactions
([`persistentLocking.ts`](src/persistentLocking.ts)): the pool lets nothing
else open the file, so SQLite need not re-read it before each statement. Open
at most one connection to a persistent database.

Persistence is opt-in: `persistence` defaults to `"memory"`, and
`"opfs-sahpool"` fails rather than falling back when OPFS is unavailable. The
[cipher suites](../../docs/cipher-suites.md#at-rest-database) reference lists
the codecs the module accepts and the one the app selects.

## Tests

```sh
bun run --cwd packages/sqlite-worker test
```

The tests run against an OPFS shim. [`tests/fixtures`](tests/fixtures/) holds
[encrypted databases from earlier runtimes](tests/fixtures/README.md) that every
upgrade must still open; keep their bytes.
