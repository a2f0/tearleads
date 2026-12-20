//! Canonical SQLite table of the corrections that this database has had.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Corrections of rows that an earlier build stored wrongly. Backups leave this
/// table out and a restore empties it, so restored rows are always corrected:
/// an earlier build may have restored the backup and written to it since.
///
/// Columns:
/// - `name`: The correction's name. One that has to be repeated gets a new name.
/// - `repaired_at`: When it was made, in milliseconds since the epoch, or null
///   while it has only failed. It is then tried again at the next start.
/// - `last_error`: Why it failed, or null once it was made.
pub(in crate::schema) const LOCAL_REPAIRS: TableDefinition = TableDefinition {
    name: "local_repairs",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "local_repairs" (
  "name" TEXT NOT NULL PRIMARY KEY,
  "repaired_at" INTEGER,
  "last_error" TEXT
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[LOCAL_REPAIRS];
