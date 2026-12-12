# Client SDK SQLite

This directory holds client SDK SQLite internals: executor adapters,
transaction serialization, Drizzle schema definitions, and shared table helpers.
[`sqlitePersistenceRuntime.ts`](sqlitePersistenceRuntime.ts) is the
Drizzle/transaction adapter behind the
public `@tearleads/client-sdk/sqlite` executor contracts.
[`migrations/`](migrations/README.md) moves an existing local database to the
current schema version before the first table ensure on a connection.

The canonical SQLite schema catalog and its doc comments live in Rust under
[`packages/core/crates/tearleads-client/src/schema/tables/`](../../../../core/crates/tearleads-client/src/schema/tables/mod.rs).
Every table there carries a `///` doc comment with a `Columns:` list (by SQL
name) and optional `Enums:` list, and each `Indexes:` item opens with the
columns of a key the table declares, in order, with its `where` predicate when
the index is partial. After a schema change, keep the legacy Drizzle
definitions under [`schema/`](schema/) aligned while they remain in service,
run `bun run generate:database-reference` from the root, and commit
[`generated/database/sqlite.json`](../../../../../generated/database/sqlite.json),
which the website renders as the
[SQLite schema reference](https://tearleads.com/docs/database/sqlite/), in the
same change; `bun run lint:database-reference` and
`bun run test:database-reference` fail on drift or broken documentation rules
(see [static analysis](../../../../../docs/developer/static-analysis.md#database-schema-reference)).

Domain persistence modules under [`../persistence/`](../persistence/) import
these modules and
expose domain-shaped persistence APIs to stores and workflows. Host
presentation code stays behind SDK stores or workflow facades, and host runtime
code imports worker-backed SQLite factories from `@tearleads/client-sdk/sqlite`
instead of this directory.
