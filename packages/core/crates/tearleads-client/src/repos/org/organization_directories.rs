//! Repository for `organization_policy_directories`, the verified local cache
//! of immutable organization authority directory payloads.

use crate::ports::{SqlValue, StoragePort};

use super::row_reader::RowReader;
use super::{RepoError, exec_sql, opt_i64, run_in_savepoint};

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
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "organization_policy_directories"
                     (organization_id, version, state_hash, payload_ciphertext_hash, ciphertext)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT (organization_id, version, state_hash) DO UPDATE SET
                     payload_ciphertext_hash = excluded.payload_ciphertext_hash,
                     ciphertext = excluded.ciphertext"#,
                vec![
                    SqlValue::Text(row.organization_id.clone()),
                    SqlValue::Integer(row.version),
                    SqlValue::Text(row.state_hash.clone()),
                    SqlValue::Text(row.payload_ciphertext_hash.clone()),
                    SqlValue::Text(row.ciphertext.clone()),
                ],
            )?;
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
    let table = "organization_policy_directories";
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, version, state_hash, payload_ciphertext_hash, ciphertext
           FROM "organization_policy_directories"
           WHERE organization_id = ?1
             AND version >= ?2
             AND version <= ?3
           ORDER BY version ASC, state_hash ASC"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Integer(min_version),
            SqlValue::Integer(max_version),
        ],
    )?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let mut r = RowReader::new(row, table);
        let rec = OrganizationPolicyDirectoryRow {
            organization_id: r.req_text("organization_id"),
            version: r.req_i64("version"),
            state_hash: r.req_text("state_hash"),
            payload_ciphertext_hash: r.req_text("payload_ciphertext_hash"),
            ciphertext: r.req_text("ciphertext"),
        };
        out.push(r.finish(rec)?);
    }
    Ok(out)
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
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    opt_i64(row, "organization_policy_directories", "max_version")
}
