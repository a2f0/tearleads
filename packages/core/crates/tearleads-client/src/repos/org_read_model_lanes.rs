//! Directory, group, and container-grant lane helpers for organization
//! read-model transactional application.

use std::collections::{BTreeMap, BTreeSet};

use crate::ports::{SqlValue, StoragePort};

use super::org_read_model::{load_org_directory_users, load_org_groups};
use super::org_read_model_types::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupRow, OrgReadModelMode,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64_bind, opt_text_bind,
};

fn validate_directory_users(users: &[OrgDirectoryUserRow]) -> Result<(), RepoError> {
    let mut seen = BTreeSet::new();
    for u in users {
        if !matches!(u.status.as_str(), "active" | "disabled") {
            return Err(RepoError::InvalidInput(format!(
                "invalid directory user status {}",
                u.status
            )));
        }
        if !seen.insert(u.user_id.as_str()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate directory user_id {}",
                u.user_id
            )));
        }
    }
    Ok(())
}

fn validate_groups(groups: &[OrgGroupRow]) -> Result<(), RepoError> {
    let mut seen = BTreeSet::new();
    for g in groups {
        if !seen.insert(g.group_id.as_str()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate group_id {}",
                g.group_id
            )));
        }
        let all_none = g.state_hash.is_none()
            && g.state_version.is_none()
            && g.key_epoch.is_none()
            && g.key_fingerprint.is_none()
            && g.member_count.is_none();
        let all_valid = g.state_hash.as_ref().is_some_and(|s| !s.is_empty())
            && g.state_version.is_some_and(|v| v > 0)
            && g.key_epoch.is_some_and(|e| e > 0)
            && g.key_fingerprint.as_ref().is_some_and(|f| !f.is_empty())
            && g.member_count.is_some_and(|c| c >= 0);
        if !all_none && !all_valid {
            return Err(RepoError::InvalidInput(format!(
                "invalid stateful/stateless group columns for {}",
                g.group_id
            )));
        }
    }
    Ok(())
}

fn validate_grants(grants: &[OrgContainerGrantRow]) -> Result<(), RepoError> {
    let mut seen = BTreeSet::new();
    for g in grants {
        if !seen.insert((
            g.container_id.as_str(),
            g.subject_type.as_str(),
            g.subject_id.as_str(),
        )) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate container grant ({}, {}, {})",
                g.container_id, g.subject_type, g.subject_id
            )));
        }
        match g.subject_type.as_str() {
            "user" => {
                if g.user_id.as_deref() != Some(g.subject_id.as_str()) || g.group_id.is_some() {
                    return Err(RepoError::InvalidInput(
                        "user container grant subject binding mismatch".to_owned(),
                    ));
                }
            }
            "group" => {
                if g.group_id.as_deref() != Some(g.subject_id.as_str())
                    || g.user_id.is_some()
                    || g.signing_key_fingerprint.is_some()
                {
                    return Err(RepoError::InvalidInput(
                        "group container grant subject binding mismatch".to_owned(),
                    ));
                }
            }
            other => {
                return Err(RepoError::InvalidInput(format!(
                    "unsupported grant subject_type {other}"
                )));
            }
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
        let incoming_ids: BTreeSet<&str> = users.iter().map(|u| u.user_id.as_str()).collect();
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
                  disabled_at, disabled_by_user_id, leave_request, two_factor_required)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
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
                 two_factor_required = excluded.two_factor_required"#,
            vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(u.user_id.clone()),
                SqlValue::Integer(sort_order),
                SqlValue::Text(u.signing_key_fingerprint.clone()),
                SqlValue::Text(u.encapsulation_key_fingerprint.clone()),
                SqlValue::Integer(i64::from(u.is_personal_organization_owner)),
                SqlValue::Text(u.created_at.clone()),
                SqlValue::Text(u.status.clone()),
                opt_text_bind(u.profile_document_id.as_deref()),
                SqlValue::Text(u.joined_at.clone()),
                SqlValue::Text(u.updated_at.clone()),
                opt_text_bind(u.disabled_at.as_deref()),
                opt_text_bind(u.disabled_by_user_id.as_deref()),
                opt_text_bind(u.leave_request.as_deref()),
                SqlValue::Integer(i64::from(u.two_factor_required)),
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
    let incoming_ids: BTreeSet<&str> = groups.iter().map(|g| g.group_id.as_str()).collect();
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
    let preserved: BTreeMap<String, (String, Option<String>)> = existing
        .into_iter()
        .map(|g| (g.group_id, (g.name, g.members_state_hash)))
        .collect();
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_read_model_groups" WHERE organization_id = ?1"#,
        vec![SqlValue::Text(org_id.to_owned())],
    )?;
    for (idx, g) in groups.iter().enumerate() {
        let sort_order = i64::try_from(idx).unwrap_or(g.sort_order);
        let (name, members_state_hash) = match preserved.get(&g.group_id) {
            Some((prev_name, prev_msh)) => (
                if g.name.is_empty() {
                    prev_name.clone()
                } else {
                    g.name.clone()
                },
                g.members_state_hash.clone().or_else(|| prev_msh.clone()),
            ),
            None => (g.name.clone(), g.members_state_hash.clone()),
        };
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
                SqlValue::Text(name),
                SqlValue::Text(g.created_at.clone()),
                SqlValue::Integer(i64::from(g.is_builtin)),
                opt_text_bind(g.state_hash.as_deref()),
                opt_i64_bind(g.state_version),
                opt_i64_bind(g.key_epoch),
                opt_text_bind(g.key_fingerprint.as_deref()),
                opt_i64_bind(g.member_count),
                opt_text_bind(members_state_hash.as_deref()),
            ],
        )?;
    }
    Ok(())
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
                SqlValue::Text(g.subject_type.clone()),
                SqlValue::Text(g.subject_id.clone()),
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
                opt_text_bind(g.user_id.as_deref()),
                opt_text_bind(g.signing_key_fingerprint.as_deref()),
                opt_text_bind(g.group_id.as_deref()),
            ],
        )?;
    }
    Ok(())
}
