//! Monotonic security-anchor restore merges for access-manifest and
//! principal-policy checkpoints.

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, map_backup_rows_by_scope,
    project_backup_row, require_hash, require_positive_integer, require_string,
    require_timestamp_ms, validate_backup_table_columns,
};

const ACCESS_MANIFEST_TABLE: &str = "access_manifest_checkpoints";
const ACCESS_MANIFEST_LABEL: &str = "Access manifest checkpoint";
const ACCESS_MANIFEST_COLUMNS: &[&str] = &[
    "object_kind",
    "organization_id",
    "object_id",
    "epoch",
    "manifest_hash",
    "updated_at",
];

const PRINCIPAL_POLICY_TABLE: &str = "principal_policy_checkpoints";
const PRINCIPAL_POLICY_LABEL: &str = "Principal policy checkpoint";
const PRINCIPAL_POLICY_COLUMNS: &[&str] = &[
    "principal_type",
    "principal_id",
    "organization_id",
    "version",
    "state_hash",
    "updated_at",
];

fn validate_access_manifest_row(row: &BackupRow) -> Result<(), BackupError> {
    let kind = require_string(row, "object_kind", ACCESS_MANIFEST_LABEL)?;
    if !matches!(kind, "blob" | "container" | "document") {
        return Err(BackupError::invalid(
            "Access manifest checkpoint backup has an invalid object_kind value",
        ));
    }
    let _ = require_string(row, "organization_id", ACCESS_MANIFEST_LABEL)?;
    let _ = require_string(row, "object_id", ACCESS_MANIFEST_LABEL)?;
    let _ = require_positive_integer(row, "epoch", ACCESS_MANIFEST_LABEL)?;
    let _ = require_hash(row, "manifest_hash", ACCESS_MANIFEST_LABEL)?;
    let _ = require_timestamp_ms(row, "updated_at", ACCESS_MANIFEST_LABEL)?;
    Ok(())
}

/// Monotonically merges `access_manifest_checkpoints` tables by highest `epoch`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed columns/rows or same-epoch
/// manifest-hash equivocation.
pub fn merge_access_manifest_checkpoints(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table: Option<&BackupTable>| -> Result<ScopeRowMap, BackupError> {
        let Some(table) = table else {
            return Ok(ScopeRowMap::default());
        };
        validate_backup_table_columns(
            table,
            ACCESS_MANIFEST_TABLE,
            ACCESS_MANIFEST_LABEL,
            ACCESS_MANIFEST_COLUMNS,
        )?;
        map_backup_rows_by_scope(
            table,
            ACCESS_MANIFEST_LABEL,
            &["object_kind", "organization_id", "object_id"],
            validate_access_manifest_row,
        )
    };

    let mut merged = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let Some(current_row) = merged.get(&key).cloned() else {
            merged.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
            continue;
        };
        let current_epoch = require_positive_integer(&current_row, "epoch", ACCESS_MANIFEST_LABEL)?;
        let restored_epoch =
            require_positive_integer(&restored_row, "epoch", ACCESS_MANIFEST_LABEL)?;
        if restored_epoch > current_epoch {
            merged.insert(
                key,
                project_backup_row(&template.columns, &restored_row, Some(&current_row)),
            );
            continue;
        }
        if restored_epoch == current_epoch
            && require_hash(&current_row, "manifest_hash", ACCESS_MANIFEST_LABEL)?
                != require_hash(&restored_row, "manifest_hash", ACCESS_MANIFEST_LABEL)?
        {
            return Err(BackupError::invalid(
                "Backup conflicts with an access manifest checkpoint",
            ));
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: merged.into_rows(),
    }))
}

fn read_policy_pin_version(row: &BackupRow) -> Result<Option<u64>, BackupError> {
    let all_null = ["version", "state_hash", "updated_at"]
        .iter()
        .all(|col| matches!(row.get(col), Some(BackupSqlValue::Null)));
    if all_null {
        return Ok(None);
    }
    let version = require_positive_integer(row, "version", PRINCIPAL_POLICY_LABEL)?;
    let _ = require_hash(row, "state_hash", PRINCIPAL_POLICY_LABEL)?;
    let _ = require_timestamp_ms(row, "updated_at", PRINCIPAL_POLICY_LABEL)?;
    Ok(Some(version))
}

fn validate_principal_policy_row(row: &BackupRow) -> Result<(), BackupError> {
    let principal_type = require_string(row, "principal_type", PRINCIPAL_POLICY_LABEL)?;
    let principal_id = require_string(row, "principal_id", PRINCIPAL_POLICY_LABEL)?;
    let owner = require_string(row, "organization_id", PRINCIPAL_POLICY_LABEL)?;
    if !matches!(principal_type, "group" | "organization") {
        return Err(BackupError::invalid(
            "Principal policy checkpoint backup has an invalid principal_type value",
        ));
    }
    if principal_type == "organization" && principal_id != owner {
        return Err(BackupError::invalid(
            "Principal policy checkpoint backup conflicts with organization identity",
        ));
    }
    let _ = read_policy_pin_version(row)?;
    Ok(())
}

/// Monotonically merges `principal_policy_checkpoints` tables, keeping
/// immutable organization ownership and the highest anti-rollback pin version.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data, ownership disagreement,
/// or forked same-version state hashes.
pub fn merge_principal_policy_checkpoints(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    let Some(template) = current.or(restored) else {
        return Ok(None);
    };
    let read_rows = |table: Option<&BackupTable>| -> Result<ScopeRowMap, BackupError> {
        let Some(table) = table else {
            return Ok(ScopeRowMap::default());
        };
        validate_backup_table_columns(
            table,
            PRINCIPAL_POLICY_TABLE,
            PRINCIPAL_POLICY_LABEL,
            PRINCIPAL_POLICY_COLUMNS,
        )?;
        map_backup_rows_by_scope(
            table,
            PRINCIPAL_POLICY_LABEL,
            &["principal_type", "principal_id"],
            validate_principal_policy_row,
        )
    };

    let mut rows = read_rows(current)?;
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let Some(current_row) = rows.get(&key).cloned() else {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, None),
            );
            continue;
        };
        if require_string(&current_row, "organization_id", PRINCIPAL_POLICY_LABEL)?
            != require_string(&restored_row, "organization_id", PRINCIPAL_POLICY_LABEL)?
        {
            return Err(BackupError::invalid(
                "Backup conflicts with principal policy organization ownership",
            ));
        }
        let current_ver = read_policy_pin_version(&current_row)?;
        let restored_ver = read_policy_pin_version(&restored_row)?;
        let Some(restored_version) = restored_ver else {
            continue;
        };
        if current_ver.is_none_or(|ver| restored_version > ver) {
            rows.insert(
                key,
                project_backup_row(&template.columns, &restored_row, Some(&current_row)),
            );
            continue;
        }
        if current_ver == Some(restored_version)
            && require_hash(&current_row, "state_hash", PRINCIPAL_POLICY_LABEL)?
                != require_hash(&restored_row, "state_hash", PRINCIPAL_POLICY_LABEL)?
        {
            return Err(BackupError::invalid(
                "Backup conflicts with a principal policy checkpoint",
            ));
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    }))
}
