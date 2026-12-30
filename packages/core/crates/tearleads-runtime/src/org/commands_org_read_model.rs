//! Organization read-model query (`getOrgReadModel`) for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::display_identities::load_org_directory_display_names;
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
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_core::canonical::StringMap;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::read_transaction::ReadTransaction;

pub(crate) struct OrgReadModelCore {
    pub(crate) organization_id: String,
    pub(crate) paused: bool,
    pub(crate) applied_cursor: Option<String>,
    pub(crate) state: Option<OrgReadModelStateRow>,
    pub(crate) directory_users: Vec<OrgDirectoryUserRow>,
    /// Resolved display names for directory users from local roster profiles, by user ID.
    pub(crate) directory_display_names: StringMap<String>,
    pub(crate) groups: Vec<OrgGroupRow>,
    /// What this device has read of the names of custom groups, by group ID.
    pub(crate) group_names: StringMap<StoredGroupName>,
    pub(crate) group_members: Vec<OrgGroupMemberRow>,
    pub(crate) grants: Vec<OrgContainerGrantRow>,
    pub(crate) data_usage: Option<OrganizationDataUsageSnapshot>,
    /// The names that this device has read of the organization's folders, by folder ID.
    pub(crate) folder_names: StringMap<String>,
    pub(crate) requester_is_admin: bool,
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

/// Whether `user_id` runs the organization: as one of its Admins, or because it is this user's
/// personal one.
fn is_admin(
    user_id: &str,
    users: &[OrgDirectoryUserRow],
    groups: &[OrgGroupRow],
    members: &[OrgGroupMemberRow],
) -> bool {
    let is_admins = |group_id: &str| {
        let mut builtin = groups.iter().filter(|group| group.is_builtin);
        builtin.any(|group| group.name == "Admins" && group.group_id == group_id)
    };
    members
        .iter()
        .any(|member| member.user_id == user_id && is_admins(&member.group_id))
        || users
            .iter()
            .any(|user| user.user_id == user_id && user.is_personal_organization_owner)
}

/// The names of the organization's folders that the page may show, see [`without_refused_roots`].
fn load_folder_names<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    org_id: &str,
) -> Result<StringMap<String>, RepoError> {
    let all = list_all_containers(storage)?;
    let mut names = StringMap::new();
    for folder in without_refused_roots(storage, all)? {
        if let Some(name) = folder
            .display_name
            .filter(|_| folder.organization_id == org_id)
        {
            let _ = names.insert(folder.id, name);
        }
    }
    Ok(names)
}

pub(crate) fn get_org_read_model_core<H: EngineHostCallbacks>(
    host: &H,
    org_id: &str,
    requester_user_id: Option<&str>,
) -> Result<OrgReadModelCore, (&'static str, String)> {
    let _read = ReadTransaction::begin(host);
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
    let directory_display_names = load_org_directory_display_names(&mut storage, org_id)
        .map_err(crate::cmd_errors::repo_err)?;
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
    let folder_names =
        load_folder_names(&mut storage, org_id).map_err(crate::cmd_errors::repo_err)?;
    Ok(OrgReadModelCore {
        organization_id: org_id.to_owned(),
        paused: pauses.paused.contains(org_id),
        requester_is_admin: requester_user_id
            .is_some_and(|id| is_admin(id, &directory_users, &groups, &group_members)),
        folder_names,
        applied_cursor,
        state,
        directory_users,
        directory_display_names,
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
