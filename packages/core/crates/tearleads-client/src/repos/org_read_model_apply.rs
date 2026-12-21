//! Transactional application and binding-integrity checks for organization
//! read-model snapshots and deltas.

use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

use super::org_ops::delete_ordinary_org_provisioning_attempt_by_organization_id;
use super::org_read_model::{load_org_groups, load_org_read_model_state};
use super::org_read_model_lanes::{apply_directory_lane, apply_grants_lane, apply_groups_lane};
use super::org_read_model_types::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgReadModelMode, OrgReadModelRequesterRow,
    OrgReadModelStateRow, ReplacedGroupMembership,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_text_bind, req_bool, req_i64,
    req_text, run_in_savepoint,
};

fn validate_memberships(
    mode: OrgReadModelMode,
    replaced: &[ReplacedGroupMembership],
    deleted_group_ids: &[String],
) -> Result<(), RepoError> {
    if mode == OrgReadModelMode::Snapshot && !deleted_group_ids.is_empty() {
        return Err(RepoError::invalid_input(
            "snapshot read model cannot specify deleted_group_ids",
        ));
    }
    let mut replaced_ids = tearleads_core::canonical::StringSet::new();
    for entry in replaced {
        if !replaced_ids.insert_str(entry.group_id.as_str()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate replaced membership group_id {}",
                entry.group_id
            )));
        }
        let mut seen_users = tearleads_core::canonical::StringSet::new();
        for m in &entry.members {
            if !seen_users.insert_str(m.user_id.as_str()) {
                return Err(RepoError::InvalidInput(format!(
                    "duplicate user_id {} in group {}",
                    m.user_id, entry.group_id
                )));
            }
        }
    }
    let mut deleted_ids = tearleads_core::canonical::StringSet::new();
    for gid in deleted_group_ids {
        if !deleted_ids.insert_str(gid.as_str()) {
            return Err(RepoError::InvalidInput(format!(
                "duplicate deleted_group_id {gid}"
            )));
        }
        if replaced_ids.contains(gid.as_str()) {
            return Err(RepoError::InvalidInput(format!(
                "group_id {gid} cannot be both replaced and deleted"
            )));
        }
    }
    Ok(())
}

fn upsert_requester_and_clear_denial<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    user_id: &str,
    is_org_admin: bool,
    cursor: &str,
    updated_at: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "organization_read_model_requesters"
             (organization_id, user_id, is_org_admin, applied_cursor, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (organization_id, user_id) DO UPDATE SET
             is_org_admin = excluded.is_org_admin,
             applied_cursor = excluded.applied_cursor,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(org_id.to_owned()),
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Integer(i64::from(is_org_admin)),
            SqlValue::Text(cursor.to_owned()),
            SqlValue::Text(updated_at.to_owned()),
        ],
    )?;
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_presentation_denials"
           WHERE organization_id = ?1 AND requester_user_id = ?2 AND projection = 'readModel'"#,
        vec![
            SqlValue::Text(org_id.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    Ok(())
}

fn apply_memberships_lane<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    member_group_id: &str,
    mode: OrgReadModelMode,
    replaced: &[ReplacedGroupMembership],
    deleted_group_ids: &[String],
) -> Result<(), RepoError> {
    validate_memberships(mode, replaced, deleted_group_ids)?;
    if mode == OrgReadModelMode::Snapshot {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "organization_read_model_group_members" WHERE organization_id = ?1"#,
            vec![SqlValue::Text(org_id.to_owned())],
        )?;
        let _ = exec_sql(
            tx,
            r#"UPDATE "organization_read_model_groups"
               SET members_state_hash = NULL
               WHERE organization_id = ?1"#,
            vec![SqlValue::Text(org_id.to_owned())],
        )?;
    } else {
        let mut to_clear: Vec<&str> = replaced.iter().map(|r| r.group_id.as_str()).collect();
        to_clear.extend(deleted_group_ids.iter().map(String::as_str));
        for chunk in to_clear.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(2, chunk.len());
            let mut bindings = Vec::with_capacity(1 + chunk.len());
            bindings.push(SqlValue::Text(org_id.to_owned()));
            for gid in chunk {
                bindings.push(SqlValue::Text((*gid).to_owned()));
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
    }

    for entry in replaced {
        let upd = exec_sql(
            tx,
            r#"UPDATE "organization_read_model_groups"
               SET members_state_hash = ?3
               WHERE organization_id = ?1 AND group_id = ?2"#,
            vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(entry.group_id.clone()),
                SqlValue::Text(entry.state_hash.clone()),
            ],
        )?;
        if entry.group_id != member_group_id && upd.rows_affected == 0 {
            return Err(RepoError::InvalidInput(format!(
                "membership update references unknown group {}",
                entry.group_id
            )));
        }
        for (idx, m) in entry.members.iter().enumerate() {
            let sort_order = i64::try_from(idx).unwrap_or(m.sort_order);
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "organization_read_model_group_members"
                     (organization_id, group_id, user_id, sort_order, state_hash, role)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
                vec![
                    SqlValue::Text(org_id.to_owned()),
                    SqlValue::Text(entry.group_id.clone()),
                    SqlValue::Text(m.user_id.clone()),
                    SqlValue::Integer(sort_order),
                    SqlValue::Text(entry.state_hash.clone()),
                    SqlValue::Text(m.role.as_str().to_owned()),
                ],
            )?;
        }
    }
    Ok(())
}

fn assert_group_membership_bindings<S: StoragePort + ?Sized>(
    tx: &mut S,
    state: &OrgReadModelStateRow,
) -> Result<(), RepoError> {
    let groups = load_org_groups(tx, &state.organization_id)?;
    let counts_res = exec_sql(
        tx,
        r#"SELECT group_id, state_hash, COUNT(*) AS cnt
           FROM "organization_read_model_group_members"
           WHERE organization_id = ?1
           GROUP BY group_id, state_hash"#,
        vec![SqlValue::Text(state.organization_id.clone())],
    )?;
    let table = "organization_read_model_group_members";
    let mut member_counts: tearleads_core::canonical::StringMap<Vec<(String, i64)>> =
        tearleads_core::canonical::StringMap::new();
    for row in &counts_res.rows {
        let gid = req_text(row, table, "group_id")?;
        let sh = req_text(row, table, "state_hash")?;
        let cnt = req_i64(row, table, "cnt")?;
        if let Some(list) = member_counts.get_or_insert_default(&gid) {
            list.push((sh, cnt));
        }
    }
    let valid_group_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
        groups
            .iter()
            .map(|g| g.group_id.clone())
            .chain(std::iter::once(state.member_group_id.clone())),
    );
    for gid in member_counts.keys() {
        if !valid_group_ids.contains(gid) {
            return Err(RepoError::CorruptRow {
                table,
                column: "group_id",
                detail: format!("orphaned membership rows for unknown group {gid}"),
            });
        }
    }
    if let Some(buckets) = member_counts.get(&state.member_group_id)
        && buckets
            .iter()
            .any(|(sh, _)| sh != &state.member_group_state_hash)
    {
        return Err(RepoError::CorruptRow {
            table,
            column: "state_hash",
            detail: format!(
                "member group {} has member row bound to stale state_hash",
                state.member_group_id
            ),
        });
    }
    for g in &groups {
        let expected_head = if g.group_id == state.member_group_id {
            Some(state.member_group_state_hash.as_str())
        } else {
            g.verified_state.as_ref().map(|v| v.state_hash.as_str())
        };
        if let Some(expected_sh) = expected_head {
            if g.group_id != state.member_group_id
                && g.members_state_hash.as_deref() != Some(expected_sh)
            {
                return Err(RepoError::CorruptRow {
                    table: "organization_read_model_groups",
                    column: "members_state_hash",
                    detail: format!("group {} members_state_hash mismatch", g.group_id),
                });
            }
            let buckets = member_counts.get(&g.group_id);
            let total: i64 = buckets.map_or(0, |b| b.iter().map(|(_, c)| *c).sum());
            if let Some(buckets) = buckets
                && buckets.iter().any(|(sh, _)| sh != expected_sh)
            {
                return Err(RepoError::CorruptRow {
                    table,
                    column: "state_hash",
                    detail: format!(
                        "group {} has member row bound to stale state_hash",
                        g.group_id
                    ),
                });
            }
            if let Some(expected_count) = g.verified_state.as_ref().map(|v| v.member_count)
                && total != expected_count
            {
                return Err(RepoError::CorruptRow {
                    table,
                    column: "group_id",
                    detail: format!(
                        "group {} member_count mismatch: stored {total}, expected {expected_count}",
                        g.group_id
                    ),
                });
            }
        }
    }
    Ok(())
}

fn is_requester_active_or_unpopulated<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<bool, RepoError> {
    let dir_populated = exec_sql(
        tx,
        r#"SELECT 1 FROM "organization_read_model_directory_users"
           WHERE organization_id = ?1 LIMIT 1"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    if dir_populated.rows.is_empty() {
        return Ok(true);
    }
    let active = exec_sql(
        tx,
        r#"SELECT 1 FROM "organization_read_model_directory_users"
           WHERE organization_id = ?1
             AND user_id = ?2
             AND status = 'active'
           LIMIT 1"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
        ],
    )?;
    Ok(!active.rows.is_empty())
}

fn upsert_org_read_model_state_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    state: &OrgReadModelStateRow,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "organization_read_model_state"
             (organization_id, cursor, profile_document_id, member_group_id,
              member_group_state_hash, organization_state_hash,
              organization_state_version, organization_key_epoch,
              organization_key_fingerprint, organization_member_count, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
           ON CONFLICT (organization_id) DO UPDATE SET
             cursor = excluded.cursor,
             profile_document_id = excluded.profile_document_id,
             member_group_id = excluded.member_group_id,
             member_group_state_hash = excluded.member_group_state_hash,
             organization_state_hash = excluded.organization_state_hash,
             organization_state_version = excluded.organization_state_version,
             organization_key_epoch = excluded.organization_key_epoch,
             organization_key_fingerprint = excluded.organization_key_fingerprint,
             organization_member_count = excluded.organization_member_count,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(state.cursor.clone()),
            opt_text_bind(state.profile_document_id.as_deref()),
            SqlValue::Text(state.member_group_id.clone()),
            SqlValue::Text(state.member_group_state_hash.clone()),
            SqlValue::Text(state.organization_state_hash.clone()),
            SqlValue::Integer(state.organization_state_version),
            SqlValue::Integer(state.organization_key_epoch),
            SqlValue::Text(state.organization_key_fingerprint.clone()),
            SqlValue::Integer(state.organization_member_count),
            SqlValue::Text(state.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Applies an organization read-model snapshot or delta response transactionally
/// inside a `SAVEPOINT` with cursor CAS, requester denial clearing, lane updates,
/// inactive-requester pruning, and post-write membership binding checks.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::CorruptRow`], or [`RepoError::Storage`].
pub fn apply_org_read_model_response<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &ApplyOrgReadModelInput,
) -> Result<ApplyOrgReadModelOutcome, RepoError> {
    run_in_savepoint(storage, "apply_org_read_model", |tx| {
        let existing_state = load_org_read_model_state(tx, &input.organization_id)?;
        let stored_cursor = existing_state.as_ref().map(|s| s.cursor.as_str());
        if stored_cursor != input.requested_cursor.as_deref() {
            if stored_cursor == Some(input.state.cursor.as_str()) {
                if !is_requester_active_or_unpopulated(
                    tx,
                    &input.organization_id,
                    &input.requester_user_id,
                )? {
                    return Ok(ApplyOrgReadModelOutcome::Stale);
                }
                upsert_requester_and_clear_denial(
                    tx,
                    &input.organization_id,
                    &input.requester_user_id,
                    input.is_org_admin,
                    &input.state.cursor,
                    &input.state.updated_at,
                )?;
                let _ = delete_ordinary_org_provisioning_attempt_by_organization_id(
                    tx,
                    &input.requester_user_id,
                    &input.organization_id,
                )?;
                return Ok(ApplyOrgReadModelOutcome::AlreadyApplied);
            }
            return Ok(ApplyOrgReadModelOutcome::Stale);
        }
        if input.mode == OrgReadModelMode::Snapshot
            && (input.directory_users.is_none() || input.groups.is_none() || input.grants.is_none())
        {
            return Err(RepoError::InvalidInput(
                "snapshot org read-model response requires directory_users, groups, and grants"
                    .to_owned(),
            ));
        }
        if existing_state.is_none() && input.mode != OrgReadModelMode::Snapshot {
            return Err(RepoError::invalid_input(
                "delta org read-model response requires existing local state",
            ));
        }

        upsert_org_read_model_state_row(tx, &input.organization_id, &input.state)?;
        upsert_requester_and_clear_denial(
            tx,
            &input.organization_id,
            &input.requester_user_id,
            input.is_org_admin,
            &input.state.cursor,
            &input.state.updated_at,
        )?;
        if let Some(users) = &input.directory_users {
            apply_directory_lane(
                tx,
                &input.organization_id,
                &input.requester_user_id,
                input.mode,
                users,
            )?;
        }
        if let Some(groups) = &input.groups {
            apply_groups_lane(
                tx,
                &input.organization_id,
                &input.state.member_group_id,
                groups,
            )?;
        }
        if input.mode == OrgReadModelMode::Snapshot
            || !input.replaced_memberships.is_empty()
            || !input.deleted_group_ids.is_empty()
        {
            apply_memberships_lane(
                tx,
                &input.organization_id,
                &input.state.member_group_id,
                input.mode,
                &input.replaced_memberships,
                &input.deleted_group_ids,
            )?;
        }
        assert_group_membership_bindings(tx, &input.state)?;
        if let Some(grants) = &input.grants {
            apply_grants_lane(tx, &input.organization_id, grants)?;
        }
        let _ = delete_ordinary_org_provisioning_attempt_by_organization_id(
            tx,
            &input.requester_user_id,
            &input.organization_id,
        )?;
        Ok(ApplyOrgReadModelOutcome::Applied)
    })
}

/// Loads what `requester_user_id` last applied of `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_org_read_model_requester<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<Option<OrgReadModelRequesterRow>, RepoError> {
    let table = "organization_read_model_requesters";
    let params = [organization_id, requester_user_id].map(|v| SqlValue::Text(v.to_owned()));
    let res = exec_sql(
        storage,
        r#"SELECT is_org_admin, applied_cursor, updated_at
           FROM "organization_read_model_requesters"
           WHERE organization_id = ?1 AND user_id = ?2"#,
        params.into(),
    )?;
    res.rows
        .first()
        .map(|row| {
            Ok(OrgReadModelRequesterRow {
                organization_id: organization_id.to_owned(),
                user_id: requester_user_id.to_owned(),
                is_org_admin: req_bool(row, table, "is_org_admin")?,
                applied_cursor: req_text(row, table, "applied_cursor")?,
                updated_at: req_text(row, table, "updated_at")?,
            })
        })
        .transpose()
}
