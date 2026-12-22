//! SQLite snapshot export, device-local table filtering, and atomic SQLite
//! schema/data replacement during `.tbu` v19 backup restore.

use tearleads_client::backup::table::{
    BackupIndex, BackupRow, BackupSqlValue, BackupTable, is_security_anchor_table_name,
    merge_security_anchor_indexes,
};
use tearleads_client::ports::{SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};
use tearleads_client::schema::{ensure_all_client_tables, run_local_repairs};
use tearleads_core::canonical::StringSet;

use super::EngineBackupError;
pub use super::anchors_reconcile::{merge_all_security_anchors, preflight_security_anchors};
use super::anchors_reconcile::{rebuild_all_fts5_tables, reconcile_restored_backup_documents};
pub use super::validation::validate_backup_schema;

const FTS5_SHADOW_SUFFIXES: &[&str] = &["_data", "_idx", "_content", "_docsize", "_config"];

/// Tables belonging strictly to this install (never exported, never dropped or
/// overwritten on restore), matching `DEVICE_LOCAL_TABLE_NAMES`. `local_repairs`,
/// `container_signed_places`, `container_listed_places` and
/// `document_orphan_blob_reclaims` are emptied by a restore so repairs rerun, signed
/// folder places fail closed until heads are re-verified, and no file is deleted that
/// the restored notes can need.
pub const DEVICE_LOCAL_TABLE_NAMES: &[&str] = &[
    "blob_thumbnails",
    "container_listed_places",
    "container_signed_places",
    "document_orphan_blob_reclaims",
    "folders_left_out",
    "local_repairs",
    "local_sync_notices",
    "organization_key_looks",
    "pending_personal_org_rotations",
    "user_device_chain_checkpoints",
    "user_device_enrollments",
];

/// Returns `true` when `name` (case-insensitive) is device-local.
#[must_use]
pub fn is_device_local_table_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    DEVICE_LOCAL_TABLE_NAMES.contains(&lower.as_str())
}

/// Quotes a SQLite identifier safely (`"..."`, doubling internal `"`).
#[must_use]
pub fn quote_sql_identifier(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

#[derive(Debug, Clone)]
pub(super) struct UserTableDef {
    pub(super) name: String,
    pub(super) sql: String,
}

fn is_virtual_table_sql(sql: &str) -> bool {
    let mut parts = sql.split_whitespace();
    parts
        .next()
        .is_some_and(|w| w.eq_ignore_ascii_case("CREATE"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("VIRTUAL"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("TABLE"))
}

pub(super) fn is_fts5_virtual_table_sql(sql: &str) -> bool {
    is_virtual_table_sql(sql) && sql.to_ascii_lowercase().contains("using fts5")
}

pub(super) fn exec_plain<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
) -> Result<SqlQueryResult, EngineBackupError> {
    Ok(storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })?)
}

pub(super) fn sql_text(row: &SqlRow, col: &str) -> String {
    match row.columns.get(col) {
        Some(SqlValue::Text(s)) => s.clone(),
        _ => String::new(),
    }
}

fn sql_to_backup_value(val: Option<&SqlValue>) -> Result<BackupSqlValue, EngineBackupError> {
    match val {
        None | Some(SqlValue::Null) => Ok(BackupSqlValue::Null),
        Some(SqlValue::Text(s)) => Ok(BackupSqlValue::String(s.clone())),
        Some(SqlValue::Integer(n)) => {
            #[allow(clippy::cast_precision_loss)]
            let f = *n as f64;
            Ok(BackupSqlValue::Number(f))
        }
        Some(SqlValue::Real(f)) => {
            if !f.is_finite() {
                return Err(EngineBackupError::InvalidArchive(
                    "SQLite row contains non-finite float.".to_owned(),
                ));
            }
            Ok(BackupSqlValue::Number(*f))
        }
        Some(SqlValue::Blob(_)) => Err(EngineBackupError::InvalidArchive(
            "SQLite backup tables must not store raw BLOB values.".to_owned(),
        )),
    }
}

fn backup_to_sql_value(val: &BackupSqlValue) -> SqlValue {
    match val {
        BackupSqlValue::Null => SqlValue::Null,
        BackupSqlValue::String(s) => SqlValue::Text(s.clone()),
        BackupSqlValue::Number(n) => {
            if n.is_finite()
                && n.fract() == 0.0
                && *n >= -9_007_199_254_740_991.0
                && *n <= 9_007_199_254_740_991.0
            {
                #[allow(clippy::cast_possible_truncation)]
                SqlValue::Integer(*n as i64)
            } else {
                SqlValue::Real(*n)
            }
        }
    }
}

pub(super) fn list_user_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<UserTableDef>, EngineBackupError> {
    let res = exec_plain(
        storage,
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name ASC",
    )?;
    Ok(res
        .rows
        .iter()
        .filter_map(|r| {
            let name = sql_text(r, "name");
            let sql = sql_text(r, "sql");
            (!name.is_empty()).then_some(UserTableDef { name, sql })
        })
        .collect())
}

fn list_user_indexes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<BackupIndex>, EngineBackupError> {
    let res = exec_plain(
        storage,
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name ASC",
    )?;
    Ok(res
        .rows
        .iter()
        .filter_map(|r| {
            let name = sql_text(r, "name");
            let sql = sql_text(r, "sql");
            let table_name = sql_text(r, "tbl_name");
            (!name.is_empty() && !sql.is_empty()).then_some(BackupIndex {
                name,
                sql,
                table_name,
            })
        })
        .collect())
}

fn filter_regular_tables(all: &[UserTableDef]) -> Vec<UserTableDef> {
    let mut shadows = StringSet::new();
    for table in all {
        if is_virtual_table_sql(&table.sql) {
            let lower = table.name.to_ascii_lowercase();
            for suffix in FTS5_SHADOW_SUFFIXES {
                shadows.insert(format!("{lower}{suffix}"));
            }
        }
    }
    all.iter()
        .filter(|t| {
            !is_virtual_table_sql(&t.sql)
                && !shadows.contains(&t.name.to_ascii_lowercase())
                && !is_device_local_table_name(&t.name)
        })
        .cloned()
        .collect()
}

pub(super) fn read_table_backup<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &UserTableDef,
) -> Result<BackupTable, EngineBackupError> {
    let col_res = exec_plain(
        storage,
        &format!("PRAGMA table_info({})", quote_sql_identifier(&table.name)),
    )?;
    let columns: Vec<String> = col_res
        .rows
        .iter()
        .map(|r| sql_text(r, "name"))
        .filter(|s| !s.is_empty())
        .collect();
    let mut rows = Vec::new();
    if !columns.is_empty() {
        let col_sql = columns
            .iter()
            .map(|c| quote_sql_identifier(c))
            .collect::<Vec<_>>()
            .join(", ");
        let data_res = exec_plain(
            storage,
            &format!(
                "SELECT {col_sql} FROM {}",
                quote_sql_identifier(&table.name)
            ),
        )?;
        rows.reserve(data_res.rows.len());
        for sql_row in &data_res.rows {
            let mut fields = Vec::with_capacity(columns.len());
            for col in &columns {
                fields.push((col.clone(), sql_to_backup_value(sql_row.columns.get(col))?));
            }
            rows.push(BackupRow { fields });
        }
    }
    Ok(BackupTable {
        name: table.name.clone(),
        sql: table.sql.clone(),
        columns,
        rows,
    })
}

/// Snapshot of regular SQLite tables, indexes, and referenced attachment keys.
#[derive(Debug, Clone, PartialEq)]
pub struct BackupDatabaseSnapshot {
    /// Non-virtual, non-device-local tables with their rows.
    pub tables: Vec<BackupTable>,
    /// Indexes attached to `tables`.
    pub indexes: Vec<BackupIndex>,
    /// Distinct attachment `storage_key` values referenced by SQLite rows.
    pub storage_keys: Vec<String>,
}

/// Reads all regular (non-virtual, non-FTS-shadow, non-device-local) SQLite
/// tables, rows, and indexes plus referenced attachment blob storage keys.
///
/// # Errors
/// Returns [`EngineBackupError`] on SQLite query or schema validation failure.
pub fn read_backup_database<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<BackupDatabaseSnapshot, EngineBackupError> {
    let all_tables = list_user_tables(storage)?;
    let regular = filter_regular_tables(&all_tables);
    let regular_lower = tearleads_core::canonical::StringSet::from_iter(
        regular.iter().map(|t| t.name.to_ascii_lowercase()),
    );
    let indexes: Vec<BackupIndex> = list_user_indexes(storage)?
        .into_iter()
        .filter(|idx| regular_lower.contains(&idx.table_name.to_ascii_lowercase()))
        .collect();
    let mut tables = Vec::with_capacity(regular.len());
    for def in &regular {
        tables.push(read_table_backup(storage, def)?);
    }
    validate_backup_schema(&tables, &indexes)?;
    let storage_keys = list_referenced_blob_storage_keys(storage, &regular)?;
    Ok(BackupDatabaseSnapshot {
        tables,
        indexes,
        storage_keys,
    })
}

fn list_referenced_blob_storage_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    regular_tables: &[UserTableDef],
) -> Result<Vec<String>, EngineBackupError> {
    let mut queries = Vec::new();
    for target in [
        "document_pending_attachments",
        "document_attachment_blob_projection",
    ] {
        if let Some(actual) = regular_tables
            .iter()
            .find(|t| t.name.eq_ignore_ascii_case(target))
            .map(|t| t.name.as_str())
        {
            queries.push(format!(
                "SELECT storage_key FROM {} WHERE storage_key <> ''",
                quote_sql_identifier(actual)
            ));
        }
    }
    if queries.is_empty() {
        return Ok(Vec::new());
    }
    let res = exec_plain(
        storage,
        &format!(
            "SELECT DISTINCT storage_key FROM ({}) ORDER BY storage_key ASC",
            queries.join(" UNION ALL ")
        ),
    )?;
    Ok(res
        .rows
        .iter()
        .map(|r| sql_text(r, "storage_key"))
        .filter(|s| !s.is_empty())
        .collect())
}

fn insert_backup_table<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &BackupTable,
) -> Result<(), EngineBackupError> {
    let quoted_table = quote_sql_identifier(&table.name);
    for row in &table.rows {
        let present_cols: Vec<&String> = table
            .columns
            .iter()
            .filter(|col| row.get(col).is_some())
            .collect();
        if present_cols.is_empty() {
            let _ = exec_plain(
                storage,
                &format!("INSERT INTO {quoted_table} DEFAULT VALUES"),
            )?;
            continue;
        }
        let col_sql = present_cols
            .iter()
            .map(|c| quote_sql_identifier(c))
            .collect::<Vec<_>>()
            .join(", ");
        let placeholders = (1..=present_cols.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let bindings: Vec<SqlValue> = present_cols
            .iter()
            .map(|col| row.get(col).map_or(SqlValue::Null, backup_to_sql_value))
            .collect();
        let _ = storage.exec(&SqlQuery {
            sql: format!("INSERT INTO {quoted_table} ({col_sql}) VALUES ({placeholders})"),
            bindings,
        })?;
    }
    Ok(())
}

/// Atomically replaces all non-device-local SQLite tables with `tables`/`indexes`
/// while preserving monotonic security anchors, migrating the schema up to the
/// current build version, reconciling purged documents, giving every document a
/// new writer number through `peer_salt`, and rebuilding FTS5.
///
/// Returns the number of external-content FTS5 virtual tables rebuilt.
///
/// # Errors
/// Returns [`EngineBackupError`] and rolls back the entire transaction on any
/// schema, anchor-merge, migration, or SQLite failure.
pub fn restore_backup_database<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[BackupTable],
    indexes: &[BackupIndex],
    peer_salt: &str,
    now_ms: u64,
    now_iso: &str,
) -> Result<usize, EngineBackupError> {
    validate_backup_schema(tables, indexes)?;
    let fk_res = exec_plain(storage, "PRAGMA foreign_keys")?;
    let fk_was_on = matches!(
        fk_res
            .rows
            .first()
            .and_then(|r| r.columns.get("foreign_keys")),
        Some(SqlValue::Integer(1))
    );
    if fk_was_on {
        let _ = exec_plain(storage, "PRAGMA foreign_keys = OFF")?;
    }

    let result = replace_database_in_tx(storage, tables, indexes, peer_salt, now_ms, now_iso);
    if fk_was_on {
        let _ = exec_plain(storage, "PRAGMA foreign_keys = ON");
    }
    result
}

#[allow(clippy::cast_precision_loss)]
fn replace_database_in_tx<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[BackupTable],
    indexes: &[BackupIndex],
    peer_salt: &str,
    now_ms: u64,
    now_iso: &str,
) -> Result<usize, EngineBackupError> {
    let _ = exec_plain(storage, "BEGIN IMMEDIATE")?;
    let outcome = (|| -> Result<usize, EngineBackupError> {
        let all_current = list_user_tables(storage)?;
        let virtual_tables: Vec<UserTableDef> = all_current
            .iter()
            .filter(|t| is_virtual_table_sql(&t.sql))
            .cloned()
            .collect();
        let current_regular = filter_regular_tables(&all_current);
        let current_names: Vec<String> = current_regular.iter().map(|t| t.name.clone()).collect();
        let current_lower = tearleads_core::canonical::StringSet::from_iter(
            current_regular.iter().map(|t| t.name.to_ascii_lowercase()),
        );
        let mut current_anchors = Vec::new();
        for t in &current_regular {
            if is_security_anchor_table_name(&t.name) {
                current_anchors.push(read_table_backup(storage, t)?);
            }
        }
        let filtered_restored: Vec<BackupTable> = tables
            .iter()
            .filter(|t| !is_device_local_table_name(&t.name))
            .cloned()
            .collect();
        let merged_tables =
            merge_all_security_anchors(&current_anchors, &filtered_restored, now_ms as f64)?;

        let current_indexes: Vec<BackupIndex> = list_user_indexes(storage)?
            .into_iter()
            .filter(|idx| current_lower.contains(&idx.table_name.to_ascii_lowercase()))
            .collect();
        let filtered_indexes: Vec<BackupIndex> = indexes
            .iter()
            .filter(|idx| !is_device_local_table_name(&idx.table_name))
            .cloned()
            .collect();
        let merged_indexes =
            merge_security_anchor_indexes(&current_indexes, &current_names, &filtered_indexes);

        for vt in virtual_tables.iter().rev() {
            let _ = exec_plain(
                storage,
                &format!("DROP TABLE IF EXISTS {}", quote_sql_identifier(&vt.name)),
            )?;
        }
        for tbl in current_regular.iter().rev() {
            let _ = exec_plain(
                storage,
                &format!("DROP TABLE IF EXISTS {}", quote_sql_identifier(&tbl.name)),
            )?;
        }
        for tbl in &merged_tables {
            let _ = exec_plain(storage, &tbl.sql)?;
        }
        for tbl in &merged_tables {
            insert_backup_table(storage, tbl)?;
        }
        for idx in &merged_indexes {
            let _ = exec_plain(storage, &idx.sql)?;
        }
        // The restored rows are not the ones this device has corrected.
        let _ = exec_plain(storage, "DROP TABLE IF EXISTS \"local_repairs\"")?;
        // Verified signed places are derived from signed heads; clear them on
        // restore so older snapshots never roll back revoked readers.
        let _ = exec_plain(storage, "DROP TABLE IF EXISTS \"container_signed_places\"")?;
        let _ = exec_plain(storage, "DROP TABLE IF EXISTS \"container_listed_places\"")?;
        // The history of a restored note can need a file that nothing used before.
        let _ = exec_plain(
            storage,
            "DROP TABLE IF EXISTS \"document_orphan_blob_reclaims\"",
        )?;
        // The backup can be older than a table, and the engine keeps running.
        ensure_all_client_tables(storage, i64::try_from(now_ms).unwrap_or(i64::MAX))?;
        reconcile_restored_backup_documents(storage, peer_salt, now_iso)?;
        rebuild_all_fts5_tables(storage)
    })();

    match outcome {
        Ok(rebuilt) => {
            if let Err(err) = exec_plain(storage, "COMMIT") {
                let _ = exec_plain(storage, "ROLLBACK");
                return Err(err);
            }
            run_local_repairs(storage, i64::try_from(now_ms).unwrap_or(i64::MAX));
            Ok(rebuilt)
        }
        Err(err) => {
            let _ = exec_plain(storage, "ROLLBACK");
            Err(err)
        }
    }
}
