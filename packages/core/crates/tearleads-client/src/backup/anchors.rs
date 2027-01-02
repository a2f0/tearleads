//! What a restore makes of the access-manifest and principal-policy checkpoints of a
//! file.
//!
//! This device keeps its own as they are. Anybody can have written the file, so what it
//! says beyond them only goes to `restored_checkpoints`, and refuses nothing.

use super::BackupError;
use super::anchor_table::AnchorTable;
use super::table::{BackupRow, BackupSqlValue, BackupTable, finish_backup_table};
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

/// Compares the checkpoints of a file with those of this device.
///
/// `beyond` gets the row of this device, if it has one, and the one of the file. It returns
/// what the file says beyond this device.
fn compare(
    table: &AnchorTable,
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
    beyond: fn(Option<&BackupRow>, &BackupRow) -> Result<Option<RestoredCheckpoint>, BackupError>,
) -> Result<MergedCheckpoints, BackupError> {
    let own = table.rows(current)?;
    let mut from_file = Vec::new();
    for (key, row) in table.rows(restored)?.into_entries() {
        from_file.extend(beyond(own.get(&key), &row)?);
    }
    Ok(MergedCheckpoints {
        own: current
            .or(restored)
            .map(|template| finish_backup_table(template, own.into_rows())),
        from_file,
    })
}

const MANIFESTS: AnchorTable = AnchorTable {
    name: "access_manifest_checkpoints",
    label: "Access manifest checkpoint",
    columns: &[
        "object_kind",
        "organization_id",
        "object_id",
        "epoch",
        "manifest_hash",
        "updated_at",
    ],
    key: &["object_kind", "organization_id", "object_id"],
    validate: |row| {
        if !matches!(
            MANIFESTS.text(row, "object_kind")?,
            "blob" | "container" | "document"
        ) {
            return Err(MANIFESTS.invalid_value("object_kind"));
        }
        MANIFESTS.text(row, "organization_id")?;
        MANIFESTS.text(row, "object_id")?;
        read_manifest(row)?;
        MANIFESTS.time_ms(row, "updated_at")?;
        Ok(())
    },
};

/// The epoch and the hash of a manifest.
fn read_manifest(row: &BackupRow) -> Result<(i64, &str), BackupError> {
    Ok((
        MANIFESTS.positive(row, "epoch")?,
        MANIFESTS.hash(row, "manifest_hash")?,
    ))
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
    compare(&MANIFESTS, current, restored, |own, from_file| {
        let known = own.map(read_manifest).transpose()?;
        let (epoch, hash) = read_manifest(from_file)?;
        match decide_access_manifest_checkpoint_transition(known, epoch, hash) {
            AccessManifestCheckpointDecision::Advance => {
                let text = |column| MANIFESTS.text(from_file, column).map(str::to_owned);
                Ok(Some(RestoredCheckpoint {
                    object_kind: text("object_kind")?,
                    object_id: text("object_id")?,
                    organization_id: text("organization_id")?,
                    position: epoch,
                    hash: hash.to_owned(),
                }))
            }
            AccessManifestCheckpointDecision::KeepExisting
            | AccessManifestCheckpointDecision::Rollback { .. } => Ok(None),
            AccessManifestCheckpointDecision::Equivocation { .. } => Err(BackupError::invalid(
                "Backup conflicts with an access manifest checkpoint",
            )),
            AccessManifestCheckpointDecision::InvalidEpoch => Err(MANIFESTS.invalid_value("epoch")),
        }
    })
}

const POLICIES: AnchorTable = AnchorTable {
    name: "principal_policy_checkpoints",
    label: "Principal policy checkpoint",
    columns: &[
        "principal_type",
        "principal_id",
        "organization_id",
        "version",
        "state_hash",
        "updated_at",
    ],
    key: &["principal_type", "principal_id"],
    validate: |row| {
        let principal_type = POLICIES.text(row, "principal_type")?;
        let principal_id = POLICIES.text(row, "principal_id")?;
        let owner = POLICIES.text(row, "organization_id")?;
        if !matches!(principal_type, "group" | "organization") {
            return Err(POLICIES.invalid_value("principal_type"));
        }
        if principal_type == "organization" && principal_id != owner {
            return Err(BackupError::invalid(
                "Principal policy checkpoint backup conflicts with organization identity",
            ));
        }
        read_policy_pin_ref(row)?;
        Ok(())
    },
};

fn read_policy_pin_ref(row: &BackupRow) -> Result<PrincipalPolicyPinRef<'_>, BackupError> {
    let all_null = ["version", "state_hash", "updated_at"]
        .iter()
        .all(|col| matches!(row.get(col), Some(BackupSqlValue::Null)));
    if all_null {
        return Ok(PrincipalPolicyPinRef::OwnerOnly);
    }
    let version = POLICIES.positive(row, "version")?;
    let state_hash = POLICIES.hash(row, "state_hash")?;
    POLICIES.time_ms(row, "updated_at")?;
    Ok(PrincipalPolicyPinRef::Pinned {
        version,
        state_hash,
    })
}

fn read_policy_state_ref(row: &BackupRow) -> Result<PrincipalPolicyStateRef<'_>, BackupError> {
    Ok(PrincipalPolicyStateRef {
        organization_id: POLICIES.text(row, "organization_id")?,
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
    compare(&POLICIES, current, restored, |own, from_file| {
        let known = own.map(read_policy_state_ref).transpose()?;
        let state = read_policy_state_ref(from_file)?;
        match decide_principal_policy_checkpoint_transition(known, state) {
            PrincipalPolicyCheckpointDecision::OwnershipMismatch => Err(BackupError::invalid(
                "Backup conflicts with principal policy organization ownership",
            )),
            PrincipalPolicyCheckpointDecision::Equivocation { .. } => Err(BackupError::invalid(
                "Backup conflicts with a principal policy checkpoint",
            )),
            PrincipalPolicyCheckpointDecision::InvalidVersion => {
                Err(POLICIES.invalid_value("version"))
            }
            PrincipalPolicyCheckpointDecision::KeepExisting
            | PrincipalPolicyCheckpointDecision::Rollback { .. } => Ok(None),
            PrincipalPolicyCheckpointDecision::Advance => {
                // A row without a version names no state that could be compared.
                let PrincipalPolicyPinRef::Pinned {
                    version,
                    state_hash,
                } = state.pin
                else {
                    return Ok(None);
                };
                let text = |column| POLICIES.text(from_file, column).map(str::to_owned);
                Ok(Some(RestoredCheckpoint {
                    object_kind: text("principal_type")?,
                    object_id: text("principal_id")?,
                    organization_id: text("organization_id")?,
                    position: version,
                    hash: state_hash.to_owned(),
                }))
            }
        }
    })
}
