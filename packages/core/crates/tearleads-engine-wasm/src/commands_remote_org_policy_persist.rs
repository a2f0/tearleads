//! Local persistence of committed group principal policy bundles into
//! `principal_policy_bundles` and monotonic policy checkpoints.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_engine::admin::granted_folders::record_folders_without_new_key;

struct CommittedGroupPolicyFields<'a> {
    pid: &'a str,
    version: u64,
    version_i64: i64,
    state_hash: &'a str,
    ciphertext: &'a str,
    projection: &'a Value,
    grants: Value,
    member_envelopes: Value,
    current_state: Value,
}

fn extract_committed_group_policy_fields<'a>(
    req_pol: &'a Value,
    resp_pol: &'a Value,
    now_iso: &str,
) -> Option<CommittedGroupPolicyFields<'a>> {
    let state_val = req_pol.get("state")?;
    if state_val.get("principalType").and_then(Value::as_str) != Some("group") {
        return None;
    }
    let pid = state_val.get("principalId").and_then(Value::as_str)?;
    let version = state_val.get("version").and_then(Value::as_u64)?;
    let _ = state_val.get("keyEpoch").and_then(Value::as_u64)?;
    let version_i64 = i64::try_from(version).ok()?;
    let state_hash = resp_pol
        .get("head")
        .and_then(|h| h.get("stateHash"))
        .and_then(Value::as_str)
        .or_else(|| {
            resp_pol
                .get("currentState")
                .and_then(|s| s.get("stateHash"))
                .and_then(Value::as_str)
        })
        .or_else(|| resp_pol.get("stateHash").and_then(Value::as_str))?;
    let ciphertext = req_pol
        .get("encryptedPayload")
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)?;
    let projection = req_pol.get("projection")?;
    let grants = req_pol
        .get("grants")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let member_envelopes = req_pol
        .get("memberEnvelopes")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));

    let mut current_state = state_val.clone();
    if let Some(obj) = current_state.as_object_mut() {
        obj.insert("stateHash".to_owned(), Value::String(state_hash.to_owned()));
        if !obj.contains_key("createdAt") {
            let created = obj
                .get("signedAt")
                .and_then(Value::as_str)
                .unwrap_or(now_iso)
                .to_owned();
            obj.insert("createdAt".to_owned(), Value::String(created));
        }
    }

    Some(CommittedGroupPolicyFields {
        pid,
        version,
        version_i64,
        state_hash,
        ciphertext,
        projection,
        grants,
        member_envelopes,
        current_state,
    })
}

fn load_previous_policy_states<S: StoragePort + ?Sized>(
    storage: &mut S,
    pid: &str,
    version: u64,
) -> Option<Vec<Value>> {
    let mut previous_states = Vec::new();
    if version <= 1 {
        return Some(previous_states);
    }
    let prev_stored = get_current_principal_policy_bundle(storage, "group", pid).ok()??;
    let prev_st = serde_json::from_str::<Value>(&prev_stored.current_state_json).ok()?;
    let prev_proj = serde_json::from_str::<Value>(&prev_stored.current_projection_json).ok()?;
    let prev_grants = serde_json::from_str::<Value>(&prev_stored.current_grants_json).ok()?;
    let prev_ver = prev_st.get("version").and_then(Value::as_u64).unwrap_or(0);
    if prev_ver + 1 != version {
        return None;
    }
    if prev_ver > 1 {
        let prior = serde_json::from_str::<Vec<Value>>(&prev_stored.previous_states_json).ok()?;
        if u64::try_from(prior.len()).unwrap_or(0) != prev_ver - 1 {
            return None;
        }
        previous_states.extend(prior);
    }
    previous_states.push(json!({
        "state": prev_st,
        "projection": prev_proj,
        "grants": prev_grants,
    }));
    Some(previous_states)
}

fn persist_single_committed_group_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    req_pol: &Value,
    resp_pol: &Value,
    now_iso: &str,
) -> Option<(String, String)> {
    let fields = extract_committed_group_policy_fields(req_pol, resp_pol, now_iso)?;
    let previous_states = load_previous_policy_states(storage, fields.pid, fields.version)?;
    let previous = previous_states.last();
    let previous_key_epoch = previous.and_then(|p| p.pointer("/state/keyEpoch")?.as_u64());

    let payload_val = json!({
        "principalType": "group",
        "principalId": fields.pid,
        "stateHash": fields.state_hash,
        "ciphertext": fields.ciphertext,
    });
    let (
        Ok(current_state_json),
        Ok(current_payload_json),
        Ok(current_projection_json),
        Ok(current_grants_json),
        Ok(current_member_envelopes_json),
        Ok(previous_states_json),
    ) = (
        serde_json::to_string(&fields.current_state),
        serde_json::to_string(&payload_val),
        serde_json::to_string(fields.projection),
        serde_json::to_string(&fields.grants),
        serde_json::to_string(&fields.member_envelopes),
        serde_json::to_string(&previous_states),
    )
    else {
        return None;
    };
    let _ = pin_principal_policy_owner(storage, "group", fields.pid, organization_id);
    let _ = advance_principal_policy_checkpoint(
        storage,
        "group",
        fields.pid,
        organization_id,
        fields.version_i64,
        fields.state_hash,
        now_iso,
    );
    let bundle = PrincipalPolicyBundle {
        principal_type: "group".to_owned(),
        principal_id: fields.pid.to_owned(),
        state_hash: fields.state_hash.to_owned(),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json,
        current_payload_json,
        current_projection_json,
        current_grants_json,
        current_member_envelopes_json,
        previous_states_json,
        updated_at: now_iso.to_owned(),
    };
    save_current_principal_policy_bundle(
        storage,
        &bundle,
        fields.version_i64,
        None,
        Some((fields.version_i64, fields.state_hash)),
        &[],
    )
    .ok()?;
    // The commit stands, whether or not its notice can be stored.
    let _ = record_folders_without_new_key(
        storage,
        organization_id,
        req_pol,
        previous_key_epoch,
        now_iso,
    );
    Some((bundle.principal_id, bundle.state_hash))
}

/// Persists locally authored and server-acknowledged `initialGroupPolicy`,
/// `memberPolicy`, and `groupPolicy` bundles into `principal_policy_bundles`
/// so immediate follow-up operations reuse the verified head without re-fetching.
/// Returns the group ID and state hash of each one it stored.
pub(crate) fn persist_committed_group_policy_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    request: &Value,
    response: &Value,
    now_iso: &str,
) -> Vec<(String, String)> {
    let mut stored = Vec::new();
    for (req_key, resp_key) in [
        ("memberPolicy", "memberPolicy"),
        ("groupPolicy", "groupPolicy"),
        ("initialGroupPolicy", "group"),
    ] {
        if let (Some(req_pol), Some(resp_pol)) = (request.get(req_key), response.get(resp_key)) {
            stored.extend(persist_single_committed_group_policy(
                storage,
                organization_id,
                req_pol,
                resp_pol,
                now_iso,
            ));
        }
    }
    stored
}
