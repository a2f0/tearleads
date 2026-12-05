# Client SDK SQLite

This directory holds client SDK SQLite internals: executor adapters,
transaction serialization, Drizzle schema definitions, and shared table helpers.
[`sqlitePersistenceRuntime.ts`](sqlitePersistenceRuntime.ts) is the
Drizzle/transaction adapter behind the
public `@tearleads/client-sdk/sqlite` executor contracts.
[`migrations/`](migrations/README.md) moves an existing local database to the
current schema version before the first table ensure on a connection.

Every table under [`schema/`](schema/), and every exported raw `*_DDL`
table, carries a doc comment. Describe each column under its `Columns:`
heading or in a comment on the property. After a schema change, run
`bun run generate:database-reference` from the root and commit
[`docs/database/sqlite.json`](../../../../../docs/database/sqlite.json), which
the website renders as the
[SQLite schema reference](https://tearleads.com/docs/database/sqlite/);
`bun run lint:database-reference` fails when it is stale.

Domain persistence modules under [`../persistence/`](../persistence/) import
these modules and
expose domain-shaped persistence APIs to stores and workflows. Host
presentation code stays behind SDK stores or workflow facades, and host runtime
code imports worker-backed SQLite factories from `@tearleads/client-sdk/sqlite`
instead of this directory.
