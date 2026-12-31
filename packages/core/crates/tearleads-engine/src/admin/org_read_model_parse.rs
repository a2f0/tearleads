//! Strict v6 wire JSON parser for `GET /organizations/{id}/read-model`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgContainerGrantSubject, OrgDirectoryUserRow, OrgDirectoryUserStatus,
    OrgGroupMemberRole, OrgGroupMemberRow, OrgGroupRow, OrgGroupVerifiedState, OrgReadModelMode,
    ReplacedGroupMembership,
};
use tearleads_core::canonical::StringSet;

use super::org_read_model::{
    ORGANIZATION_READ_MODEL_WIRE_VERSION, OrgReadModelSnapshot, ParsedOrgReadModelPage,
};
use super::org_read_model_apply::{
    apply_committed_read_model_delta_page, apply_provisioned_read_model_page,
};
use super::wire::{
    JsonObjReader, opt_str, req_array, req_bool, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::SyncError;

/// Parses and validates a raw v6 `GET /organizations/{id}/read-model` JSON page.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the wire version, mode, organization scope,
/// grant subject bindings, or group membership invariants fail validation.
pub fn parse_org_read_model_page(
    value: &Value,
    expected_organization_id: &str,
) -> Result<ParsedOrgReadModelPage, SyncError> {
    let ctx = "org_read_model";
    let root = req_obj(value, ctx)?;
    let version = req_u64(root, "version", ctx)?;
    if version != ORGANIZATION_READ_MODEL_WIRE_VERSION {
        return Err(SyncError::Protocol(format!(
            "unsupported organization read-model version {version}"
        )));
    }
    let organization_id = req_non_empty_str(root, "organizationId", ctx)?;
    if organization_id != expected_organization_id {
        return Err(SyncError::Protocol(format!(
            "organization read-model scope mismatch: expected {expected_organization_id}, got {organization_id}"
        )));
    }
    let mode = match req_str(root, "mode", ctx)?.as_str() {
        "snapshot" => OrgReadModelMode::Snapshot,
        "delta" => OrgReadModelMode::Delta,
        other => {
            return Err(SyncError::Protocol(format!(
                "unsupported organization read-model mode '{other}'"
            )));
        }
    };
    let has_more = req_bool(root, "hasMore", ctx)?;
    if mode == OrgReadModelMode::Snapshot && has_more {
        return Err(SyncError::protocol(
            "snapshot read-model page cannot set hasMore = true",
        ));
    }
    let next_cursor = req_non_empty_str(root, "nextCursor", ctx)?;
    let current_user = req_obj(
        root.get("currentUser")
            .ok_or_else(|| SyncError::protocol("read-model missing currentUser"))?,
        "org_read_model.currentUser",
    )?;
    let is_org_admin = req_bool(current_user, "isOrgAdmin", "org_read_model.currentUser")?;
    let lanes = req_obj(
        root.get("lanes")
            .ok_or_else(|| SyncError::protocol("read-model missing lanes"))?,
        "org_read_model.lanes",
    )?;

    let (profile_document_id, directory_users) = match lanes.get("directory") {
        Some(v) => {
            let (prof, users) = parse_directory_lane(v, &organization_id)?;
            (Some(prof), Some(users))
        }
        None => (None, None),
    };
    let (member_group_id, groups) = match lanes.get("groups") {
        Some(v) => {
            let (mg_id, rows) = parse_groups_lane(v, &organization_id)?;
            (Some(mg_id), Some(rows))
        }
        None => (None, None),
    };
    let (replaced_memberships, deleted_group_ids) = match lanes.get("groupMemberships") {
        Some(v) => parse_memberships_lane(v, &organization_id, mode)?,
        None => (Vec::new(), Vec::new()),
    };
    let grants = match lanes.get("grants") {
        Some(v) => Some(parse_grants_lane(v, &organization_id)?),
        None => None,
    };
    let organization_policy = match lanes.get("organizationPolicy") {
        Some(v) => Some(parse_org_policy_lane(v, &organization_id)?),
        None => None,
    };

    if mode == OrgReadModelMode::Snapshot
        && (directory_users.is_none()
            || groups.is_none()
            || lanes.get("groupMemberships").is_none()
            || grants.is_none()
            || organization_policy.is_none())
    {
        return Err(SyncError::protocol(
            "snapshot read-model response must include all five lanes",
        ));
    }

    Ok(ParsedOrgReadModelPage {
        organization_id,
        mode,
        has_more,
        next_cursor,
        is_org_admin,
        profile_document_id,
        directory_users,
        member_group_id,
        groups,
        replaced_memberships,
        deleted_group_ids,
        grants,
        organization_policy,
    })
}

#[inline(never)]
fn parse_directory_lane(
    val: &Value,
    expected_org_id: &str,
) -> Result<(Option<String>, Vec<OrgDirectoryUserRow>), SyncError> {
    let ctx = "org_read_model.directory";
    let obj = req_obj(val, ctx)?;
    if req_str(obj, "organizationId", ctx)? != expected_org_id {
        return Err(SyncError::protocol(
            "directory lane organizationId mismatch",
        ));
    }
    let profile_document_id = opt_str(obj, "profileDocumentId", ctx)?;
    let users_arr = req_array(obj, "users", ctx)?;
    let mut users = Vec::with_capacity(users_arr.len());
    for (idx, item) in users_arr.iter().enumerate() {
        let u = req_obj(item, "org_read_model.directory.user")?;
        let raw_status = req_str(u, "status", ctx)?;
        let status = OrgDirectoryUserStatus::parse(&raw_status).ok_or_else(|| {
            SyncError::Protocol(format!("invalid directory user status '{raw_status}'"))
        })?;
        let leave_request = match u.get("leaveRequest") {
            None | Some(Value::Null) => None,
            Some(lr) if lr.is_object() => Some(serde_json::to_string(lr).map_err(|e| {
                SyncError::Protocol(format!("failed to serialize leaveRequest: {e}"))
            })?),
            Some(_) => {
                return Err(SyncError::protocol(
                    "directory user leaveRequest must be an object or null",
                ));
            }
        };
        let mut r = JsonObjReader::new(u, ctx);
        let row = OrgDirectoryUserRow {
            organization_id: expected_org_id.to_owned(),
            user_id: r.req_non_empty_str("userId"),
            sort_order: i64::try_from(idx).unwrap_or(i64::MAX),
            signing_key_fingerprint: r.req_str("signingKeyFingerprint"),
            encapsulation_key_fingerprint: r.req_str("encapsulationKeyFingerprint"),
            is_personal_organization_owner: r.req_bool("isPersonalOrganizationOwner"),
            created_at: r.req_str("createdAt"),
            status,
            profile_document_id: r.opt_str("profileDocumentId"),
            joined_at: r.req_str("joinedAt"),
            updated_at: r.req_str("updatedAt"),
            disabled_at: r.opt_str("disabledAt"),
            disabled_by_user_id: r.opt_str("disabledByUserId"),
            leave_request,
            two_factor_required: r.req_bool("twoFactorRequired"),
            user_key_epoch: r
                .opt_u64("userKeyEpoch")
                .and_then(|epoch| i64::try_from(epoch).ok()),
        };
        users.push(r.finish(row)?);
    }
    Ok((profile_document_id, users))
}

fn parse_verified_state(
    val: &Value,
    require_non_empty_hash: bool,
    ctx: &'static str,
) -> Result<OrgGroupVerifiedState, SyncError> {
    let obj = req_obj(val, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let state_hash = if require_non_empty_hash {
        r.req_non_empty_str("stateHash")
    } else {
        r.req_str("stateHash")
    };
    let state_version = r.req_i64("version");
    let key_epoch = r.req_i64("keyEpoch");
    let member_count = r.req_i64("memberCount");
    r.check()?;
    if state_version < 1 || key_epoch < 1 || member_count < 0 {
        return Err(SyncError::Protocol(format!(
            "{ctx}: invalid version/keyEpoch/memberCount"
        )));
    }
    let rec = OrgGroupVerifiedState {
        state_hash,
        state_version,
        key_epoch,
        key_fingerprint: r.req_non_empty_str("keyFingerprint"),
        member_count,
    };
    r.finish(rec)
}

#[inline(never)]
fn parse_groups_lane(
    val: &Value,
    expected_org_id: &str,
) -> Result<(String, Vec<OrgGroupRow>), SyncError> {
    let ctx = "org_read_model.groups";
    let obj = req_obj(val, ctx)?;
    if req_str(obj, "organizationId", ctx)? != expected_org_id {
        return Err(SyncError::protocol("groups lane organizationId mismatch"));
    }
    let member_group_id = req_non_empty_str(obj, "memberGroupId", ctx)?;
    let arr = req_array(obj, "groups", ctx)?;
    let mut rows = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let g = req_obj(item, "org_read_model.groups.item")?;
        if req_str(g, "organizationId", ctx)? != expected_org_id {
            return Err(SyncError::protocol("group summary organizationId mismatch"));
        }
        let verified_state = match g.get("currentState") {
            None | Some(Value::Null) => None,
            Some(st) => Some(parse_verified_state(
                st,
                false,
                "org_read_model.groups.currentState",
            )?),
        };
        let group_id = req_non_empty_str(g, "groupId", ctx)?;
        let is_builtin = req_bool(g, "isBuiltin", ctx)?;
        let name = if is_builtin {
            if group_id == member_group_id {
                "Members".to_owned()
            } else {
                "Admins".to_owned()
            }
        } else {
            String::new()
        };
        rows.push(OrgGroupRow {
            organization_id: expected_org_id.to_owned(),
            group_id,
            sort_order: i64::try_from(idx).unwrap_or(i64::MAX),
            name,
            created_at: req_str(g, "createdAt", ctx)?,
            is_builtin,
            verified_state,
            members_state_hash: None,
        });
    }
    Ok((member_group_id, rows))
}

#[inline(never)]
fn parse_memberships_lane(
    val: &Value,
    expected_org_id: &str,
    mode: OrgReadModelMode,
) -> Result<(Vec<ReplacedGroupMembership>, Vec<String>), SyncError> {
    let ctx = "org_read_model.groupMemberships";
    let obj = req_obj(val, ctx)?;
    if req_str(obj, "organizationId", ctx)? != expected_org_id {
        return Err(SyncError::protocol(
            "groupMemberships lane organizationId mismatch",
        ));
    }
    let groups_arr = req_array(obj, "groups", ctx)?;
    let deleted_arr = req_array(obj, "deletedGroupIds", ctx)?;
    if mode == OrgReadModelMode::Snapshot && !deleted_arr.is_empty() {
        return Err(SyncError::protocol(
            "snapshot groupMemberships cannot list deletedGroupIds",
        ));
    }
    let mut seen_groups = StringSet::new();
    let mut replaced = Vec::with_capacity(groups_arr.len());
    for item in groups_arr {
        let g = req_obj(item, "org_read_model.groupMemberships.group")?;
        let group_id = req_non_empty_str(g, "groupId", ctx)?;
        if !seen_groups.insert(group_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate groupId '{group_id}' in groupMemberships"
            )));
        }
        let state_hash = req_non_empty_str(g, "stateHash", ctx)?;
        let members_arr = req_array(g, "members", ctx)?;
        let mut seen_users = StringSet::new();
        let mut members = Vec::with_capacity(members_arr.len());
        for (idx, m_val) in members_arr.iter().enumerate() {
            let m = req_obj(m_val, "org_read_model.groupMemberships.member")?;
            let user_id = req_non_empty_str(m, "userId", ctx)?;
            if !seen_users.insert(user_id.clone()) {
                return Err(SyncError::Protocol(format!(
                    "duplicate userId '{user_id}' in group '{group_id}'"
                )));
            }
            let raw_role = req_str(m, "role", ctx)?;
            let role = OrgGroupMemberRole::parse(&raw_role).ok_or_else(|| {
                SyncError::Protocol(format!("invalid group member role '{raw_role}'"))
            })?;
            members.push(OrgGroupMemberRow {
                organization_id: expected_org_id.to_owned(),
                group_id: group_id.clone(),
                user_id,
                sort_order: i64::try_from(idx).unwrap_or(i64::MAX),
                state_hash: state_hash.clone(),
                role,
            });
        }
        replaced.push(ReplacedGroupMembership {
            group_id,
            state_hash,
            members,
        });
    }
    let mut seen_deleted = StringSet::new();
    let mut deleted = Vec::with_capacity(deleted_arr.len());
    for item in deleted_arr {
        let gid = item
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("deletedGroupIds must contain non-empty strings"))?
            .to_owned();
        if seen_groups.contains(&gid) || !seen_deleted.insert(gid.clone()) {
            return Err(SyncError::Protocol(format!(
                "conflicting or duplicate deletedGroupId '{gid}'"
            )));
        }
        deleted.push(gid);
    }
    Ok((replaced, deleted))
}

#[inline(never)]
fn parse_grants_lane(
    val: &Value,
    expected_org_id: &str,
) -> Result<Vec<OrgContainerGrantRow>, SyncError> {
    let ctx = "org_read_model.grants";
    let obj = req_obj(val, ctx)?;
    if req_str(obj, "organizationId", ctx)? != expected_org_id {
        return Err(SyncError::protocol("grants lane organizationId mismatch"));
    }
    let arr = req_array(obj, "grants", ctx)?;
    let mut seen: StringSet = StringSet::new();
    let mut rows = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let g = req_obj(item, "org_read_model.grants.item")?;
        let mut r = JsonObjReader::new(g, ctx);
        let container_id = r.req_non_empty_str("containerId");
        let subject_type = r.req_str("subjectType");
        let subject_id = r.req_non_empty_str("subjectId");
        let user_id = r.opt_str("userId");
        let group_id = r.opt_str("groupId");
        let signing_fp = r.opt_str("signingKeyFingerprint");
        r.check()?;
        let subject = match subject_type.as_str() {
            "user" if user_id.as_deref() == Some(subject_id.as_str()) && group_id.is_none() => {
                OrgContainerGrantSubject::User {
                    id: subject_id.clone(),
                    signing_key_fingerprint: signing_fp,
                }
            }
            "group"
                if group_id.as_deref() == Some(subject_id.as_str())
                    && user_id.is_none()
                    && signing_fp.is_none() =>
            {
                OrgContainerGrantSubject::Group {
                    id: subject_id.clone(),
                }
            }
            _ => {
                return Err(SyncError::Protocol(format!(
                    "invalid grant subject binding ({subject_type}:{subject_id})"
                )));
            }
        };
        if !seen.insert(format!("{subject_type}\0{subject_id}\0{container_id}")) {
            return Err(SyncError::protocol(
                "duplicate container grant in read model",
            ));
        }
        let access_level = r.req_str("accessLevel");
        r.check()?;
        if !matches!(access_level.as_str(), "read" | "write" | "admin") {
            return Err(SyncError::Protocol(format!(
                "invalid container grant accessLevel '{access_level}'"
            )));
        }
        let depth = r.req_i64("depth");
        let epoch = r.req_i64("metadataAccessEpoch");
        r.check()?;
        if depth < 0 || epoch < 1 {
            return Err(SyncError::protocol(
                "invalid grant depth or metadataAccessEpoch",
            ));
        }
        let row = OrgContainerGrantRow {
            organization_id: expected_org_id.to_owned(),
            container_id,
            subject,
            sort_order: i64::try_from(idx).unwrap_or(i64::MAX),
            access_level,
            created_at: r.req_str("createdAt"),
            depth,
            is_builtin: r.req_bool("isBuiltin"),
            metadata_access_epoch: epoch,
            metadata_access_state_hash: r.req_non_empty_str("metadataAccessStateHash"),
            metadata_document_id: r.opt_str("metadataDocumentId"),
            parent_id: r.opt_str("parentId"),
            updated_at: r.req_str("updatedAt"),
        };
        rows.push(r.finish(row)?);
    }
    Ok(rows)
}

#[inline(never)]
fn parse_org_policy_lane(
    val: &Value,
    expected_org_id: &str,
) -> Result<OrgGroupVerifiedState, SyncError> {
    let ctx = "org_read_model.organizationPolicy";
    let obj = req_obj(val, ctx)?;
    if req_str(obj, "organizationId", ctx)? != expected_org_id {
        return Err(SyncError::protocol(
            "organizationPolicy lane organizationId mismatch",
        ));
    }
    let st = obj
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("organizationPolicy missing currentState"))?;
    parse_verified_state(st, true, "org_read_model.organizationPolicy.currentState")
}

/// Applies a founding full read-model snapshot returned alongside a
/// provisioning response (`POST /auth/register` or `POST /organizations`),
/// priming local SQLite and `applied_cursor`.
///
/// # Errors
/// Returns [`SyncError::Keying`] on checkpoint rollback/equivocation or
/// [`SyncError::Repo`] on unexpected storage failure.
pub fn apply_provisioned_read_model_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    snapshot_json: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let Ok(page) = parse_org_read_model_page(snapshot_json, organization_id) else {
        return Ok(false);
    };
    apply_provisioned_read_model_page(storage, requester_user_id, &page, now_iso)
}

/// Applies a single committed read-model delta returned alongside a mutation
/// response when the caller held `requested_cursor`.
///
/// # Errors
/// Returns [`SyncError::Repo`] on unexpected storage failure.
pub fn apply_committed_read_model_delta<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    requested_cursor: &str,
    delta_json: &Value,
    now_iso: &str,
) -> Result<Option<OrgReadModelSnapshot>, SyncError> {
    let Ok(page) = parse_org_read_model_page(delta_json, organization_id) else {
        return Ok(None);
    };
    apply_committed_read_model_delta_page(
        storage,
        requester_user_id,
        requested_cursor,
        &page,
        now_iso,
    )
}
