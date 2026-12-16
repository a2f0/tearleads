# Client SDK SQLite

This directory holds client SDK SQLite contracts and runtime helpers: the
`ExecSql` executor type, database busy/unavailable error classification,
storage-persistence policies, read-cache invalidation helpers, and statement
observers. Local database execution and schema migrations run inside the Rust
client engine ([`migrations/`](migrations/README.md)).

The canonical SQLite schema catalog and its doc comments live in Rust under
[`packages/core/crates/tearleads-client/src/schema/tables/`](../../../../core/crates/tearleads-client/src/schema/tables/mod.rs).
Every table there carries a `///` doc comment with a `Columns:` list (by SQL
name) and optional `Enums:` list, and each `Indexes:` item opens with the
columns of a key the table declares, in order, with its `where` predicate when
the index is partial. After a schema change, run
`bun run generate:database-reference` from the root and commit
[`generated/database/sqlite.json`](../../../../../generated/database/sqlite.json),
which the website renders as the
[SQLite schema reference](https://tearleads.com/docs/database/sqlite/);
`bun run lint:database-reference` and `bun run test:database-reference` fail on
drift or broken documentation rules (see
[static analysis](../../../../../docs/developer/static-analysis.md#database-schema-reference)).

Host runtime code imports worker-backed SQLite factories and cleanup helpers
from `@tearleads/client-sdk/sqlite` instead of this internal directory.
