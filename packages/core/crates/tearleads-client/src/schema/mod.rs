//! Canonical client SQLite schema catalog, migrations runner, and table ensure
//! primitives over [`StoragePort`].
//!
//! Owns the 74 canonical client SQLite table definitions (66 regular client-SDK
//! tables, 6 external-content FTS5 virtual tables, `local_schema_migrations`,
//! and `contact_projection`) and the append-only v1–v25 local schema migration
//! runner. All operations execute synchronously over [`StoragePort`] inside
//! SQLite `SAVEPOINT` boundaries so native (`tearleads-sqlite`) and browser
//! co-located worker hosts share one zero-drift storage contract.

mod migrations;
mod migrations_registry;
mod migrations_steps;
mod tables_containers;
mod tables_documents;
mod tables_identity_orgs;
mod tables_principals;
mod tables_projections;
#[cfg(test)]
mod tests;

use std::collections::BTreeSet;

use crate::ports::StoragePort;

pub use migrations::{
    LOCAL_SCHEMA_MIGRATIONS_DDL, LOCAL_SCHEMA_MIGRATIONS_TABLE, LocalSchemaCatalogRead,
    SchemaError, assert_restorable_local_schema_ledger, canonical_local_schema_steps,
    migrate_local_schema, migrate_local_schema_subset, migrate_local_schema_with_verify,
    parse_local_schema_ledger_rows, read_local_schema, with_savepoint,
};
pub use migrations_registry::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, LocalMigrationSpec,
};

use migrations_registry::{exec_plain, table_columns};
use tables_containers::CONTAINER_TABLES;
use tables_documents::DOCUMENT_CORE_TABLES;
use tables_identity_orgs::IDENTITY_AND_ORG_TABLES;
use tables_principals::PRINCIPAL_AND_KEYING_TABLES;
use tables_projections::DOCUMENT_PROJECTION_TABLES;

/// SQLite object kind matching `docs/database/sqlite.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TableKind {
    /// Standard SQLite table (`CREATE TABLE ...`).
    Table,
    /// SQLite virtual table (`CREATE VIRTUAL TABLE ...`).
    Virtual,
}

impl TableKind {
    /// Lowercase string tag used by `docs/database/sqlite.json`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::Virtual => "virtual",
        }
    }
}

/// Lifecycle category classifying how a table participates in client SQLite setup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TableCategory {
    /// Regular client-SDK SQLite table ensured by `ensure_all_client_tables`.
    ClientSdk,
    /// Derived external-content FTS5 virtual table rebuilt from its backing table.
    Fts5Virtual,
    /// Append-only migration ledger (`local_schema_migrations`).
    MigrationLedger,
    /// Host/app-domain derived projection table (`contact_projection`).
    HostProjection,
}

/// Canonical definition of one client SQLite table and its secondary indexes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableDefinition {
    /// Exact SQLite table name.
    pub name: &'static str,
    /// Table object kind (`Table` or `Virtual`).
    pub kind: TableKind,
    /// Lifecycle ownership category.
    pub category: TableCategory,
    /// Single `CREATE [VIRTUAL] TABLE IF NOT EXISTS ...` DDL statement.
    pub create_sql: &'static str,
    /// Zero or more single `CREATE [UNIQUE] INDEX IF NOT EXISTS ...` statements.
    pub indexes: &'static [&'static str],
    /// Columns required on any pre-existing table of this name; missing columns
    /// signal an obsolete local schema requiring a reset.
    pub required_columns: &'static [&'static str],
}

const TABLE_GROUPS: &[&[TableDefinition]] = &[
    CONTAINER_TABLES,
    DOCUMENT_CORE_TABLES,
    DOCUMENT_PROJECTION_TABLES,
    PRINCIPAL_AND_KEYING_TABLES,
    IDENTITY_AND_ORG_TABLES,
];

const ENSURE_TABLES_SAVEPOINT: &str = "ensure_sql_tables";

/// Returns every canonical SQLite table definition (all 74 tables in
/// `docs/database/sqlite.json`), sorted canonically by table name.
#[must_use]
pub fn all_tables() -> Vec<&'static TableDefinition> {
    let mut tables: Vec<&'static TableDefinition> =
        TABLE_GROUPS.iter().flat_map(|group| group.iter()).collect();
    tables.sort_by_key(|table| table.name);
    tables
}

/// Returns all 66 regular client-SDK tables (`TableCategory::ClientSdk`),
/// sorted canonically by table name.
#[must_use]
pub fn client_sdk_tables() -> Vec<&'static TableDefinition> {
    all_tables()
        .into_iter()
        .filter(|table| table.category == TableCategory::ClientSdk)
        .collect()
}

/// Returns all 6 derived external-content FTS5 virtual tables, sorted by name.
#[must_use]
pub fn fts5_tables() -> Vec<&'static TableDefinition> {
    all_tables()
        .into_iter()
        .filter(|table| table.category == TableCategory::Fts5Virtual)
        .collect()
}

/// Returns host/app-domain projection tables (currently `contact_projection`).
#[must_use]
pub fn host_projection_tables() -> Vec<&'static TableDefinition> {
    all_tables()
        .into_iter()
        .filter(|table| table.category == TableCategory::HostProjection)
        .collect()
}

/// Looks up one canonical table definition by exact name.
#[must_use]
pub fn find_table(name: &str) -> Option<&'static TableDefinition> {
    TABLE_GROUPS
        .iter()
        .flat_map(|group| group.iter())
        .find(|table| table.name == name)
}

/// Verifies that every pre-existing table in `tables` contains all of its
/// declared `required_columns` (case-insensitively). Absent lazy tables are
/// permitted because they will be created fresh right after verification.
///
/// # Errors
/// Returns [`SchemaError::ObsoleteTable`] on the first pre-existing table that
/// is missing a required column, or [`SchemaError::Storage`] on SQLite failure.
pub fn assert_required_columns<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[&TableDefinition],
) -> Result<(), SchemaError> {
    for table in tables {
        if table.required_columns.is_empty() {
            continue;
        }
        let stored = table_columns(storage, table.name)?;
        if stored.is_empty() {
            continue;
        }
        for &required in table.required_columns {
            if !stored.contains(&required.to_ascii_lowercase()) {
                return Err(SchemaError::ObsoleteTable {
                    table: table.name.to_owned(),
                    missing_column: required.to_owned(),
                });
            }
        }
    }
    Ok(())
}

/// Runs [`migrate_local_schema_with_verify`] (checking `required_columns`
/// atomically inside the migration savepoint), then creates every table and
/// index in `tables` inside a second `SAVEPOINT`.
///
/// Matches `ensureSqlTables` in `packages/client-sdk`: the migration savepoint
/// and table-creation savepoint commit sequentially, so a failure during table
/// creation leaves the ledger current and recovers cleanly on the next call via
/// `IF NOT EXISTS`.
///
/// # Errors
/// Returns [`SchemaError`] if migration is refused, a pre-existing table lacks
/// required columns, or SQLite DDL execution fails.
pub fn ensure_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[&TableDefinition],
    now_ms: i64,
) -> Result<(), SchemaError> {
    let mut seen = BTreeSet::new();
    let mut unique = Vec::with_capacity(tables.len());
    for &table in tables {
        if seen.insert(table.name) {
            unique.push(table);
        }
    }
    if unique.is_empty() {
        return Ok(());
    }

    let _ = migrate_local_schema_with_verify(storage, now_ms, |tx| {
        assert_required_columns(tx, &unique)
    })?;

    with_savepoint(storage, ENSURE_TABLES_SAVEPOINT, |tx| {
        let mut newly_created_fts: Vec<&str> = Vec::new();
        for table in &unique {
            if table.kind == TableKind::Virtual
                && table.category == TableCategory::Fts5Virtual
                && !migrations_registry::has_table(tx, table.name)?
            {
                newly_created_fts.push(table.name);
            }
            exec_plain(tx, table.create_sql)?;
        }
        for table in &unique {
            for &index_sql in table.indexes {
                exec_plain(tx, index_sql)?;
            }
        }
        for fts_name in newly_created_fts {
            exec_plain(
                tx,
                &format!(r#"INSERT INTO "{fts_name}"("{fts_name}") VALUES('rebuild')"#),
            )?;
        }
        Ok(())
    })
}

/// Migrates the local database and ensures all 66 regular client-SDK tables and
/// their 44 secondary indexes exist.
///
/// # Errors
/// Returns [`SchemaError`] on migration refusal, obsolete schema, or SQLite I/O
/// failure.
pub fn ensure_all_client_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_ms: i64,
) -> Result<(), SchemaError> {
    let tables = client_sdk_tables();
    ensure_tables(storage, &tables, now_ms)
}

/// Migrates the local database and ensures every canonical table (all 66
/// client-SDK tables, 6 external-content FTS5 virtual tables, and host
/// projections) and index exists.
///
/// # Errors
/// Returns [`SchemaError`] on migration refusal, obsolete schema, or SQLite I/O
/// failure.
pub fn ensure_full_database_schema<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_ms: i64,
) -> Result<(), SchemaError> {
    let mut tables = client_sdk_tables();
    tables.extend(host_projection_tables());
    tables.extend(fts5_tables());
    ensure_tables(storage, &tables, now_ms)
}
