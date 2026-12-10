//! Monotonic security-anchor restore merges for access-manifest and
//! principal-policy checkpoints.

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, map_backup_rows_by_scope,
    project_backup_row, require_hash, require_positive_integer, require_string,
    require_timestamp_ms, validate_backup_table_columns,
};
use crate::repos::checkpoints::{
    AccessManifestCheckpointDecision, PrincipalPolicyCheckpointDecision, PrincipalPolicyPinRef,
    PrincipalPolicyStateRef, decide_access_manifest_checkpoint_transition,
    decide_principal_policy_checkpoint_transition,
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
        let current_epoch = i64::try_from(require_positive_integer(
            &current_row,
            "epoch",
            ACCESS_MANIFEST_LABEL,
        )?)
        .map_err(|_| {
            BackupError::invalid("Access manifest checkpoint backup has an invalid epoch value")
        })?;
        let restored_epoch = i64::try_from(require_positive_integer(
            &restored_row,
            "epoch",
            ACCESS_MANIFEST_LABEL,
        )?)
        .map_err(|_| {
            BackupError::invalid("Access manifest checkpoint backup has an invalid epoch value")
        })?;
        let current_hash = require_hash(&current_row, "manifest_hash", ACCESS_MANIFEST_LABEL)?;
        let restored_hash = require_hash(&restored_row, "manifest_hash", ACCESS_MANIFEST_LABEL)?;
        match decide_access_manifest_checkpoint_transition(
            Some((current_epoch, current_hash)),
            restored_epoch,
            restored_hash,
        ) {
            AccessManifestCheckpointDecision::Advance => {
                merged.insert(
                    key,
                    project_backup_row(&template.columns, &restored_row, Some(&current_row)),
                );
            }
            AccessManifestCheckpointDecision::KeepExisting
            | AccessManifestCheckpointDecision::Rollback { .. } => {}
            AccessManifestCheckpointDecision::Equivocation { .. } => {
                return Err(BackupError::invalid(
                    "Backup conflicts with an access manifest checkpoint",
                ));
            }
            AccessManifestCheckpointDecision::InvalidEpoch => {
                return Err(BackupError::invalid(
                    "Access manifest checkpoint backup has an invalid epoch value",
                ));
            }
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: merged.into_rows(),
    }))
}

fn read_policy_pin_ref(row: &BackupRow) -> Result<PrincipalPolicyPinRef<'_>, BackupError> {
    let all_null = ["version", "state_hash", "updated_at"]
        .iter()
        .all(|col| matches!(row.get(col), Some(BackupSqlValue::Null)));
    if all_null {
        return Ok(PrincipalPolicyPinRef::OwnerOnly);
    }
    let version = i64::try_from(require_positive_integer(
        row,
        "version",
        PRINCIPAL_POLICY_LABEL,
    )?)
    .map_err(|_| {
        BackupError::invalid("Principal policy checkpoint backup has an invalid version value")
    })?;
    let state_hash = require_hash(row, "state_hash", PRINCIPAL_POLICY_LABEL)?;
    let _ = require_timestamp_ms(row, "updated_at", PRINCIPAL_POLICY_LABEL)?;
    Ok(PrincipalPolicyPinRef::Pinned {
        version,
        state_hash,
    })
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
    let _ = read_policy_pin_ref(row)?;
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
        let current_state = PrincipalPolicyStateRef {
            organization_id: require_string(
                &current_row,
                "organization_id",
                PRINCIPAL_POLICY_LABEL,
            )?,
            pin: read_policy_pin_ref(&current_row)?,
        };
        let restored_state = PrincipalPolicyStateRef {
            organization_id: require_string(
                &restored_row,
                "organization_id",
                PRINCIPAL_POLICY_LABEL,
            )?,
            pin: read_policy_pin_ref(&restored_row)?,
        };
        match decide_principal_policy_checkpoint_transition(Some(current_state), restored_state) {
            PrincipalPolicyCheckpointDecision::OwnershipMismatch => {
                return Err(BackupError::invalid(
                    "Backup conflicts with principal policy organization ownership",
                ));
            }
            PrincipalPolicyCheckpointDecision::Equivocation { .. } => {
                return Err(BackupError::invalid(
                    "Backup conflicts with a principal policy checkpoint",
                ));
            }
            PrincipalPolicyCheckpointDecision::InvalidVersion => {
                return Err(BackupError::invalid(
                    "Principal policy checkpoint backup has an invalid version value",
                ));
            }
            PrincipalPolicyCheckpointDecision::Advance => {
                rows.insert(
                    key,
                    project_backup_row(&template.columns, &restored_row, Some(&current_row)),
                );
            }
            PrincipalPolicyCheckpointDecision::KeepExisting
            | PrincipalPolicyCheckpointDecision::Rollback { .. } => {}
        }
    }

    Ok(Some(BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    }))
}
