# Client SQLite Migrations

Client SQLite schema definitions and startup migrations are owned by the Rust
client engine in
[`packages/core/crates/tearleads-client/src/schema/`](../../../../../core/crates/tearleads-client/src/schema/tables/mod.rs)
and executed via `migrateSchema()` when the engine opens a local database.

Run `bun run generate:database-reference` after changing Rust SQLite tables to
update
[`generated/database/sqlite.json`](../../../../../../generated/database/sqlite.json).
