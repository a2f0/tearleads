//! Sync-pause administration, local intent / sync-notice inspection, security
//! incident recording/listing, and device enrollment query commands for
//! `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_pending_personal_org_rotation,
    get_user_device_enrollment,
};
#[cfg(test)]
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::incidents::{
    SecurityIncidentRecord, SecurityIncidentWrite, append_security_incident,
};
#[cfg(test)]
use tearleads_client::repos::intents::{LocalIntentHold, list_local_sync_notices};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, list_all_local_intents,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::org_ops::{read_org_sync_pause_state, write_org_sync_pause_change};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::seed::deterministic::derive_contacts_system_slot_v2;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;

#[cfg(test)]
use crate::commands::{opt_limit, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) struct RecordSecurityIncidentCoreInput {
    pub(crate) code: String,
    pub(crate) operation: String,
    pub(crate) object_kind: String,
    pub(crate) object_id: Option<String>,
    pub(crate) organization_id: Option<String>,
    pub(crate) trust_domain: Option<String>,
    pub(crate) evidence_hashes: StringMap<String>,
    pub(crate) detected_at: Option<String>,
    pub(crate) last_detected_at: Option<String>,
    pub(crate) occurrence_count: i64,
}

pub(crate) struct DeviceEnrollmentCore {
    pub(crate) record: UserDeviceEnrollment,
    pub(crate) key_epoch_count: usize,
    /// Whether a key rotation of this install still has to be followed up.
    pub(crate) key_rotation_marked: bool,
    pub(crate) contacts_system_slot_v2: Option<String>,
}

#[cfg(test)]
pub(crate) fn cmd_list_org_sync_pauses<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let pauses = read_org_sync_pause_state(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let paused_ids: Vec<&str> = pauses.paused.iter().map(String::as_str).collect();
    let resume_resets: serde_json::Map<String, Value> = pauses
        .resume_resets
        .into_iter()
        .map(|(k, v)| (k, Value::String(v)))
        .collect();
    Ok(json!({ "pausedOrganizationIds": paused_ids, "resumeResets": resume_resets }))
}

pub(crate) fn set_org_sync_pause_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    org_id: &str,
    paused: bool,
    resume_nonce: Option<&str>,
) -> Result<usize, (&'static str, String)> {
    let nonce = if let Some(n) = resume_nonce {
        n.to_owned()
    } else {
        let mut rand_bytes = [0_u8; 16];
        host.fill_random(&mut rand_bytes)
            .map_err(crate::cmd_errors::rng_err)?;
        format!("resume-{}", hex_lower(&rand_bytes))
    };
    let mut storage = HostStoragePort::new(host);
    let current = run_in_savepoint(&mut storage, "engine_org_sync_pause", |tx| {
        let mut current = read_org_sync_pause_state(tx)?;
        let was_paused = current.paused.contains(org_id);
        let mut newly_paused = Vec::new();
        let mut newly_resumed = Vec::new();
        if paused {
            current.paused.insert(org_id.to_owned());
            if !was_paused {
                newly_paused.push(org_id.to_owned());
            }
            current.resume_resets = StringMap::from_pairs(
                current
                    .resume_resets
                    .into_iter()
                    .filter(|(k, _)| k != org_id),
            );
        } else {
            current.paused.remove(org_id);
            if was_paused {
                newly_resumed.push((org_id.to_owned(), nonce.clone()));
                current.resume_resets.insert(org_id.to_owned(), nonce);
            }
        }
        write_org_sync_pause_change(tx, &current.paused, &newly_paused, &newly_resumed)?;
        Ok(current)
    })
    .map_err(crate::cmd_errors::repo_err)?;

    if let Some(ref mut sync) = state.sync {
        sync.engine
            .load_organization_pauses(current.paused.clone(), current.resume_resets.clone());
        let _ = sync.sync_shared_org_rotation_memberships(host.now_ms(), &current.paused);
        if paused {
            let _ = sync.pending_org_read_model_syncs.remove(org_id);
            sync.checks.org_policy_warm.clear_org(org_id);
        } else {
            let _ = sync.clear_adoption_retry_backoff();
            let mut rng = crate::host_bridge::HostRng::new(host);
            sync.enqueue_durable_pending_syncs(&mut storage, &mut rng, false);
            sync.engine.request_container_crawl(None);
            sync.engine.request_local_intents_replay();
            sync.schedule_active_org_policy_warm(org_id);
        }
    }
    Ok(current.paused.len())
}

#[cfg(test)]
pub(crate) fn cmd_set_org_sync_pause<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let org_id = req_str(params, "organizationId")?;
    let paused = params
        .get("paused")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            (
                "invalid_params",
                "missing required boolean field 'paused'".to_owned(),
            )
        })?;
    let paused_count =
        set_org_sync_pause_core(host, state, org_id, paused, opt_str(params, "resumeNonce")?)?;
    Ok(json!({ "organizationId": org_id, "paused": paused, "pausedCount": paused_count }))
}

pub(crate) fn list_local_intents_core<H: EngineHostCallbacks>(
    host: &H,
    lane_raw: Option<&str>,
    status_raw: Option<&str>,
    limit: usize,
) -> Result<Vec<LocalIntentRecord>, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    match (lane_raw, status_raw) {
        (Some(l), Some(s)) => {
            let lane = LocalIntentLane::parse(l)
                .ok_or_else(|| ("invalid_params", format!("unsupported intent lane '{l}'")))?;
            let status = LocalIntentSyncStatus::parse(s)
                .ok_or_else(|| ("invalid_params", format!("unsupported intent status '{s}'")))?;
            list_local_intents_by_lane_status_bounded(&mut storage, lane, status, limit)
                .map_err(crate::cmd_errors::repo_err)
        }
        (None, None) => {
            list_all_local_intents(&mut storage, limit).map_err(crate::cmd_errors::repo_err)
        }
        _ => Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "specify both 'lane' and 'status', or neither",
        )),
    }
}

#[cfg(test)]
pub(crate) fn cmd_list_local_intents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let rows = list_local_intents_core(
        host,
        opt_str(params, "lane")?,
        opt_str(params, "status")?,
        opt_limit(params, "limit", 200, 1000)?,
    )?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let (hold_kind, hold_since) = match r.hold {
                LocalIntentHold::None => (None, None),
                LocalIntentHold::Held { kind, since } => (Some(kind), Some(since)),
            };
            json!({
                "id": r.id, "lane": r.lane.as_str(), "intentType": r.intent_type,
                "subjectId": r.subject_id, "localId": r.local_id,
                "targetContainerId": r.target_container_id,
                "sourceContainerId": r.source_container_id,
                "syncStatus": r.sync_status.as_str(), "holdKind": hold_kind,
                "holdSince": hold_since, "failureCode": r.failure_code,
                "lastError": r.last_error, "createdAt": r.created_at, "updatedAt": r.updated_at,
            })
        })
        .collect();
    Ok(json!({ "intents": items }))
}

#[cfg(test)]
pub(crate) fn cmd_list_local_sync_notices<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let notices = list_local_sync_notices(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let items: Vec<Value> = notices
        .into_iter()
        .map(|n| {
            json!({
                "id": n.id, "kind": n.kind, "organizationId": n.organization_id,
                "objectId": n.object_id, "refusalCode": n.refusal_code,
                "message": n.message, "createdAt": n.created_at,
            })
        })
        .collect();
    Ok(json!({ "notices": items }))
}

#[cfg(test)]
fn encode_security_incident(i: &SecurityIncidentRecord) -> Value {
    json!({
        "id": i.id, "trustDomain": i.trust_domain, "code": i.code,
        "operation": i.operation, "objectKind": i.object_kind,
        "objectId": i.object_id, "organizationId": i.organization_id,
        "evidenceHashesJson": i.evidence_hashes_json, "detectedAt": i.detected_at,
        "lastDetectedAt": i.last_detected_at, "occurrenceCount": i.occurrence_count,
    })
}

#[cfg(test)]
pub(crate) fn cmd_list_security_incidents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let limit = opt_limit(params, "limit", 100, 1000)?;
    let mut storage = HostStoragePort::new(host);
    let incidents =
        list_security_incidents(&mut storage, limit).map_err(crate::cmd_errors::repo_err)?;
    let items: Vec<Value> = incidents.iter().map(encode_security_incident).collect();
    Ok(json!({ "incidents": items }))
}

pub(crate) fn record_security_incident_core<H: EngineHostCallbacks>(
    host: &H,
    input: RecordSecurityIncidentCoreInput,
) -> Result<Option<SecurityIncidentRecord>, (&'static str, String)> {
    let now_iso = format_epoch_ms_iso(host.now_ms());
    let detected_at = input.detected_at.unwrap_or(now_iso);
    let last_detected_at = input
        .last_detected_at
        .unwrap_or_else(|| detected_at.clone());
    let mut storage = HostStoragePort::new(host);
    append_security_incident(
        &mut storage,
        &SecurityIncidentWrite {
            trust_domain: input.trust_domain,
            code: input.code,
            operation: input.operation,
            object_kind: input.object_kind,
            object_id: input.object_id,
            organization_id: input.organization_id,
            evidence_hashes: input.evidence_hashes,
            detected_at,
            last_detected_at,
            occurrence_count: input.occurrence_count,
        },
    )
    .map_err(|e| match e {
        tearleads_client::repos::RepoError::InvalidInput(msg) => ("invalid_params", msg),
        other => ("repo_error", other.to_string()),
    })
}

#[cfg(test)]
pub(crate) fn cmd_record_security_incident<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let mut evidence_hashes = StringMap::new();
    if let Some(raw_hashes) = params.get("evidenceHashes")
        && !raw_hashes.is_null()
    {
        let obj = raw_hashes.as_object().ok_or_else(|| {
            (
                "invalid_params",
                "optional field 'evidenceHashes' must be an object".to_owned(),
            )
        })?;
        for (k, v) in obj {
            let val = v.as_str().ok_or_else(|| {
                (
                    "invalid_params",
                    format!("evidenceHashes['{k}'] must be a string"),
                )
            })?;
            evidence_hashes.insert(k.clone(), val.to_owned());
        }
    }
    let occurrence_count = match params.get("occurrenceCount") {
        None | Some(Value::Null) => 1_i64,
        Some(raw) => raw.as_i64().ok_or_else(|| {
            (
                "invalid_params",
                "optional field 'occurrenceCount' must be a positive integer".to_owned(),
            )
        })?,
    };
    let persisted = record_security_incident_core(
        host,
        RecordSecurityIncidentCoreInput {
            code: req_str(params, "code")?.to_owned(),
            operation: req_str(params, "operation")?.to_owned(),
            object_kind: req_str(params, "objectKind")?.to_owned(),
            object_id: opt_str(params, "objectId")?.map(str::to_owned),
            organization_id: opt_str(params, "organizationId")?.map(str::to_owned),
            trust_domain: opt_str(params, "trustDomain")?.map(str::to_owned),
            evidence_hashes,
            detected_at: opt_str(params, "detectedAt")?.map(str::to_owned),
            last_detected_at: opt_str(params, "lastDetectedAt")?.map(str::to_owned),
            occurrence_count,
        },
    )?;
    Ok(json!({ "incident": persisted.as_ref().map(encode_security_incident) }))
}

pub(crate) fn get_device_enrollment_core<H: EngineHostCallbacks>(
    host: &H,
    trust_domain: &str,
    user_id: &str,
) -> Result<Option<DeviceEnrollmentCore>, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let row = get_user_device_enrollment(&mut storage, trust_domain, user_id)
        .map_err(crate::cmd_errors::repo_err)?;
    // An empty `user_id` finds whoever is enrolled here, so the marker goes by the row.
    let key_rotation_marked = match &row {
        Some(found) => {
            get_pending_personal_org_rotation(&mut storage, trust_domain, &found.user_id)
                .map_err(crate::cmd_errors::repo_err)?
                .is_some()
        }
        None => false,
    };
    Ok(row.map(|record| {
        let (key_epoch_count, contacts_system_slot_v2) = if record.status
            == DeviceEnrollmentStatus::Enrolled
        {
            let secrets = decode_key_epoch_secrets(&record.key_epoch_secrets).unwrap_or_default();
            let slot_v2 = secrets.first().and_then(|epoch1| {
                let pair = derive_user_encryption_key_pair(epoch1).ok()?;
                derive_contacts_system_slot_v2(&pair.secret_key).ok()
            });
            (secrets.len(), slot_v2)
        } else {
            (0, None)
        };
        DeviceEnrollmentCore {
            record,
            key_epoch_count,
            key_rotation_marked,
            contacts_system_slot_v2,
        }
    }))
}

#[cfg(test)]
pub(crate) fn cmd_get_device_enrollment<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let trust_domain = req_str(params, "identityTrustDomain")?;
    let user_id = params
        .get("userId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let encoded = get_device_enrollment_core(host, trust_domain, user_id)?.map(|c| {
        let e = c.record;
        json!({
            "identityTrustDomain": e.identity_trust_domain, "userId": e.user_id,
            "status": e.status.as_str(), "deviceId": e.device_id,
            "signingPublicKey": e.signing_public_key,
            "encapsulationPublicKey": e.encapsulation_public_key,
            "chainVersion": e.chain_version, "chainStateHash": e.chain_state_hash,
            "keyEpochCount": c.key_epoch_count,
            "keyRotationMarked": c.key_rotation_marked,
            "contactsSystemSlotV2": c.contacts_system_slot_v2, "updatedAt": e.updated_at,
        })
    });
    Ok(json!({ "enrollment": encoded }))
}
