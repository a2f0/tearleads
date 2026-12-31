//! Local SQLite persistence and snapshot readers for the organization read model.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgGroupVerifiedState, OrgReadModelMode,
    OrgReadModelStateRow, apply_org_read_model_response, load_org_container_grants,
    load_org_directory_users, load_org_group_members, load_org_groups, load_org_read_model_state,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::org_read_model::{OrgReadModelSnapshot, ParsedOrgReadModelPage};
use super::org_read_model_parse::OrgReadModelPageWire;
use crate::sync::SyncError;

/// Applies a founding full read-model snapshot returned alongside a
/// provisioning response (`POST /auth/register` or `POST /organizations`),
/// priming local SQLite and `applied_cursor` so bootstrap requires zero extra
/// `GET /organizations/:id/read-model` calls. Returns `Ok(true)` when applied,
/// or `Ok(false)` when absent/malformed or not a complete snapshot.
///
/// # Errors
/// Returns [`SyncError::Keying`] on checkpoint rollback/equivocation or
/// [`SyncError::Repo`] on unexpected storage failure.
pub fn apply_provisioned_read_model_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    snapshot: OrgReadModelPageWire<'_>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let Ok(page) = snapshot.parse(organization_id) else {
        return Ok(false);
    };
    if page.mode != OrgReadModelMode::Snapshot || page.has_more {
        return Ok(false);
    }
    let apply_input = match build_apply_input(storage, &page, requester_user_id, None, now_iso) {
        Ok(input) => input,
        Err(SyncError::Protocol(_)) => return Ok(false),
        Err(err) => return Err(err),
    };
    let outcome = apply_org_read_model_response(storage, &apply_input)?;
    Ok(matches!(
        outcome,
        ApplyOrgReadModelOutcome::Applied | ApplyOrgReadModelOutcome::AlreadyApplied
    ))
}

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
    delta: OrgReadModelPageWire<'_>,
    now_iso: &str,
) -> Result<Option<OrgReadModelSnapshot>, SyncError> {
    let Ok(page) = delta.parse(organization_id) else {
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use serde_json::Value;
    use tearleads_client::repos::checkpoints::{
        advance_principal_policy_checkpoint, pin_principal_policy_owner,
    };
    use tearleads_client::schema::ensure_all_client_tables;
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;

    fn sample_snapshot(org_id: &str, user_id: &str, org_hash: &str) -> Value {
        let admin_id = "33333333-3333-4333-8333-333333333333";
        let member_id = "44444444-4444-4444-8444-444444444444";
        let g_hash = "b".repeat(64);
        let kf = "c".repeat(64);
        let now = "2026-04-01T00:00:00.000Z";
        serde_json::json!({
            "version": 6,
            "organizationId": org_id,
            "mode": "snapshot",
            "hasMore": false,
            "nextCursor": "cursor-v1",
            "currentUser": { "isOrgAdmin": true },
            "lanes": {
                "directory": {
                    "organizationId": org_id,
                    "profileDocumentId": Value::Null,
                    "users": [{
                        "userId": user_id,
                        "signingKeyFingerprint": kf,
                        "encapsulationKeyFingerprint": kf,
                        "isPersonalOrganizationOwner": true,
                        "createdAt": now,
                        "status": "active",
                        "profileDocumentId": Value::Null,
                        "joinedAt": now,
                        "updatedAt": now,
                        "disabledAt": Value::Null,
                        "disabledByUserId": Value::Null,
                        "leaveRequest": Value::Null,
                        "twoFactorRequired": false,
                        "userKeyEpoch": 1,
                    }],
                },
                "groups": {
                    "organizationId": org_id,
                    "memberGroupId": member_id,
                    "groups": [
                        {
                            "organizationId": org_id,
                            "groupId": admin_id,
                            "createdAt": now,
                            "isBuiltin": true,
                            "currentState": {
                                "stateHash": g_hash, "version": 1, "keyEpoch": 1,
                                "keyFingerprint": kf, "memberCount": 1,
                            },
                        },
                        {
                            "organizationId": org_id,
                            "groupId": member_id,
                            "createdAt": now,
                            "isBuiltin": true,
                            "currentState": {
                                "stateHash": g_hash, "version": 1, "keyEpoch": 1,
                                "keyFingerprint": kf, "memberCount": 1,
                            },
                        },
                    ],
                },
                "groupMemberships": {
                    "organizationId": org_id,
                    "groups": [
                        {
                            "groupId": admin_id,
                            "stateHash": g_hash,
                            "members": [{ "userId": user_id, "role": "admin" }],
                        },
                        {
                            "groupId": member_id,
                            "stateHash": g_hash,
                            "members": [{ "userId": user_id, "role": "admin" }],
                        },
                    ],
                    "deletedGroupIds": [],
                },
                "grants": { "organizationId": org_id, "grants": [] },
                "organizationPolicy": {
                    "organizationId": org_id,
                    "currentState": {
                        "stateHash": org_hash, "version": 1, "keyEpoch": 1,
                        "keyFingerprint": kf, "memberCount": 1,
                    },
                },
            },
        })
    }

    #[test]
    fn apply_provisioned_read_model_snapshot_persists_valid_and_rejects_delta_or_equivocation() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
        let org_id = "11111111-1111-4111-8111-111111111111";
        let user_id = "22222222-2222-4222-8222-222222222222";
        let now = "2026-04-01T00:00:00.000Z";
        let hash_a = "a".repeat(64);
        let hash_e = "e".repeat(64);

        // Malformed or delta payload is ignored gracefully.
        let delta = serde_json::json!({
            "version": 6, "organizationId": org_id, "mode": "delta",
            "hasMore": false, "nextCursor": "c", "currentUser": { "isOrgAdmin": true },
            "lanes": {},
        });
        assert!(
            !apply_provisioned_read_model_snapshot(
                &mut db,
                org_id,
                user_id,
                OrgReadModelPageWire::from_wire(&delta),
                now,
            )
            .unwrap()
        );
        assert!(
            !apply_provisioned_read_model_snapshot(
                &mut db,
                org_id,
                user_id,
                OrgReadModelPageWire::from_wire(&Value::Null),
                now,
            )
            .unwrap()
        );

        // Valid snapshot persists cursor and read-model state.
        let snap = sample_snapshot(org_id, user_id, &hash_a);
        assert!(
            apply_provisioned_read_model_snapshot(
                &mut db,
                org_id,
                user_id,
                OrgReadModelPageWire::from_wire(&snap),
                now,
            )
            .unwrap()
        );
        let state = load_org_read_model_state(&mut db, org_id).unwrap().unwrap();
        assert_eq!(state.cursor, "cursor-v1");
        assert_eq!(state.organization_state_hash, hash_a);

        // Equivocation against pinned checkpoint fails closed with SyncError::Keying.
        let _ = pin_principal_policy_owner(&mut db, "organization", org_id, org_id).unwrap();
        let _ = advance_principal_policy_checkpoint(
            &mut db,
            "organization",
            org_id,
            org_id,
            1,
            &hash_a,
            now,
        )
        .unwrap();
        let bad_snap = sample_snapshot(org_id, user_id, &hash_e);
        let err = apply_provisioned_read_model_snapshot(
            &mut db,
            org_id,
            user_id,
            OrgReadModelPageWire::from_wire(&bad_snap),
            now,
        )
        .unwrap_err();
        assert!(
            matches!(err, SyncError::Keying(_)),
            "expected keying refusal, got {err:?}"
        );
    }
}
