//! Puts the rows of a file into tables that this build defines.
//!
//! A file brings the definition of each of its tables, as an older version may have
//! written it. Such a definition can do more than hold rows: with a conflict clause an
//! `UPDATE` leaves a row as it is without an error, and with a collation two different
//! keys count as one. So it holds the rows only until they are migrated, and everything
//! that is checked after that reads tables of this build.

use tearleads_client::ports::StoragePort;
use tearleads_client::schema::{
    TableDefinition, TableKind, assert_required_columns, client_sdk_tables, find_table,
    migrate_local_schema_with_verify,
};

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain, list_user_tables, quote_sql_identifier, sql_text};
use super::device_tables::is_device_local_table_name;

/// What a table of the file is called while its rows are copied.
const OF_FILE: &str = "of_the_backup_file";

/// Migrates the tables that a file has defined, and replaces each by the one of this build
/// with the same name, rows included. One that this build does not know goes, with its rows.
///
/// # Errors
/// Returns [`EngineBackupError`] if the file cannot be migrated, or if its rows do not fit
/// into the tables of this build.
pub(super) fn migrate_into_own_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_ms: i64,
) -> Result<(), EngineBackupError> {
    let _ = migrate_local_schema_with_verify(storage, now_ms, |tx| {
        assert_required_columns(tx, &client_sdk_tables())
    })?;
    let mut known = Vec::new();
    for table in list_user_tables(storage)? {
        if is_device_local_table_name(&table.name) {
            continue;
        }
        let own = find_table(&table.name.to_ascii_lowercase());
        match own.filter(|own| own.kind == TableKind::Table) {
            Some(own) => known.push((table, own)),
            None => drop_table(storage, &table.name)?,
        }
    }
    for (table, own) in known {
        // SQLite keeps the statement without these words.
        if own.create_sql.replacen("IF NOT EXISTS ", "", 1) != table.sql {
            replace_table(storage, &table, own)?;
        }
        for index in own.indexes {
            let _ = exec_plain(storage, index)?;
        }
    }
    Ok(())
}

fn drop_table<S: StoragePort + ?Sized>(
    storage: &mut S,
    name: &str,
) -> Result<(), EngineBackupError> {
    let name = quote_sql_identifier(name);
    exec_plain(storage, &format!("DROP TABLE {name}")).map(drop)
}

fn replace_table<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &UserTableDef,
    own: &TableDefinition,
) -> Result<(), EngineBackupError> {
    let (name, given) = (own.name, quote_sql_identifier(&table.name));
    let _ = exec_plain(storage, &format!("ALTER TABLE {given} RENAME TO {OF_FILE}"))?;
    let _ = exec_plain(storage, own.create_sql)?;
    let shared = exec_plain(
        storage,
        &format!(
            "SELECT group_concat('\"'||o.name||'\"') AS columns FROM pragma_table_info('{name}') o JOIN pragma_table_info('{OF_FILE}') f ON lower(f.name)=lower(o.name)"
        ),
    )?;
    let columns = shared.rows.first().map(|row| sql_text(row, "columns"));
    if let Some(columns) = columns.filter(|it| !it.is_empty()) {
        let _ = exec_plain(
            storage,
            &format!("INSERT INTO \"{name}\" ({columns}) SELECT {columns} FROM {OF_FILE}"),
        )?;
    }
    drop_table(storage, OF_FILE)
}

#[cfg(test)]
#[path = "own_definitions_tests.rs"]
mod tests;
