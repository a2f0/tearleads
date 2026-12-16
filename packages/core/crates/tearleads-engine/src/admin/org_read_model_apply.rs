//! Local SQLite persistence and snapshot readers for the organization read model.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgGroupVerifiedState, OrgReadModelMode,
    OrgReadModelStateRow, apply_org_read_model_response, load_org_container_grants,
    load_org_directory_users, load_org_group_members, load_org_groups, load_org_read_model_state,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::org_read_model::{OrgReadModelSnapshot, ParsedOrgReadModelPage};
use super::org_read_model_parse::parse_org_read_model_page;
use crate::sync::SyncError;

/// Applies a single committed read-model delta returned alongside a mutation
/// response when the caller held `requested_cursor`. Returns `Ok(Some(snapshot))`
/// when applied cleanly, or `Ok(None)` if the local cursor moved or the delta
/// was malformed.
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
    if page.mode != OrgReadModelMode::Delta {
        return Ok(None);
    }
    let apply_input = match build_apply_input(
        storage,
        &page,
        requester_user_id,
        Some(requested_cursor.to_owned()),
        now_iso,
    ) {
        Ok(input) => input,
        Err(SyncError::Protocol(_)) => return Ok(None),
        Err(err) => return Err(err),
    };
    match apply_org_read_model_response(storage, &apply_input)? {
        ApplyOrgReadModelOutcome::Applied | ApplyOrgReadModelOutcome::AlreadyApplied => Ok(Some(
            load_org_read_model_snapshot(storage, organization_id)?,
        )),
        ApplyOrgReadModelOutcome::Stale => Ok(None),
    }
}

/// Loads the complete local read-model snapshot for `organization_id`.
///
/// # Errors
/// Returns [`SyncError`] if no state row exists or storage fails.
pub fn load_org_read_model_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<OrgReadModelSnapshot, SyncError> {
    let state = load_org_read_model_state(storage, organization_id)?.ok_or_else(|| {
        SyncError::Protocol(format!(
            "organization read-model state missing for {organization_id}"
        ))
    })?;
    Ok(OrgReadModelSnapshot {
        state,
        directory_users: load_org_directory_users(storage, organization_id)?,
        groups: load_org_groups(storage, organization_id)?,
        group_members: load_org_group_members(storage, organization_id, None)?,
        grants: load_org_container_grants(storage, organization_id)?,
    })
}

fn check_principal_read_model_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    state_version: i64,
    state_hash: &str,
) -> Result<(), SyncError> {
    let Some(cp) = get_principal_policy_checkpoint(storage, principal_type, principal_id)? else {
        return Ok(());
    };
    if let PrincipalPolicyPin::Pinned {
        version,
        state_hash: pinned_hash,
        ..
    } = cp.pin
    {
        if state_version < version {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "Requested principal history predates the local checkpoint",
            )));
        }
        if state_version == version && state_hash != pinned_hash {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                "Requested principal history conflicts with the local checkpoint",
            )));
        }
    }
    Ok(())
}

fn check_page_principal_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    page: &ParsedOrgReadModelPage,
) -> Result<(), SyncError> {
    if let Some(ref org_pol) = page.organization_policy {
        check_principal_read_model_checkpoint(
            storage,
            "organization",
            &page.organization_id,
            org_pol.state_version,
            &org_pol.state_hash,
        )?;
    }
    if let Some(ref groups) = page.groups {
        for group in groups {
            if let Some(ref verified) = group.verified_state {
                check_principal_read_model_checkpoint(
                    storage,
                    "group",
                    &group.group_id,
                    verified.state_version,
                    &verified.state_hash,
                )?;
            }
        }
    }
    Ok(())
}

pub(super) fn build_apply_input<S: StoragePort + ?Sized>(
    storage: &mut S,
    page: &ParsedOrgReadModelPage,
    requester_user_id: &str,
    requested_cursor: Option<String>,
    now_iso: &str,
) -> Result<ApplyOrgReadModelInput, SyncError> {
    check_page_principal_checkpoints(storage, page)?;
    let existing = load_org_read_model_state(storage, &page.organization_id)?;
    let profile_document_id = match &page.profile_document_id {
        Some(next) => next.clone(),
        None => existing
            .as_ref()
            .and_then(|s| s.profile_document_id.clone()),
    };
    let member_group_id = match &page.member_group_id {
        Some(id) => id.clone(),
        None => existing
            .as_ref()
            .map(|s| s.member_group_id.clone())
            .ok_or_else(|| SyncError::protocol("delta read-model missing memberGroupId"))?,
    };
    let member_group_state_hash = page
        .replaced_memberships
        .iter()
        .find(|m| m.group_id == member_group_id)
        .map(|m| m.state_hash.clone())
        .or_else(|| {
            page.groups
                .as_ref()
                .and_then(|gs| gs.iter().find(|g| g.group_id == member_group_id))
                .and_then(|g| g.verified_state.as_ref().map(|v| v.state_hash.clone()))
        })
        .or_else(|| existing.as_ref().map(|s| s.member_group_state_hash.clone()))
        .ok_or_else(|| {
            SyncError::protocol("read-model missing reserved Members group stateHash")
        })?;
    let org_policy = match &page.organization_policy {
        Some(p) => p.clone(),
        None => existing
            .as_ref()
            .map(|s| OrgGroupVerifiedState {
                state_hash: s.organization_state_hash.clone(),
                state_version: s.organization_state_version,
                key_epoch: s.organization_key_epoch,
                key_fingerprint: s.organization_key_fingerprint.clone(),
                member_count: s.organization_member_count,
            })
            .ok_or_else(|| SyncError::protocol("delta read-model missing organizationPolicy"))?,
    };
    let is_noop_delta = page.mode == OrgReadModelMode::Delta
        && page.directory_users.is_none()
        && page.groups.is_none()
        && page.replaced_memberships.is_empty()
        && page.deleted_group_ids.is_empty()
        && page.grants.is_none()
        && page.organization_policy.is_none()
        && existing
            .as_ref()
            .is_some_and(|s| s.cursor == page.next_cursor);
    let updated_at = if is_noop_delta {
        existing
            .as_ref()
            .map_or_else(|| now_iso.to_owned(), |s| s.updated_at.clone())
    } else {
        now_iso.to_owned()
    };
    let state = OrgReadModelStateRow {
        organization_id: page.organization_id.clone(),
        cursor: page.next_cursor.clone(),
        profile_document_id,
        member_group_id,
        member_group_state_hash,
        organization_state_hash: org_policy.state_hash,
        organization_state_version: org_policy.state_version,
        organization_key_epoch: org_policy.key_epoch,
        organization_key_fingerprint: org_policy.key_fingerprint,
        organization_member_count: org_policy.member_count,
        updated_at,
    };
    Ok(ApplyOrgReadModelInput {
        organization_id: page.organization_id.clone(),
        requester_user_id: requester_user_id.to_owned(),
        is_org_admin: page.is_org_admin,
        requested_cursor,
        mode: page.mode,
        state,
        directory_users: page.directory_users.clone(),
        groups: page.groups.clone(),
        replaced_memberships: page.replaced_memberships.clone(),
        deleted_group_ids: page.deleted_group_ids.clone(),
        grants: page.grants.clone(),
    })
}
