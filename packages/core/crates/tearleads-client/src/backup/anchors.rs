//! What a restore makes of the access-manifest and principal-policy checkpoints of a
//! file.
//!
//! This device keeps its own as they are. Anybody can have written the file, so what it
//! says beyond them only goes to `restored_checkpoints`, and refuses nothing.

use super::BackupError;
use super::table::{
    BackupRow, BackupSqlValue, BackupTable, ScopeRowMap, map_backup_rows_by_scope, require_hash,
    require_positive_integer, require_string, require_timestamp_ms, validate_backup_table_columns,
};
use crate::repos::checkpoints::{
    AccessManifestCheckpointDecision, PrincipalPolicyCheckpointDecision, PrincipalPolicyPinRef,
    PrincipalPolicyStateRef, decide_access_manifest_checkpoint_transition,
    decide_principal_policy_checkpoint_transition,
};
use crate::repos::restored_checkpoints::RestoredCheckpoint;

/// The checkpoints of this device and of a file.
#[derive(Debug, Clone, PartialEq)]
pub struct MergedCheckpoints {
    /// The table of this device, unchanged. It is empty if only the file has one.
    pub own: Option<BackupTable>,
    /// What the file says beyond it.
    pub from_file: Vec<RestoredCheckpoint>,
}

/// The table that a restore writes: `rows` of this device, defined as `template` is.
fn own_table(template: Option<&BackupTable>, rows: ScopeRowMap) -> Option<BackupTable> {
    template.map(|template| BackupTable {
        name: template.name.clone(),
        sql: template.sql.clone(),
        columns: template.columns.clone(),
        rows: rows.into_rows(),
    })
}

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

fn read_access_manifest_epoch(row: &BackupRow) -> Result<i64, BackupError> {
    i64::try_from(require_positive_integer(
        row,
        "epoch",
        ACCESS_MANIFEST_LABEL,
    )?)
    .map_err(|_| {
        BackupError::invalid("Access manifest checkpoint backup has an invalid epoch value")
    })
}

/// Compares the `access_manifest_checkpoints` of a file with those of this device.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed columns/rows or same-epoch
/// manifest-hash equivocation.
pub fn merge_access_manifest_checkpoints(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<MergedCheckpoints, BackupError> {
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

    let own = read_rows(current)?;
    let mut from_file = Vec::new();
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let text = |column| require_string(&restored_row, column, ACCESS_MANIFEST_LABEL);
        let epoch = read_access_manifest_epoch(&restored_row)?;
        let hash = require_hash(&restored_row, "manifest_hash", ACCESS_MANIFEST_LABEL)?;
        let known = match own.get(&key) {
            Some(row) => Some((
                read_access_manifest_epoch(row)?,
                require_hash(row, "manifest_hash", ACCESS_MANIFEST_LABEL)?,
            )),
            None => None,
        };
        match decide_access_manifest_checkpoint_transition(known, epoch, hash) {
            AccessManifestCheckpointDecision::Advance => from_file.push(RestoredCheckpoint {
                object_kind: text("object_kind")?.to_owned(),
                object_id: text("object_id")?.to_owned(),
                organization_id: text("organization_id")?.to_owned(),
                position: epoch,
                hash: hash.to_owned(),
            }),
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
    Ok(MergedCheckpoints {
        own: own_table(current.or(restored), own),
        from_file,
    })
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

fn read_policy_state_ref(row: &BackupRow) -> Result<PrincipalPolicyStateRef<'_>, BackupError> {
    Ok(PrincipalPolicyStateRef {
        organization_id: require_string(row, "organization_id", PRINCIPAL_POLICY_LABEL)?,
        pin: read_policy_pin_ref(row)?,
    })
}

/// Compares the `principal_policy_checkpoints` of a file with those of this device.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] on malformed data, ownership disagreement,
/// or forked same-version state hashes.
pub fn merge_principal_policy_checkpoints(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<MergedCheckpoints, BackupError> {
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

    let own = read_rows(current)?;
    let mut from_file = Vec::new();
    for (key, restored_row) in read_rows(restored)?.into_entries() {
        let restored_state = read_policy_state_ref(&restored_row)?;
        let known = own.get(&key).map(read_policy_state_ref).transpose()?;
        match decide_principal_policy_checkpoint_transition(known, restored_state) {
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
                // A row without a version names no state that could be compared.
                if let PrincipalPolicyPinRef::Pinned {
                    version,
                    state_hash,
                } = restored_state.pin
                {
                    let text = |column| {
                        require_string(&restored_row, column, PRINCIPAL_POLICY_LABEL)
                            .map(str::to_owned)
                    };
                    from_file.push(RestoredCheckpoint {
                        object_kind: text("principal_type")?,
                        object_id: text("principal_id")?,
                        organization_id: text("organization_id")?,
                        position: version,
                        hash: state_hash.to_owned(),
                    });
                }
            }
            PrincipalPolicyCheckpointDecision::KeepExisting
            | PrincipalPolicyCheckpointDecision::Rollback { .. } => {}
        }
    }
    Ok(MergedCheckpoints {
        own: own_table(current.or(restored), own),
        from_file,
    })
}
