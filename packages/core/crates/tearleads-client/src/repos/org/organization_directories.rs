//! Repository for `organization_policy_directories`, the verified local cache
//! of immutable organization authority directory payloads.

use crate::ports::StoragePort;

use super::{
    RepoError, TableRow, WritableRow, binds, exec_sql, opt_i64, run_in_savepoint, text_binds,
    writable_row,
};

/// Persisted verified organization directory payload row in
/// `organization_policy_directories`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationPolicyDirectoryRow {
    /// Owning organization id.
    pub organization_id: String,
    /// Organization policy version (`>= 1`).
    pub version: i64,
    /// Signed organization policy `stateHash` (64-hex lowercase).
    pub state_hash: String,
    /// Verified SHA-256 hex digest of `ciphertext` matching `state.payloadCiphertextHash`.
    pub payload_ciphertext_hash: String,
    /// Verified base64-encoded v2 organization authority descriptor payload.
    pub ciphertext: String,
}

writable_row! { OrganizationPolicyDirectoryRow in "organization_policy_directories" =>
    organization_id, version, state_hash, payload_ciphertext_hash, ciphertext
}

/// Batch-upserts verified organization directory rows into
/// `organization_policy_directories` inside a `SAVEPOINT`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_organization_policy_directories<S: StoragePort + ?Sized>(
    storage: &mut S,
    rows: &[OrganizationPolicyDirectoryRow],
) -> Result<(), RepoError> {
    if rows.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "write_org_policy_dirs", |tx| {
        for row in rows {
            row.upsert(tx, "organization_id, version, state_hash")?;
        }
        Ok(())
    })
}

/// Reads cached organization directory rows for `organization_id` within
/// `[min_version, max_version]`, ordered by ascending `version`, `state_hash`.
///
/// Consumed by the zero-HTTP warm `PolicyHistoryPageReadStep` reader (follow-up
/// PR 4 for #3424). Callers must re-verify each row's `ciphertext` digest
/// against the verified `principal_history_entries` state's
/// `payloadCiphertextHash` before trusting it.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_organization_policy_directories_range<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    min_version: i64,
    max_version: i64,
) -> Result<Vec<OrganizationPolicyDirectoryRow>, RepoError> {
    if min_version > max_version {
        return Ok(Vec::new());
    }
    OrganizationPolicyDirectoryRow::all(
        storage,
        "WHERE organization_id = ?1 AND version >= ?2 AND version <= ?3
         ORDER BY version ASC, state_hash ASC",
        binds![organization_id, min_version, max_version],
    )
}

/// Returns the highest cached organization policy version in
/// `organization_policy_directories` for `organization_id`, or `None`.
///
/// Consumed by background policy warming and delta directory reads (follow-up
/// PRs 3–4 for #3424).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn max_cached_organization_directory_version<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<i64>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT MAX(version) AS max_version
           FROM "organization_policy_directories"
           WHERE organization_id = ?1"#,
        text_binds(&[organization_id]),
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    opt_i64(row, "organization_policy_directories", "max_version")
}
