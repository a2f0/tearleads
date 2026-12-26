//! Repository for `organization_leave_request_checks`: which pending leave
//! requests this device verified, and against what.

use super::{RepoError, exec_sql, opt_i64_bind, opt_text_bind, req_text};
use crate::ports::{SqlValue, StoragePort};

/// Holds while a check `c` of the directory user `u` still counts: same request,
/// same Members head, and no newer device chain for that root identity is known.
pub(super) const CURRENT_CHECK_SQL: &str = concat!(
    r#"SELECT 1 FROM "organization_leave_request_checks" c "#,
    r#"JOIN "organization_read_model_state" s ON s.organization_id = c.organization_id "#,
    "WHERE c.organization_id = u.organization_id AND c.user_id = u.user_id ",
    "AND c.request = u.leave_request AND c.members_state_hash = s.member_group_state_hash ",
    "AND (c.device_chain_version IS NULL OR (",
    "c.root_signing_key_fingerprint IS NOT NULL AND c.root_recovery_key_fingerprint IS NOT NULL ",
    r#"AND NOT EXISTS (SELECT 1 FROM "user_device_chain_checkpoints" k "#,
    "WHERE k.identity_trust_domain = c.identity_trust_domain AND k.user_id = c.user_id ",
    "AND k.root_signing_key_fingerprint = c.root_signing_key_fingerprint ",
    "AND k.root_recovery_key_fingerprint = c.root_recovery_key_fingerprint ",
    "AND k.version > c.device_chain_version)))",
);

/// A leave request as the directory holds it, not checked yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UncheckedLeaveRequest {
    /// Member whose directory entry carries the request.
    pub user_id: String,
    /// The request as JSON, exactly as the directory stores it.
    pub request: String,
}

/// Outcome of checking one leave request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaveRequestCheck<'a> {
    /// Organization the directory belongs to.
    pub organization_id: &'a str,
    /// Member whose directory entry carries the request.
    pub user_id: &'a str,
    /// The request as JSON, exactly as the directory stores it.
    pub request: &'a str,
    /// Verified Members head it was judged against.
    pub members_state_hash: &'a str,
    /// Identity trust domain of the device chain.
    pub identity_trust_domain: &'a str,
    /// Root signing key fingerprint of the device chain it was judged against,
    /// or `None` when the root key signed it or it was refused before chain check.
    pub root_signing_key_fingerprint: Option<&'a str>,
    /// Root recovery key fingerprint of the device chain it was judged against,
    /// or `None` when the root key signed it or it was refused before chain check.
    pub root_recovery_key_fingerprint: Option<&'a str>,
    /// Version of the member's verified device chain it was judged against, or
    /// `None` when the root key signed it.
    pub device_chain_version: Option<i64>,
    /// Whether the member signed it during their current membership.
    pub genuine: bool,
}

/// Lists the leave requests of an organization that have no current check.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unchecked_leave_requests<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<UncheckedLeaveRequest>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT u.user_id, u.leave_request FROM "organization_read_model_directory_users" u WHERE u.organization_id = ?1 AND u.leave_request IS NOT NULL AND NOT EXISTS ({CURRENT_CHECK_SQL}) ORDER BY u.user_id ASC"#
        ),
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "organization_read_model_directory_users";
    res.rows
        .iter()
        .map(|row| {
            Ok(UncheckedLeaveRequest {
                user_id: req_text(row, table, "user_id")?,
                request: req_text(row, table, "leave_request")?,
            })
        })
        .collect()
}

/// Lists the organizations whose directory holds a leave request without a
/// current check.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_organizations_with_unchecked_leave_requests<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT DISTINCT u.organization_id FROM "organization_read_model_directory_users" u WHERE u.leave_request IS NOT NULL AND NOT EXISTS ({CURRENT_CHECK_SQL}) ORDER BY u.organization_id ASC"#
        ),
        Vec::new(),
    )?;
    let table = "organization_read_model_directory_users";
    res.rows
        .iter()
        .map(|row| req_text(row, table, "organization_id"))
        .collect()
}

/// Loads the locally verified leave request JSON for `(organization_id, user_id)`,
/// or `None` when no current genuine check exists in `organization_leave_request_checks`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_verified_leave_request<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT u.leave_request FROM "organization_read_model_directory_users" u WHERE u.organization_id = ?1 AND u.user_id = ?2 AND u.leave_request IS NOT NULL AND EXISTS ({CURRENT_CHECK_SQL} AND c.genuine = 1)"#
        ),
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    res.rows
        .first()
        .map(|row| {
            req_text(
                row,
                "organization_read_model_directory_users",
                "leave_request",
            )
        })
        .transpose()
}

/// Remembers the outcome of a check. A later one for the same member replaces it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_leave_request_check<S: StoragePort + ?Sized>(
    storage: &mut S,
    check: &LeaveRequestCheck<'_>,
) -> Result<(), RepoError> {
    let text = |value: &str| SqlValue::Text(value.to_owned());
    let _ = exec_sql(
        storage,
        concat!(
            r#"INSERT INTO "organization_leave_request_checks" "#,
            "(organization_id, user_id, request, members_state_hash, ",
            "identity_trust_domain, root_signing_key_fingerprint, ",
            "root_recovery_key_fingerprint, device_chain_version, genuine) ",
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ",
            "ON CONFLICT (organization_id, user_id) DO UPDATE SET ",
            "request = excluded.request, members_state_hash = excluded.members_state_hash, ",
            "identity_trust_domain = excluded.identity_trust_domain, ",
            "root_signing_key_fingerprint = excluded.root_signing_key_fingerprint, ",
            "root_recovery_key_fingerprint = excluded.root_recovery_key_fingerprint, ",
            "device_chain_version = excluded.device_chain_version, genuine = excluded.genuine",
        ),
        vec![
            text(check.organization_id),
            text(check.user_id),
            text(check.request),
            text(check.members_state_hash),
            text(check.identity_trust_domain),
            opt_text_bind(check.root_signing_key_fingerprint),
            opt_text_bind(check.root_recovery_key_fingerprint),
            opt_i64_bind(check.device_chain_version),
            SqlValue::Integer(i64::from(check.genuine)),
        ],
    )?;
    Ok(())
}
