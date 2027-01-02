//! Monotonic security-anchor restore merges for `organization_founders` and
//! `principal_grant_retirements`.

use super::BackupError;
use super::anchor_table::AnchorTable;
use super::table::BackupTable;

const FOUNDERS: AnchorTable = AnchorTable {
    name: "organization_founders",
    label: "Organization founder",
    columns: &[
        "organization_id",
        "user_id",
        "signing_key_fingerprint",
        "genesis_state_hash",
    ],
    key: &["organization_id"],
    validate: |row| {
        for column in FOUNDERS.columns {
            FOUNDERS.text(row, column)?;
        }
        Ok(())
    },
};

const RETIREMENTS: AnchorTable = AnchorTable {
    name: "principal_grant_retirements",
    label: "Principal grant retirement",
    columns: &[
        "organization_id",
        "container_id",
        "principal_id",
        "policy_state_hash",
    ],
    key: &["organization_id", "container_id"],
    validate: |row| {
        for column in ["organization_id", "container_id", "principal_id"] {
            RETIREMENTS.text(row, column)?;
        }
        RETIREMENTS.hash(row, "policy_state_hash")?;
        Ok(())
    },
};

/// Monotonically merges `organization_founders`: restores may add new founder
/// pins, never erase or replace an existing one.
///
/// # Errors
/// Returns [`BackupError::Invalid`] on malformed data or founder disagreement.
pub fn merge_organization_founders(
    current: Option<&BackupTable>,
    restored: Option<&BackupTable>,
) -> Result<Option<BackupTable>, BackupError> {
    FOUNDERS.merge(current, restored, |own, from_file| {
        if FOUNDERS
            .columns
            .iter()
            .any(|column| own.get(column) != from_file.get(column))
        {
            return Err(BackupError::invalid(
                "Backup conflicts with an organization's pinned founder",
            ));
        }
        Ok(None)
    })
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
    RETIREMENTS.merge(current, restored, |_, _| Ok(None))
}
