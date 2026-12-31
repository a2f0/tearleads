//! Directory, group, and container-grant lane helpers for organization
//! read-model transactional application.

use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};

use super::group_names::forget_names_of_gone_groups;
use super::org_read_model::{load_org_directory_users, load_org_groups};
use super::org_read_model_types::{
    OrgContainerGrantRow, OrgContainerGrantSubject, OrgDirectoryUserRow, OrgGroupRow,
    OrgReadModelMode,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64, opt_i64_bind,
    opt_text_bind, req_i64, req_text,
};

/// Lists `(organization_id, user_key_epoch)` for every locally synced
/// organization whose `organization_read_model_directory_users` contains
/// `user_id` as an active or inactive roster entry.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_organizations_with_directory_user<S: StoragePort + ?Sized>(
    storage: &mut S,
    user_id: &str,
) -> Result<Vec<(String, Option<i64>)>, RepoError> {
    let table = "organization_read_model_directory_users";
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, user_key_epoch
           FROM "organization_read_model_directory_users"
           WHERE user_id = ?1
           ORDER BY organization_id ASC"#,
        vec![SqlValue::Text(user_id.to_owned())],
    )?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let org_id = req_text(row, table, "organization_id")?;
        let epoch = opt_i64(row, table, "user_key_epoch")?;
        out.push((org_id, epoch));
    }
    Ok(out)
}

/// The key epochs that the directory of `organization_id` names for those of `user_ids` whom
/// it lists. The server says them, and nobody signed them.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_directory_key_epochs<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    user_ids: &[&str],
) -> Result<StringMap<i64>, RepoError> {
    let table = "organization_read_model_directory_users";
    let mut epochs = StringMap::new();
    for chunk in user_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let users = in_placeholders(2, chunk.len());
        let mut bindings = vec![SqlValue::Text(organization_id.to_owned())];
        bindings.extend(chunk.iter().map(|&id| SqlValue::Text(id.to_owned())));
        let sql = format!(
            r#"SELECT user_id, user_key_epoch FROM "{table}"
               WHERE organization_id = ?1 AND user_key_epoch IS NOT NULL
                 AND user_id IN ({users})"#
        );
        for row in &exec_sql(storage, &sql, bindings)?.rows {
            let user_id = req_text(row, table, "user_id")?;
            epochs.insert(user_id, req_i64(row, table, "user_key_epoch")?);
        }
    }
    Ok(epochs)
}

fn validate_directory_users(users: &[OrgDirectoryUserRow]) -> Result<(), RepoError> {
    let mut seen: StringSet = StringSet::new();
    for u in users {
        if !seen.insert(u.user_id.clone()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate directory user_id {}",
                u.user_id
            )));
        }
    }
    Ok(())
}

fn validate_groups(groups: &[OrgGroupRow]) -> Result<(), RepoError> {
    let mut seen: StringSet = StringSet::new();
    for g in groups {
        if !seen.insert(g.group_id.clone()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate group_id {}",
                g.group_id
            )));
        }
        if let Some(ref vs) = g.verified_state
            && (vs.state_hash.is_empty()
                || vs.state_version <= 0
                || vs.key_epoch <= 0
                || vs.key_fingerprint.is_empty()
                || vs.member_count < 0)
        {
            return Err(RepoError::InvalidInput(format!(
                "invalid verified group state for {}",
                g.group_id
            )));
        }
    }
    Ok(())
}

fn validate_grants(grants: &[OrgContainerGrantRow]) -> Result<(), RepoError> {
    let mut seen: StringSet = StringSet::new();
    for g in grants {
        let subject_type = g.subject.subject_type();
        let subject_id = g.subject.subject_id();
        if subject_id.is_empty() {
            return Err(RepoError::invalid_input(
                "container grant subject_id must be non-empty",
            ));
        }
        if !seen.insert(format!("{}\0{subject_type}\0{subject_id}", g.container_id)) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate container grant ({}, {}, {})",
                g.container_id, subject_type, subject_id
            )));
        }
    }
    Ok(())
}

pub(super) fn apply_directory_lane<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    retain_user_id: &str,
    mode: OrgReadModelMode,
    users: &[OrgDirectoryUserRow],
) -> Result<(), RepoError> {
    validate_directory_users(users)?;
    if mode == OrgReadModelMode::Snapshot {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "organization_read_model_directory_users" WHERE organization_id = ?1"#,
            vec![SqlValue::Text(org_id.to_owned())],
        )?;
    } else {
        let existing = load_org_directory_users(tx, org_id)?;
        let incoming_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
            users.iter().map(|u| u.user_id.clone()),
        );
        let removed: Vec<String> = existing
            .into_iter()
            .filter(|u| !incoming_ids.contains(u.user_id.as_str()))
            .map(|u| u.user_id)
            .collect();
        for chunk in removed.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(2, chunk.len());
            let mut bindings = Vec::with_capacity(1 + chunk.len());
            bindings.push(SqlValue::Text(org_id.to_owned()));
            for id in chunk {
                bindings.push(SqlValue::Text(id.clone()));
            }
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "organization_read_model_directory_users"
                       WHERE organization_id = ?1 AND user_id IN ({ph})"#
                ),
                bindings,
            )?;
        }
    }
    for (idx, u) in users.iter().enumerate() {
        let sort_order = i64::try_from(idx).unwrap_or(u.sort_order);
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_read_model_directory_users"
                 (organization_id, user_id, sort_order, signing_key_fingerprint,
                  encapsulation_key_fingerprint, is_personal_organization_owner,
                  created_at, status, profile_document_id, joined_at, updated_at,
                  disabled_at, disabled_by_user_id, leave_request, two_factor_required,
                  user_key_epoch)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                       ?16)
               ON CONFLICT (organization_id, user_id) DO UPDATE SET
                 sort_order = excluded.sort_order,
                 signing_key_fingerprint = excluded.signing_key_fingerprint,
                 encapsulation_key_fingerprint = excluded.encapsulation_key_fingerprint,
                 is_personal_organization_owner = excluded.is_personal_organization_owner,
                 created_at = excluded.created_at,
                 status = excluded.status,
                 profile_document_id = excluded.profile_document_id,
                 joined_at = excluded.joined_at,
                 updated_at = excluded.updated_at,
                 disabled_at = excluded.disabled_at,
                 disabled_by_user_id = excluded.disabled_by_user_id,
                 leave_request = excluded.leave_request,
                 two_factor_required = excluded.two_factor_required,
                 user_key_epoch = excluded.user_key_epoch"#,
            vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(u.user_id.clone()),
                SqlValue::Integer(sort_order),
                SqlValue::Text(u.signing_key_fingerprint.clone()),
                SqlValue::Text(u.encapsulation_key_fingerprint.clone()),
                SqlValue::Integer(i64::from(u.is_personal_organization_owner)),
                SqlValue::Text(u.created_at.clone()),
                SqlValue::Text(u.status.as_str().to_owned()),
                opt_text_bind(u.profile_document_id.as_deref()),
                SqlValue::Text(u.joined_at.clone()),
                SqlValue::Text(u.updated_at.clone()),
                opt_text_bind(u.disabled_at.as_deref()),
                opt_text_bind(u.disabled_by_user_id.as_deref()),
                opt_text_bind(u.leave_request.as_deref()),
                SqlValue::Integer(i64::from(u.two_factor_required)),
                opt_i64_bind(u.user_key_epoch),
            ],
        )?;
    }
    prune_inactive_org_requesters(tx, org_id, retain_user_id)
}

fn prune_inactive_org_requesters<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    retain_user_id: &str,
) -> Result<(), RepoError> {
    let prune_bindings = vec![
        SqlValue::Text(org_id.to_owned()),
        SqlValue::Text(retain_user_id.to_owned()),
    ];
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_read_model_requesters"
           WHERE organization_id = ?1
             AND user_id != ?2
             AND NOT EXISTS (
               SELECT 1 FROM "organization_read_model_directory_users" d
               WHERE d.organization_id = ?1
                 AND d.user_id = organization_read_model_requesters.user_id
                 AND d.status = 'active'
             )"#,
        prune_bindings.clone(),
    )?;
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_data_usage_snapshots"
           WHERE organization_id = ?1
             AND requester_user_id != ?2
             AND NOT EXISTS (
               SELECT 1 FROM "organization_read_model_directory_users" d
               WHERE d.organization_id = ?1
                 AND d.user_id = organization_data_usage_snapshots.requester_user_id
                 AND d.status = 'active'
             )"#,
        prune_bindings,
    )?;
    Ok(())
}

pub(super) fn apply_groups_lane<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    member_group_id: &str,
    groups: &[OrgGroupRow],
) -> Result<(), RepoError> {
    validate_groups(groups)?;
    let existing = load_org_groups(tx, org_id)?;
    let incoming_ids: StringSet =
        tearleads_core::canonical::StringSet::from_iter(groups.iter().map(|g| g.group_id.clone()));
    let dropped_group_ids: Vec<String> = existing
        .iter()
        .filter(|g| g.group_id != member_group_id && !incoming_ids.contains(g.group_id.as_str()))
        .map(|g| g.group_id.clone())
        .collect();
    for chunk in dropped_group_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(2, chunk.len());
        let mut bindings = Vec::with_capacity(1 + chunk.len());
        bindings.push(SqlValue::Text(org_id.to_owned()));
        for gid in chunk {
            bindings.push(SqlValue::Text(gid.clone()));
        }
        let _ = exec_sql(
            tx,
            &format!(
                r#"DELETE FROM "organization_read_model_group_members"
                   WHERE organization_id = ?1 AND group_id IN ({ph})"#
            ),
            bindings,
        )?;
    }
    let preserved = tearleads_core::canonical::StringMap::from_pairs(
        existing
            .into_iter()
            .filter_map(|g| Some((g.group_id, g.members_state_hash?))),
    );
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_read_model_groups" WHERE organization_id = ?1"#,
        vec![SqlValue::Text(org_id.to_owned())],
    )?;
    for (idx, g) in groups.iter().enumerate() {
        let sort_order = i64::try_from(idx).unwrap_or(g.sort_order);
        let members_state_hash = g
            .members_state_hash
            .as_ref()
            .or_else(|| preserved.get(&g.group_id));
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_read_model_groups"
                 (organization_id, group_id, sort_order, name, created_at, is_builtin,
                  state_hash, state_version, key_epoch, key_fingerprint,
                  member_count, members_state_hash)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"#,
            vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(g.group_id.clone()),
                SqlValue::Integer(sort_order),
                SqlValue::Text(g.name.clone()),
                SqlValue::Text(g.created_at.clone()),
                SqlValue::Integer(i64::from(g.is_builtin)),
                opt_text_bind(g.verified_state.as_ref().map(|v| v.state_hash.as_str())),
                opt_i64_bind(g.verified_state.as_ref().map(|v| v.state_version)),
                opt_i64_bind(g.verified_state.as_ref().map(|v| v.key_epoch)),
                opt_text_bind(
                    g.verified_state
                        .as_ref()
                        .map(|v| v.key_fingerprint.as_str()),
                ),
                opt_i64_bind(g.verified_state.as_ref().map(|v| v.member_count)),
                opt_text_bind(members_state_hash.map(String::as_str)),
            ],
        )?;
    }
    forget_names_of_gone_groups(tx, org_id)
}

pub(super) fn apply_grants_lane<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    grants: &[OrgContainerGrantRow],
) -> Result<(), RepoError> {
    validate_grants(grants)?;
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_read_model_container_grants" WHERE organization_id = ?1"#,
        vec![SqlValue::Text(org_id.to_owned())],
    )?;
    for (idx, g) in grants.iter().enumerate() {
        let sort_order = i64::try_from(idx).unwrap_or(g.sort_order);
        let (user_id, signing_fp, group_id) = match &g.subject {
            OrgContainerGrantSubject::User {
                id,
                signing_key_fingerprint,
            } => (Some(id.as_str()), signing_key_fingerprint.as_deref(), None),
            OrgContainerGrantSubject::Group { id } => (None, None, Some(id.as_str())),
        };
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_read_model_container_grants"
                 (organization_id, container_id, subject_type, subject_id, sort_order,
                  access_level, created_at, depth, is_builtin, metadata_access_epoch,
                  metadata_access_state_hash, metadata_document_id, parent_id, updated_at,
                  user_id, signing_key_fingerprint, group_id)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"#,
            vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(g.container_id.clone()),
                SqlValue::Text(g.subject.subject_type().to_owned()),
                SqlValue::Text(g.subject.subject_id().to_owned()),
                SqlValue::Integer(sort_order),
                SqlValue::Text(g.access_level.clone()),
                SqlValue::Text(g.created_at.clone()),
                SqlValue::Integer(g.depth),
                SqlValue::Integer(i64::from(g.is_builtin)),
                SqlValue::Integer(g.metadata_access_epoch),
                SqlValue::Text(g.metadata_access_state_hash.clone()),
                opt_text_bind(g.metadata_document_id.as_deref()),
                opt_text_bind(g.parent_id.as_deref()),
                SqlValue::Text(g.updated_at.clone()),
                opt_text_bind(user_id),
                opt_text_bind(signing_fp),
                opt_text_bind(group_id),
            ],
        )?;
    }
    Ok(())
}
