//! Repositories for `organization_read_model_state`,
//! `organization_read_model_requesters`, `organization_read_model_directory_users`,
//! `organization_read_model_groups`, `organization_read_model_group_members`,
//! `organization_read_model_container_grants`, and
//! `organization_presentation_denials`.

use tearleads_core::canonical::StringMap;

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::leave_request_checks::CURRENT_CHECK_SQL;
pub use super::org_read_model_apply::{
    apply_org_read_model_response, load_org_read_model_requester,
};
pub use super::org_read_model_denials::{
    clear_org_presentation_denial, has_org_presentation_denial, record_org_presentation_denials,
};
pub use super::org_read_model_types::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgContainerGrantRow,
    OrgContainerGrantSubject, OrgDirectoryUserRow, OrgDirectoryUserStatus, OrgGroupMemberRole,
    OrgGroupMemberRow, OrgGroupRow, OrgGroupVerifiedState, OrgPresentationProjection,
    OrgReadModelMode, OrgReadModelRequesterRow, OrgReadModelStateRow, ReplacedGroupMembership,
};
use super::{
    RepoError, exec_sql, opt_i64, opt_text, req_bool, req_i64, req_text, run_in_savepoint,
};

/// Loads the shared `organization_read_model_state` row for `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_read_model_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<OrgReadModelStateRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, cursor, profile_document_id, member_group_id,
                  member_group_state_hash, organization_state_hash,
                  organization_state_version, organization_key_epoch,
                  organization_key_fingerprint, organization_member_count, updated_at
           FROM "organization_read_model_state"
           WHERE organization_id = ?1"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "organization_read_model_state";
    Ok(Some(OrgReadModelStateRow {
        organization_id: req_text(row, table, "organization_id")?,
        cursor: req_text(row, table, "cursor")?,
        profile_document_id: opt_text(row, table, "profile_document_id")?,
        member_group_id: req_text(row, table, "member_group_id")?,
        member_group_state_hash: req_text(row, table, "member_group_state_hash")?,
        organization_state_hash: req_text(row, table, "organization_state_hash")?,
        organization_state_version: req_i64(row, table, "organization_state_version")?,
        organization_key_epoch: req_i64(row, table, "organization_key_epoch")?,
        organization_key_fingerprint: req_text(row, table, "organization_key_fingerprint")?,
        organization_member_count: req_i64(row, table, "organization_member_count")?,
        updated_at: req_text(row, table, "updated_at")?,
    }))
}

/// Returns the applied shared cursor ONLY when `organization_read_model_requesters`
/// proves `requester_user_id` is current with `organization_read_model_state.cursor`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_applied_org_read_model_cursor<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT s.cursor
           FROM "organization_read_model_state" s
           INNER JOIN "organization_read_model_requesters" r
             ON r.organization_id = s.organization_id
            AND r.applied_cursor = s.cursor
           WHERE s.organization_id = ?1 AND r.user_id = ?2"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(req_text(
        row,
        "organization_read_model_state",
        "cursor",
    )?))
}

/// Loads all non-null `profile_document_id` values keyed by `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_profile_document_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, profile_document_id
           FROM "organization_read_model_state"
           WHERE profile_document_id IS NOT NULL
           ORDER BY organization_id ASC"#,
        Vec::new(),
    )?;
    let table = "organization_read_model_state";
    let mut out = StringMap::new();
    for row in &res.rows {
        let org_id = req_text(row, table, "organization_id")?;
        let doc_id = req_text(row, table, "profile_document_id")?;
        out.insert(org_id, doc_id);
    }
    Ok(out)
}

/// Loads `organization_read_model_directory_users` for `organization_id`,
/// ordered by `sort_order ASC, user_id ASC`. A leave request is returned only
/// while a check says that the member signed it during their current membership.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_directory_users<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<OrgDirectoryUserRow>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT u.organization_id, u.user_id, u.sort_order, u.signing_key_fingerprint,
                  u.encapsulation_key_fingerprint, u.is_personal_organization_owner,
                  u.created_at, u.status, u.profile_document_id, u.joined_at, u.updated_at,
                  u.disabled_at, u.disabled_by_user_id, u.two_factor_required,
                  CASE WHEN EXISTS ({CURRENT_CHECK_SQL} AND c.genuine = 1)
                       THEN u.leave_request END AS leave_request
               FROM "organization_read_model_directory_users" u
               WHERE u.organization_id = ?1
               ORDER BY u.sort_order ASC, u.user_id ASC"#
        ),
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "organization_read_model_directory_users";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let raw_status = req_text(row, table, "status")?;
        let Some(status) = OrgDirectoryUserStatus::parse(&raw_status) else {
            return Err(RepoError::CorruptRow {
                table,
                column: "status",
                detail: format!("invalid directory user status {raw_status}"),
            });
        };
        out.push(OrgDirectoryUserRow {
            organization_id: req_text(row, table, "organization_id")?,
            user_id: req_text(row, table, "user_id")?,
            sort_order: req_i64(row, table, "sort_order")?,
            signing_key_fingerprint: req_text(row, table, "signing_key_fingerprint")?,
            encapsulation_key_fingerprint: req_text(row, table, "encapsulation_key_fingerprint")?,
            is_personal_organization_owner: req_bool(row, table, "is_personal_organization_owner")?,
            created_at: req_text(row, table, "created_at")?,
            status,
            profile_document_id: opt_text(row, table, "profile_document_id")?,
            joined_at: req_text(row, table, "joined_at")?,
            updated_at: req_text(row, table, "updated_at")?,
            disabled_at: opt_text(row, table, "disabled_at")?,
            disabled_by_user_id: opt_text(row, table, "disabled_by_user_id")?,
            leave_request: opt_text(row, table, "leave_request")?,
            two_factor_required: req_bool(row, table, "two_factor_required")?,
        });
    }
    Ok(out)
}

/// Loads `organization_read_model_groups` for `organization_id`, ordered by
/// `sort_order ASC, group_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<OrgGroupRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, group_id, sort_order, name, created_at, is_builtin,
                  state_hash, state_version, key_epoch, key_fingerprint,
                  member_count, members_state_hash
           FROM "organization_read_model_groups"
           WHERE organization_id = ?1
           ORDER BY sort_order ASC, group_id ASC"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "organization_read_model_groups";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let verified_state = match (
            opt_text(row, table, "state_hash")?,
            opt_i64(row, table, "state_version")?,
            opt_i64(row, table, "key_epoch")?,
            opt_text(row, table, "key_fingerprint")?,
            opt_i64(row, table, "member_count")?,
        ) {
            (None, None, None, None, None) => None,
            (
                Some(state_hash),
                Some(state_version),
                Some(key_epoch),
                Some(key_fingerprint),
                Some(member_count),
            ) => Some(OrgGroupVerifiedState {
                state_hash,
                state_version,
                key_epoch,
                key_fingerprint,
                member_count,
            }),
            _ => {
                return Err(RepoError::CorruptRow {
                    table,
                    column: "state_hash",
                    detail: "partially populated group verified state columns".to_owned(),
                });
            }
        };
        out.push(OrgGroupRow {
            organization_id: req_text(row, table, "organization_id")?,
            group_id: req_text(row, table, "group_id")?,
            sort_order: req_i64(row, table, "sort_order")?,
            name: req_text(row, table, "name")?,
            created_at: req_text(row, table, "created_at")?,
            is_builtin: req_bool(row, table, "is_builtin")?,
            verified_state,
            members_state_hash: opt_text(row, table, "members_state_hash")?,
        });
    }
    Ok(out)
}

/// Conditionally updates hydrated group display names matching `(organization_id, group_id, state_hash)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_org_group_display_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    names: &[(String, String, String)],
) -> Result<u64, RepoError> {
    if names.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "save_org_group_names", |tx| {
        let mut updated = 0_u64;
        for (group_id, state_hash, display_name) in names {
            let res = exec_sql(
                tx,
                r#"UPDATE "organization_read_model_groups"
                   SET name = ?4
                   WHERE organization_id = ?1 AND group_id = ?2 AND state_hash = ?3"#,
                vec![
                    SqlValue::Text(organization_id.to_owned()),
                    SqlValue::Text(group_id.clone()),
                    SqlValue::Text(state_hash.clone()),
                    SqlValue::Text(display_name.clone()),
                ],
            )?;
            updated = updated.saturating_add(res.rows_affected);
        }
        Ok(updated)
    })
}

fn parse_group_member_row(row: &SqlRow) -> Result<OrgGroupMemberRow, RepoError> {
    let table = "organization_read_model_group_members";
    let raw_role = req_text(row, table, "role")?;
    let Some(role) = OrgGroupMemberRole::parse(&raw_role) else {
        return Err(RepoError::CorruptRow {
            table,
            column: "role",
            detail: format!("invalid group member role {raw_role}"),
        });
    };
    Ok(OrgGroupMemberRow {
        organization_id: req_text(row, table, "organization_id")?,
        group_id: req_text(row, table, "group_id")?,
        user_id: req_text(row, table, "user_id")?,
        sort_order: req_i64(row, table, "sort_order")?,
        state_hash: req_text(row, table, "state_hash")?,
        role,
    })
}

/// Loads `organization_read_model_group_members` for one group (`sort_order ASC, user_id ASC`)
/// or all groups in `organization_id` (`group_id ASC, sort_order ASC, user_id ASC`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_group_members<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    group_id: Option<&str>,
) -> Result<Vec<OrgGroupMemberRow>, RepoError> {
    let res = if let Some(gid) = group_id {
        exec_sql(
            storage,
            r#"SELECT organization_id, group_id, user_id, sort_order, state_hash, role
               FROM "organization_read_model_group_members"
               WHERE organization_id = ?1 AND group_id = ?2
               ORDER BY sort_order ASC, user_id ASC"#,
            vec![
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(gid.to_owned()),
            ],
        )?
    } else {
        exec_sql(
            storage,
            r#"SELECT organization_id, group_id, user_id, sort_order, state_hash, role
               FROM "organization_read_model_group_members"
               WHERE organization_id = ?1
               ORDER BY group_id ASC, sort_order ASC, user_id ASC"#,
            vec![SqlValue::Text(organization_id.to_owned())],
        )?
    };
    res.rows.iter().map(parse_group_member_row).collect()
}

/// Loads `organization_read_model_container_grants` for `organization_id`,
/// ordered by `sort_order ASC, container_id ASC, subject_type ASC, subject_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_container_grants<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<OrgContainerGrantRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, container_id, subject_type, subject_id, sort_order,
                  access_level, created_at, depth, is_builtin, metadata_access_epoch,
                  metadata_access_state_hash, metadata_document_id, parent_id, updated_at,
                  user_id, signing_key_fingerprint, group_id
           FROM "organization_read_model_container_grants"
           WHERE organization_id = ?1
           ORDER BY sort_order ASC, container_id ASC, subject_type ASC, subject_id ASC"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "organization_read_model_container_grants";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let subject_type = req_text(row, table, "subject_type")?;
        let subject_id = req_text(row, table, "subject_id")?;
        let user_id = opt_text(row, table, "user_id")?;
        let signing_key_fingerprint = opt_text(row, table, "signing_key_fingerprint")?;
        let group_id = opt_text(row, table, "group_id")?;
        let subject = match subject_type.as_str() {
            "user" if user_id.as_deref() == Some(subject_id.as_str()) && group_id.is_none() => {
                OrgContainerGrantSubject::User {
                    id: subject_id,
                    signing_key_fingerprint,
                }
            }
            "group"
                if group_id.as_deref() == Some(subject_id.as_str())
                    && user_id.is_none()
                    && signing_key_fingerprint.is_none() =>
            {
                OrgContainerGrantSubject::Group { id: subject_id }
            }
            _ => {
                return Err(RepoError::CorruptRow {
                    table,
                    column: "subject_type",
                    detail: format!("invalid grant subject binding ({subject_type})"),
                });
            }
        };
        out.push(OrgContainerGrantRow {
            organization_id: req_text(row, table, "organization_id")?,
            container_id: req_text(row, table, "container_id")?,
            subject,
            sort_order: req_i64(row, table, "sort_order")?,
            access_level: req_text(row, table, "access_level")?,
            created_at: req_text(row, table, "created_at")?,
            depth: req_i64(row, table, "depth")?,
            is_builtin: req_bool(row, table, "is_builtin")?,
            metadata_access_epoch: req_i64(row, table, "metadata_access_epoch")?,
            metadata_access_state_hash: req_text(row, table, "metadata_access_state_hash")?,
            metadata_document_id: opt_text(row, table, "metadata_document_id")?,
            parent_id: opt_text(row, table, "parent_id")?,
            updated_at: req_text(row, table, "updated_at")?,
        });
    }
    Ok(out)
}

/// Purges all shared read-model projection tables for `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn purge_org_read_model_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "purge_org_read_model", |tx| {
        let b = vec![SqlValue::Text(organization_id.to_owned())];
        for sql in [
            r#"DELETE FROM "organization_read_model_container_grants" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_read_model_group_members" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_read_model_directory_users" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_leave_request_checks" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_read_model_groups" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_read_model_requesters" WHERE organization_id = ?1"#,
            r#"DELETE FROM "organization_read_model_state" WHERE organization_id = ?1"#,
        ] {
            let _ = exec_sql(tx, sql, b.clone())?;
        }
        Ok(())
    })
}

/// Purges one requester's access projection (requester row + data usage snapshot)
/// and cascades to the shared org read-model tables only when no requesters remain.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn purge_org_access_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "purge_org_access_proj", |tx| {
        let bindings = vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
        ];
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "organization_read_model_requesters"
               WHERE organization_id = ?1 AND user_id = ?2"#,
            bindings.clone(),
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "organization_data_usage_snapshots"
               WHERE organization_id = ?1 AND requester_user_id = ?2"#,
            bindings,
        )?;
        let remaining = exec_sql(
            tx,
            r#"SELECT 1 FROM "organization_read_model_requesters"
               WHERE organization_id = ?1 LIMIT 1"#,
            vec![SqlValue::Text(organization_id.to_owned())],
        )?;
        if remaining.rows.is_empty() {
            purge_org_read_model_projection(tx, organization_id)?;
        }
        Ok(())
    })
}
