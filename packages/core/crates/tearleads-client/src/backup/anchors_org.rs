//! Monotonic security-anchor restore merges for `organization_founders` and
//! `principal_grant_retirements`.

use super::BackupError;
use super::anchors_pins::col_str;
use super::table::{
    BackupRow, BackupTable, ScopeRowMap, finish_backup_table, project_backup_row,
    read_scoped_backup_rows, require_hash, require_string,
};

const FOUNDER_COLUMNS: &[&str] = &[
    "organization_id",
    "user_id",
    "signing_key_fingerprint",
    "genesis_state_hash",
];
const RETIREMENT_COLUMNS: &[&str] = &[
    "organization_id",
    "container_id",
    "principal_id",
    "policy_state_hash",
];

fn merge_monotonic_table(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
    spec: (&str, &str, &[&str], &[&str]),
    validate: fn(&BackupRow) -> Result<(), BackupError>,
    on_existing: fn(&BackupRow, &BackupRow) -> Result<(), BackupError>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let (table_name, label, columns, key_columns) = spec;
    let mut rows: ScopeRowMap =
        read_scoped_backup_rows(current, table_name, label, columns, key_columns, validate)?;
    let incoming =
        read_scoped_backup_rows(restored, table_name, label, columns, key_columns, validate)?;
    for (key, restored_row) in incoming.into_entries() {
        if let Some(current_row) = rows.get(&key) {
            on_existing(current_row, &restored_row)?;
        } else {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
        }
    }
    Ok(Some(finish_backup_table(template, rows.into_rows())))
}

/// Monotonically merges `organization_founders`: restores may add new founder
/// pins, never erase or replace an existing one.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed data or founder disagreement.
pub fn merge_organization_founders(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    merge_monotonic_table(
        current,
        restored,
        (
            "organization_founders",
            "Organization founder",
            FOUNDER_COLUMNS,
            &["organization_id"],
        ),
        |row| {
            for &col in FOUNDER_COLUMNS {
                let _ = require_string(row, col, "Organization founder")?;
            }
            Ok(())
        },
        |current_row, restored_row| {
            if FOUNDER_COLUMNS
                .iter()
                .any(|&col| col_str(current_row, col) != col_str(restored_row, col))
            {
                return Err(BackupError::invalid(
                    "Backup conflicts with an organization's pinned founder",
                ));
            }
            Ok(())
        },
    )
}

/// Monotonically unions `principal_grant_retirements`, preserving the first local
/// observation for each `(organization_id, container_id)` retirement.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed columns or rows.
pub fn merge_principal_grant_retirements(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    merge_monotonic_table(
        current,
        restored,
        (
            "principal_grant_retirements",
            "Principal grant retirement",
            RETIREMENT_COLUMNS,
            &["organization_id", "container_id"],
        ),
        |row| {
            for &col in &["organization_id", "container_id", "principal_id"] {
                let _ = require_string(row, col, "Principal grant retirement")?;
            }
            let _ = require_hash(row, "policy_state_hash", "Principal grant retirement")?;
            Ok(())
        },
        |_current_row, _restored_row| Ok(()),
    )
}
