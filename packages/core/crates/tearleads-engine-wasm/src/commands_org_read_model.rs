//! Local organization listing (`listLocalOrganizations`) and organization
//! read-model query (`getOrgReadModel`) for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::group_names::{StoredGroupName, list_group_names};
use tearleads_client::repos::org_ops::{
    OrganizationDataUsageSnapshot, load_org_data_usage_snapshot, read_org_sync_pause_state,
};
#[cfg(test)]
use tearleads_client::repos::org_read_model::OrgContainerGrantSubject;
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow, OrgGroupRow,
    OrgReadModelStateRow, load_applied_org_read_model_cursor, load_org_container_grants,
    load_org_directory_users, load_org_group_members, load_org_groups, load_org_read_model_state,
};
use tearleads_core::canonical::StringMap;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::commands_queries::{sql_str, sql_u64};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

#[derive(Default)]
struct LocalOrgEntry {
    profile_document_id: Option<String>,
    member_group_id: Option<String>,
    organization_state_version: Option<i64>,
    organization_key_epoch: Option<i64>,
    organization_member_count: Option<i64>,
    updated_at: Option<String>,
    container_count: u64,
}

pub(crate) struct LocalOrgSummaryCore {
    pub(crate) organization_id: String,
    pub(crate) paused: bool,
    pub(crate) profile_document_id: Option<String>,
    pub(crate) member_group_id: Option<String>,
    pub(crate) organization_state_version: Option<i64>,
    pub(crate) organization_key_epoch: Option<i64>,
    pub(crate) organization_member_count: Option<i64>,
    pub(crate) container_count: u64,
    pub(crate) applied_cursor: Option<String>,
    pub(crate) updated_at: Option<String>,
}

pub(crate) struct OrgReadModelCore {
    pub(crate) organization_id: String,
    pub(crate) paused: bool,
    pub(crate) applied_cursor: Option<String>,
    pub(crate) state: Option<OrgReadModelStateRow>,
    pub(crate) directory_users: Vec<OrgDirectoryUserRow>,
    pub(crate) groups: Vec<OrgGroupRow>,
    /// What this device has read of the names of custom groups, by group ID.
    pub(crate) group_names: StringMap<StoredGroupName>,
    pub(crate) group_members: Vec<OrgGroupMemberRow>,
    pub(crate) grants: Vec<OrgContainerGrantRow>,
    pub(crate) data_usage: Option<OrganizationDataUsageSnapshot>,
}

impl OrgReadModelCore {
    /// The name to show for `group`, and whether nobody can read the one in its
    /// current state. While a newer state is unread, the last name stays.
    pub(crate) fn shown_name(&mut self, group: &OrgGroupRow) -> (String, bool) {
        if group.is_builtin {
            // The server may have called it a custom one before.
            return (group.name.clone(), false);
        }
        let state_hash = group.verified_state.as_ref().map(|it| &it.state_hash);
        match self.group_names.remove(&group.group_id) {
            Some(StoredGroupName {
                name: Some(name), ..
            }) => (name, false),
            Some(stored) => (String::new(), Some(&stored.state_hash) == state_hash),
            None => (group.name.clone(), false),
        }
    }
}

/// Lists all organizations visible in local SQLite (`organization_read_model_state`,
/// `containers`, `organization_founders`, `organization_sync_pauses`).
#[inline(never)]
pub(crate) fn list_local_organizations_core<H: EngineHostCallbacks>(
    host: &H,
    requester_user_id: Option<&str>,
) -> Result<Vec<LocalOrgSummaryCore>, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let pauses = read_org_sync_pause_state(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let mut orgs: StringMap<LocalOrgEntry> = StringMap::new();

    let rm_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT organization_id, profile_document_id, member_group_id,
                           organization_state_version, organization_key_epoch,
                           organization_member_count, updated_at
                    FROM "organization_read_model_state""#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &rm_rows.rows {
        let Some(org_id) = sql_str(row, "organization_id") else {
            continue;
        };
        let get_i = |k: &str| match row.columns.get(k) {
            Some(SqlValue::Integer(n)) => Some(*n),
            _ => None,
        };
        if let Some(entry) = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default) {
            entry.profile_document_id = sql_str(row, "profile_document_id");
            entry.member_group_id = sql_str(row, "member_group_id");
            entry.organization_state_version = get_i("organization_state_version");
            entry.organization_key_epoch = get_i("organization_key_epoch");
            entry.organization_member_count = get_i("organization_member_count");
            entry.updated_at = sql_str(row, "updated_at");
        }
    }

    let ctr_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT organization_id, COUNT(*) AS cnt
                    FROM "containers"
                    WHERE organization_id <> ''
                    GROUP BY organization_id"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &ctr_rows.rows {
        if let Some(org_id) = sql_str(row, "organization_id")
            && let Some(entry) = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default)
        {
            entry.container_count = sql_u64(row, "cnt");
        }
    }

    let founder_rows = storage
        .exec(&SqlQuery {
            sql:
                r#"SELECT organization_id FROM "organization_founders" WHERE organization_id <> ''"#
                    .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &founder_rows.rows {
        if let Some(org_id) = sql_str(row, "organization_id") {
            let _ = orgs.get_or_insert_with(&org_id, LocalOrgEntry::default);
        }
    }
    for paused_org in &pauses.paused {
        if !paused_org.is_empty() {
            let _ = orgs.get_or_insert_with(paused_org, LocalOrgEntry::default);
        }
    }

    let mut out = Vec::with_capacity(orgs.len());
    for (org_id, entry) in orgs.into_sorted_vec() {
        let applied_cursor = if let Some(uid) = requester_user_id {
            load_applied_org_read_model_cursor(&mut storage, &org_id, uid)
                .map_err(crate::cmd_errors::repo_err)?
        } else {
            None
        };
        out.push(LocalOrgSummaryCore {
            paused: pauses.paused.contains(&org_id),
            organization_id: org_id,
            profile_document_id: entry.profile_document_id,
            member_group_id: entry.member_group_id,
            organization_state_version: entry.organization_state_version,
            organization_key_epoch: entry.organization_key_epoch,
            organization_member_count: entry.organization_member_count,
            container_count: entry.container_count,
            applied_cursor,
            updated_at: entry.updated_at,
        });
    }
    Ok(out)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_list_local_organizations<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let entries = list_local_organizations_core(host, opt_str(params, "requesterUserId")?)?;
    let out: Vec<Value> = entries
        .into_iter()
        .map(|e| {
            json!({
                "organizationId": e.organization_id, "paused": e.paused,
                "profileDocumentId": e.profile_document_id, "memberGroupId": e.member_group_id,
                "organizationStateVersion": e.organization_state_version,
                "organizationKeyEpoch": e.organization_key_epoch,
                "organizationMemberCount": e.organization_member_count,
                "containerCount": e.container_count, "appliedCursor": e.applied_cursor,
                "updatedAt": e.updated_at,
            })
        })
        .collect();
    Ok(json!({ "organizations": out }))
}

pub(crate) fn get_org_read_model_core<H: EngineHostCallbacks>(
    host: &H,
    org_id: &str,
    requester_user_id: Option<&str>,
) -> Result<OrgReadModelCore, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let state =
        load_org_read_model_state(&mut storage, org_id).map_err(crate::cmd_errors::repo_err)?;
    let applied_cursor = if let Some(uid) = requester_user_id {
        load_applied_org_read_model_cursor(&mut storage, org_id, uid)
            .map_err(crate::cmd_errors::repo_err)?
    } else {
        None
    };
    let directory_users =
        load_org_directory_users(&mut storage, org_id).map_err(crate::cmd_errors::repo_err)?;
    let groups = load_org_groups(&mut storage, org_id).map_err(crate::cmd_errors::repo_err)?;
    let group_names = list_group_names(&mut storage, org_id)
        .map_err(crate::cmd_errors::repo_err)?
        .into_iter()
        .map(|stored| (stored.group_id.clone(), stored));
    let group_members =
        load_org_group_members(&mut storage, org_id, None).map_err(crate::cmd_errors::repo_err)?;
    let grants =
        load_org_container_grants(&mut storage, org_id).map_err(crate::cmd_errors::repo_err)?;
    let data_usage = if let Some(uid) = requester_user_id {
        load_org_data_usage_snapshot(&mut storage, org_id, uid)
            .map_err(crate::cmd_errors::repo_err)?
    } else {
        None
    };
    let pauses = read_org_sync_pause_state(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    Ok(OrgReadModelCore {
        organization_id: org_id.to_owned(),
        paused: pauses.paused.contains(org_id),
        applied_cursor,
        state,
        directory_users,
        groups,
        group_names: StringMap::from_iter(group_names),
        group_members,
        grants,
        data_usage,
    })
}

#[inline(never)]
#[cfg(test)]
fn encode_org_read_model_lanes(
    directory: Vec<OrgDirectoryUserRow>,
    groups: Vec<OrgGroupRow>,
    members: Vec<OrgGroupMemberRow>,
    grants: Vec<OrgContainerGrantRow>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>) {
    let dir_json = directory
        .into_iter()
        .map(|u| {
            json!({
                "userId": u.user_id, "sortOrder": u.sort_order,
                "signingKeyFingerprint": u.signing_key_fingerprint,
                "encapsulationKeyFingerprint": u.encapsulation_key_fingerprint,
                "isPersonalOrganizationOwner": u.is_personal_organization_owner,
                "status": u.status.as_str(), "profileDocumentId": u.profile_document_id,
                "joinedAt": u.joined_at, "updatedAt": u.updated_at,
                "disabledAt": u.disabled_at, "disabledByUserId": u.disabled_by_user_id,
                "leaveRequest": u.leave_request, "twoFactorRequired": u.two_factor_required,
            })
        })
        .collect();
    let groups_json = groups
        .into_iter()
        .map(|g| {
            json!({
                "groupId": g.group_id, "sortOrder": g.sort_order, "name": g.name,
                "isBuiltin": g.is_builtin,
                "stateHash": g.verified_state.as_ref().map(|v| v.state_hash.as_str()),
                "stateVersion": g.verified_state.as_ref().map(|v| v.state_version),
                "keyEpoch": g.verified_state.as_ref().map(|v| v.key_epoch),
                "keyFingerprint": g.verified_state.as_ref().map(|v| v.key_fingerprint.as_str()),
                "memberCount": g.verified_state.as_ref().map(|v| v.member_count),
                "membersStateHash": g.members_state_hash,
            })
        })
        .collect();
    let members_json = members
        .into_iter()
        .map(|m| {
            json!({
                "groupId": m.group_id, "userId": m.user_id, "sortOrder": m.sort_order,
                "stateHash": m.state_hash, "role": m.role.as_str(),
            })
        })
        .collect();
    let grants_json = grants
        .into_iter()
        .map(|g| {
            let signing_fp = match &g.subject {
                OrgContainerGrantSubject::User {
                    signing_key_fingerprint,
                    ..
                } => signing_key_fingerprint.as_deref(),
                OrgContainerGrantSubject::Group { .. } => None,
            };
            json!({
                "containerId": g.container_id, "subjectType": g.subject.subject_type(),
                "subjectId": g.subject.subject_id(), "signingKeyFingerprint": signing_fp,
                "accessLevel": g.access_level, "depth": g.depth, "isBuiltin": g.is_builtin,
                "parentId": g.parent_id, "updatedAt": g.updated_at,
            })
        })
        .collect();
    (dir_json, groups_json, members_json, grants_json)
}

#[cfg(test)]
pub(crate) fn cmd_get_org_read_model<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let mut rm = get_org_read_model_core(
        host,
        req_str(params, "organizationId")?,
        opt_str(params, "requesterUserId")?,
    )?;
    let mut groups = std::mem::take(&mut rm.groups);
    for group in &mut groups {
        group.name = rm.shown_name(group).0;
    }
    let state_json = rm.state.map(|s| {
        json!({
            "organizationId": s.organization_id, "cursor": s.cursor,
            "profileDocumentId": s.profile_document_id, "memberGroupId": s.member_group_id,
            "memberGroupStateHash": s.member_group_state_hash,
            "organizationStateHash": s.organization_state_hash,
            "organizationStateVersion": s.organization_state_version,
            "organizationKeyEpoch": s.organization_key_epoch,
            "organizationKeyFingerprint": s.organization_key_fingerprint,
            "organizationMemberCount": s.organization_member_count, "updatedAt": s.updated_at,
        })
    });
    let (dir_json, groups_json, members_json, grants_json) =
        encode_org_read_model_lanes(rm.directory_users, groups, rm.group_members, rm.grants);
    let usage_json = rm.data_usage.map(|u| {
        json!({
            "projectionVersion": u.projection_version, "blobCount": u.blob_count,
            "blobByteLength": u.blob_byte_length, "documentByteLength": u.document_byte_length,
            "documentCount": u.document_count, "documentUpdateCount": u.document_update_count,
            "totalByteLength": u.total_byte_length,
            "categoryBreakdownJson": u.category_breakdown_json, "refreshedAt": u.refreshed_at,
        })
    });
    Ok(json!({
        "organizationId": rm.organization_id, "paused": rm.paused,
        "appliedCursor": rm.applied_cursor, "state": state_json,
        "directoryUsers": dir_json, "groups": groups_json,
        "groupMembers": members_json, "grants": grants_json, "dataUsage": usage_json,
    }))
}
