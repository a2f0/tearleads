//! Canonical SQLite append-only local schema migration ledger table.

use super::super::{TableCategory, TableDefinition, TableKind};

/// The local schema migration ledger: one row per recorded step of
/// `localSchemaMigrations`, the baseline included. A database whose ledger runs
/// past this build's newest step is refused as ahead, and one that names a
/// different step at some version is refused as diverged (`localSchemaState`).
///
/// Columns:
/// - `version`: The step's number. Steps are numbered from 1 (the baseline)
///   without gaps.
/// - `name`: The step's name, in lowercase `snake_case`.
/// - `applied_at`: When the step was recorded, in milliseconds since the
///   epoch. A fresh database records every step at creation without running
///   it.
const LOCAL_SCHEMA_MIGRATIONS: TableDefinition = TableDefinition {
    name: "local_schema_migrations",
    kind: TableKind::Table,
    category: TableCategory::MigrationLedger,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "local_schema_migrations" ("version" INTEGER PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "applied_at" INTEGER NOT NULL)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[LOCAL_SCHEMA_MIGRATIONS];
