//! Organization read-model queries, sync-pause administration, local intent /
//! sync-notice inspection, security incident listing, and device enrollment
//! query commands for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::get_user_device_enrollment;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_all_local_intents, list_local_intents_by_lane_status, list_local_sync_notices,
};
use tearleads_client::repos::org_ops::{
    load_org_data_usage_snapshot, read_org_sync_pause_state, write_org_sync_pause_change,
};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantSubject, load_applied_org_read_model_cursor, load_org_container_grants,
    load_org_directory_users, load_org_group_members, load_org_groups, load_org_read_model_state,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::sync::hex_lower;

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

fn encode_org_read_model_lanes(
    directory: Vec<tearleads_client::repos::org_read_model::OrgDirectoryUserRow>,
    groups: Vec<tearleads_client::repos::org_read_model::OrgGroupRow>,
    members: Vec<tearleads_client::repos::org_read_model::OrgGroupMemberRow>,
    grants: Vec<tearleads_client::repos::org_read_model::OrgContainerGrantRow>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>) {
    let dir_json = directory
        .into_iter()
        .map(|u| {
            json!({
                "userId": u.user_id,
                "sortOrder": u.sort_order,
                "signingKeyFingerprint": u.signing_key_fingerprint,
                "encapsulationKeyFingerprint": u.encapsulation_key_fingerprint,
                "isPersonalOrganizationOwner": u.is_personal_organization_owner,
                "status": u.status.as_str(),
                "profileDocumentId": u.profile_document_id,
                "joinedAt": u.joined_at,
                "updatedAt": u.updated_at,
                "twoFactorRequired": u.two_factor_required,
            })
        })
        .collect();
    let groups_json = groups
        .into_iter()
        .map(|g| {
            json!({
                "groupId": g.group_id,
                "sortOrder": g.sort_order,
                "name": g.name,
                "isBuiltin": g.is_builtin,
                "stateHash": g.verified_state.as_ref().map(|v| v.state_hash.as_str()),
                "stateVersion": g.verified_state.as_ref().map(|v| v.state_version),
                "keyEpoch": g.verified_state.as_ref().map(|v| v.key_epoch),
                "memberCount": g.verified_state.as_ref().map(|v| v.member_count),
                "membersStateHash": g.members_state_hash,
            })
        })
        .collect();
    let members_json = members
        .into_iter()
        .map(|m| {
            json!({
                "groupId": m.group_id,
                "userId": m.user_id,
                "sortOrder": m.sort_order,
                "stateHash": m.state_hash,
                "role": m.role.as_str(),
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
                "containerId": g.container_id,
                "subjectType": g.subject.subject_type(),
                "subjectId": g.subject.subject_id(),
                "signingKeyFingerprint": signing_fp,
                "accessLevel": g.access_level,
                "depth": g.depth,
                "isBuiltin": g.is_builtin,
                "parentId": g.parent_id,
                "updatedAt": g.updated_at,
            })
        })
        .collect();
    (dir_json, groups_json, members_json, grants_json)
}

pub(crate) fn cmd_get_org_read_model<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_id = req_str(params, "organizationId")?;
    let requester_user_id = opt_str(params, "requesterUserId")?;
    let mut storage = HostStoragePort::new(host);

    let state = load_org_read_model_state(&mut storage, org_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let applied_cursor = if let Some(uid) = requester_user_id {
        load_applied_org_read_model_cursor(&mut storage, org_id, uid)
            .map_err(|e| ("repo_error", e.to_string()))?
    } else {
        None
    };
    let directory = load_org_directory_users(&mut storage, org_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let groups =
        load_org_groups(&mut storage, org_id).map_err(|e| ("repo_error", e.to_string()))?;
    let members = load_org_group_members(&mut storage, org_id, None)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let grants = load_org_container_grants(&mut storage, org_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let data_usage = if let Some(uid) = requester_user_id {
        load_org_data_usage_snapshot(&mut storage, org_id, uid)
            .map_err(|e| ("repo_error", e.to_string()))?
    } else {
        None
    };
    let pauses =
        read_org_sync_pause_state(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;

    let state_json = state.map(|s| {
        json!({
            "organizationId": s.organization_id,
            "cursor": s.cursor,
            "profileDocumentId": s.profile_document_id,
            "memberGroupId": s.member_group_id,
            "memberGroupStateHash": s.member_group_state_hash,
            "organizationStateHash": s.organization_state_hash,
            "organizationStateVersion": s.organization_state_version,
            "organizationKeyEpoch": s.organization_key_epoch,
            "organizationKeyFingerprint": s.organization_key_fingerprint,
            "organizationMemberCount": s.organization_member_count,
            "updatedAt": s.updated_at,
        })
    });
    let (dir_json, groups_json, members_json, grants_json) =
        encode_org_read_model_lanes(directory, groups, members, grants);
    let usage_json = data_usage.map(|u| {
        json!({
            "projectionVersion": u.projection_version,
            "blobCount": u.blob_count,
            "blobByteLength": u.blob_byte_length,
            "documentByteLength": u.document_byte_length,
            "documentCount": u.document_count,
            "documentUpdateCount": u.document_update_count,
            "totalByteLength": u.total_byte_length,
            "categoryBreakdownJson": u.category_breakdown_json,
            "refreshedAt": u.refreshed_at,
        })
    });

    Ok(json!({
        "organizationId": org_id,
        "paused": pauses.paused.contains(org_id),
        "appliedCursor": applied_cursor,
        "state": state_json,
        "directoryUsers": dir_json,
        "groups": groups_json,
        "groupMembers": members_json,
        "grants": grants_json,
        "dataUsage": usage_json,
    }))
}

pub(crate) fn cmd_list_org_sync_pauses<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let pauses =
        read_org_sync_pause_state(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let paused_ids: Vec<&str> = pauses.paused.iter().map(String::as_str).collect();
    Ok(json!({
        "pausedOrganizationIds": paused_ids,
        "resumeResets": pauses.resume_resets,
    }))
}

pub(crate) fn cmd_set_org_sync_pause<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_id = req_str(params, "organizationId")?.to_owned();
    let paused = params
        .get("paused")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            (
                "invalid_params",
                "missing required boolean field 'paused'".to_owned(),
            )
        })?;
    let resume_nonce = if let Some(nonce) = opt_str(params, "resumeNonce")? {
        nonce.to_owned()
    } else {
        let mut rand_bytes = [0_u8; 16];
        host.fill_random(&mut rand_bytes)
            .map_err(|e| ("rng_error", e.to_string()))?;
        format!("resume-{}", hex_lower(&rand_bytes))
    };

    let mut storage = HostStoragePort::new(host);
    let current = run_in_savepoint(&mut storage, "engine_org_sync_pause", |tx| {
        let mut current = read_org_sync_pause_state(tx)?;
        let was_paused = current.paused.contains(&org_id);
        let mut newly_paused = Vec::new();
        let mut newly_resumed = Vec::new();
        if paused {
            current.paused.insert(org_id.clone());
            if !was_paused {
                newly_paused.push(org_id.clone());
            }
            current.resume_resets.remove(&org_id);
        } else {
            current.paused.remove(&org_id);
            if was_paused {
                newly_resumed.push((org_id.clone(), resume_nonce.clone()));
                current.resume_resets.insert(org_id.clone(), resume_nonce);
            }
        }
        write_org_sync_pause_change(tx, &current.paused, &newly_paused, &newly_resumed)?;
        Ok(current)
    })
    .map_err(|e| ("repo_error", e.to_string()))?;

    if let Some(ref mut sync) = state.sync {
        sync.engine
            .load_organization_pauses(current.paused.clone(), current.resume_resets.clone());
    }
    Ok(json!({
        "organizationId": org_id,
        "paused": paused,
        "pausedCount": current.paused.len(),
    }))
}

fn encode_intent(r: LocalIntentRecord) -> Value {
    let (hold_kind, hold_since) = match r.hold {
        LocalIntentHold::None => (None, None),
        LocalIntentHold::Held { kind, since } => (Some(kind), Some(since)),
    };
    json!({
        "id": r.id,
        "lane": r.lane.as_str(),
        "intentType": r.intent_type,
        "subjectId": r.subject_id,
        "localId": r.local_id,
        "targetContainerId": r.target_container_id,
        "sourceContainerId": r.source_container_id,
        "syncStatus": r.sync_status.as_str(),
        "holdKind": hold_kind,
        "holdSince": hold_since,
        "failureCode": r.failure_code,
        "lastError": r.last_error,
        "createdAt": r.created_at,
        "updatedAt": r.updated_at,
    })
}

pub(crate) fn cmd_list_local_intents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let lane_raw = opt_str(params, "lane")?;
    let status_raw = opt_str(params, "status")?;
    let mut storage = HostStoragePort::new(host);
    let rows = match (lane_raw, status_raw) {
        (Some(l), Some(s)) => {
            let lane = LocalIntentLane::parse(l)
                .ok_or_else(|| ("invalid_params", format!("unsupported intent lane '{l}'")))?;
            let status = LocalIntentSyncStatus::parse(s)
                .ok_or_else(|| ("invalid_params", format!("unsupported intent status '{s}'")))?;
            list_local_intents_by_lane_status(&mut storage, lane, status)
                .map_err(|e| ("repo_error", e.to_string()))?
        }
        (None, None) => {
            let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(200))
                .unwrap_or(200)
                .min(1000);
            list_all_local_intents(&mut storage, limit)
                .map_err(|e| ("repo_error", e.to_string()))?
        }
        _ => {
            return Err((
                "invalid_params",
                "specify both 'lane' and 'status', or neither".to_owned(),
            ));
        }
    };
    let items: Vec<Value> = rows.into_iter().map(encode_intent).collect();
    Ok(json!({ "intents": items }))
}

pub(crate) fn cmd_list_local_sync_notices<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let notices =
        list_local_sync_notices(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = notices
        .into_iter()
        .map(|n| {
            json!({
                "id": n.id,
                "kind": n.kind,
                "organizationId": n.organization_id,
                "objectId": n.object_id,
                "refusalCode": n.refusal_code,
                "message": n.message,
                "createdAt": n.created_at,
            })
        })
        .collect();
    Ok(json!({ "notices": items }))
}

pub(crate) fn cmd_list_security_incidents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let limit = usize::try_from(params.get("limit").and_then(Value::as_u64).unwrap_or(100))
        .unwrap_or(100)
        .min(1000);
    let mut storage = HostStoragePort::new(host);
    let incidents =
        list_security_incidents(&mut storage, limit).map_err(|e| ("repo_error", e.to_string()))?;
    let items: Vec<Value> = incidents
        .into_iter()
        .map(|i| {
            json!({
                "id": i.id,
                "trustDomain": i.trust_domain,
                "code": i.code,
                "operation": i.operation,
                "objectKind": i.object_kind,
                "objectId": i.object_id,
                "organizationId": i.organization_id,
                "evidenceHashesJson": i.evidence_hashes_json,
                "detectedAt": i.detected_at,
                "lastDetectedAt": i.last_detected_at,
                "occurrenceCount": i.occurrence_count,
            })
        })
        .collect();
    Ok(json!({ "incidents": items }))
}

pub(crate) fn cmd_get_device_enrollment<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let trust_domain = req_str(params, "identityTrustDomain")?;
    let user_id = req_str(params, "userId")?;
    let mut storage = HostStoragePort::new(host);
    let row = get_user_device_enrollment(&mut storage, trust_domain, user_id)
        .map_err(|e| ("repo_error", e.to_string()))?;
    // Return only public enrollment metadata; never expose private/secret keys over JSON.
    let encoded = row.map(|e| {
        json!({
            "identityTrustDomain": e.identity_trust_domain,
            "userId": e.user_id,
            "status": e.status.as_str(),
            "deviceId": e.device_id,
            "signingPublicKey": e.signing_public_key,
            "encapsulationPublicKey": e.encapsulation_public_key,
            "chainVersion": e.chain_version,
            "chainStateHash": e.chain_state_hash,
            "updatedAt": e.updated_at,
        })
    });
    Ok(json!({ "enrollment": encoded }))
}
