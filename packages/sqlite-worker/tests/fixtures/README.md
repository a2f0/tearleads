# Encrypted database compatibility fixtures

## SQLite3MC 2.5.1

[`cipher251.json`](cipher251.json) is a base64 OPFS snapshot produced by the
official
[SQLite3MC 2.5.1 / SQLite 3.53.4 wasm archive](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.5.1).
The archive SHA256 is
`761a41b8dc996cfa21f193fc044739fbb0c4a31a1fd657a4df49cc59085577ce`;
its `sqlite3.wasm` SHA256 is
`b6aedab9eee5cd5de0f13498e0bf64bb5ee9cc786d1d0303cc365578b64d18ab`.
client-sdk 0.1.50 and 0.1.85 shipped this same wasm, so the fixture stands in
for databases those releases persisted.

It uses the test OPFS shim and the production SAHPool naming and cipher VFS.
The database is `/upgrade-2.5.1.db`. Its public fixture passphrase is
`upgrade-fixture-key`; no real user data or credentials are included.
The 2.5.1 runtime executed:

```sql
PRAGMA page_size=4096;
PRAGMA cipher='chacha20';
PRAGMA key='upgrade-fixture-key';
CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT);
INSERT INTO notes VALUES(1, 'persisted before runtime upgrade');
```

The explicit page size keeps this fixture compact. Cipher legacy mode,
key derivation, salt, and header settings keep the 2.5.1 runtime defaults.
After closing the database and pausing its pool, the snapshot preserves the
allocated backing file including its SAHPool header; unused pool files are
omitted. [`cipherUpgrade.test.ts`](../cipherUpgrade.test.ts) mounts these
persisted bytes through the current
production loader, rejects a wrong key, reads the original row, updates it, and
reopens it without resetting storage. Integrity checks run before and after.

## SQLite3MC 2.6.1

[`cipher261.json`](cipher261.json) is the same kind of snapshot, produced by the
official
[SQLite3MC 2.6.1 / SQLite 3.54.0 wasm archive](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.6.1),
whose SHA256 is
`aba121490fd6123bcbef8404ee26df9b26c0301063781e2aa31f05aed6f48384`; its
`sqlite3.wasm` SHA256 is
`0b5a4bfff35f1ec87bf6f68ea293f425b86cbd661b77628a955cb827c9fbf524`. The
production loader created `/upgrade-2.6.1.db` with the same passphrase,
statements, and page size.

## Native engine

The native engine's fixtures are beside
[its test](../../../core/crates/tearleads-sqlite/src/wasm_compat_tests.rs), split
into two 8192-byte pages. `wasm261-page{1,2}.b64` came from the 2.6.1 wasm.
`native271-page{1,2}.b64` came from the native engine with `sqlite3mc-src` 207.1.0
(SQLite3MC 2.7.1 / SQLite 3.54.1), through
`NativeSqliteConnection::open_persistent` with 32 bytes of `0x2a` as the key:

```sql
CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
INSERT INTO notes (id, body) VALUES (1, 'written-by-native-sqlite3mc-2.7.1');
```

To add one, run those calls from a temporary test on the version being replaced,
then encode each page as base64 in 96-character lines.

## Upgrading

Keep these bytes when upgrading the runtime. Regenerating a fixture with a
newer runtime would stop testing backward compatibility. If an intended
format migration is required, add explicit migration coverage and retain these
fixtures as its input. Before an upgrade, capture a fixture from the version being
replaced.
