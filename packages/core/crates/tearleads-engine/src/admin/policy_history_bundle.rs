//! Cached principal policy history loader and current-bundle hash verification.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::keying::principal::{
    principal_member_envelopes_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};

use super::policy_history::{VerifiedPrincipalHistorySummary, principal_history_scope_id};
use super::policy_history_walk::parse_head_from_state;
use super::wire::{req_non_empty_str, req_obj, req_str};
use crate::sync::{SyncError, artifact_from_json, hex_lower};

fn load_cached_previous_authority_states(
    previous_states_json: &str,
    head_version: u64,
) -> Option<Vec<Value>> {
    let mut authority_states = Vec::new();
    if head_version <= 1 {
        return Some(authority_states);
    }
    let prev_arr = serde_json::from_str::<Vec<Value>>(previous_states_json).ok()?;
    if u64::try_from(prev_arr.len()).unwrap_or(0) != head_version - 1 {
        return None;
    }
    for entry in &prev_arr {
        let (Some(st), Some(proj)) = (entry.get("state"), entry.get("projection")) else {
            return None;
        };
        let prev_head = parse_head_from_state(st).ok()?;
        authority_states.push(json!({
            "head": prev_head.to_json(),
            "projection": proj,
        }));
    }
    Some(authority_states)
}

fn extract_projection_member_user_ids(current_projection: &Value) -> Vec<String> {
    current_projection
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("userId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

#[inline(never)]
pub(super) fn try_load_cached_principal_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    pinned_state_hash: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    let Some(stored) = get_current_principal_policy_bundle(storage, principal_type, principal_id)?
    else {
        return Ok(None);
    };
    if stored.state_hash != pinned_state_hash {
        return Ok(None);
    }
    let Ok(mut current_state) = serde_json::from_str::<Value>(&stored.current_state_json) else {
        return Ok(None);
    };
    if let Some(obj) = current_state.as_object_mut()
        && !obj.contains_key("createdAt")
    {
        let fallback = obj
            .get("signedAt")
            .and_then(Value::as_str)
            .unwrap_or(&stored.updated_at)
            .to_owned();
        obj.insert("createdAt".to_owned(), Value::String(fallback));
    }
    let Ok(head) = parse_head_from_state(&current_state) else {
        return Ok(None);
    };
    if head.version == 0 || head.state_hash != pinned_state_hash {
        return Ok(None);
    }
    let Ok(current_projection) = serde_json::from_str::<Value>(&stored.current_projection_json)
    else {
        return Ok(None);
    };
    let Ok(current_grants) = serde_json::from_str::<Value>(&stored.current_grants_json) else {
        return Ok(None);
    };
    let Ok(current_payload) = serde_json::from_str::<Value>(&stored.current_payload_json) else {
        return Ok(None);
    };
    let Ok(raw_envelopes) = serde_json::from_str::<Value>(&stored.current_member_envelopes_json)
    else {
        return Ok(None);
    };
    let Some(mut authority_states) =
        load_cached_previous_authority_states(&stored.previous_states_json, head.version)
    else {
        return Ok(None);
    };
    let current_member_envelopes = if raw_envelopes.is_array() {
        json!({
            "principalType": principal_type,
            "principalId": principal_id,
            "epoch": head.key_epoch,
            "stateHash": head.state_hash,
            "envelopes": raw_envelopes,
        })
    } else {
        raw_envelopes
    };
    let current_bundle = verify_and_build_current_bundle(
        &current_state,
        &current_projection,
        &current_grants,
        Some(&current_payload),
        Some(&current_member_envelopes),
    )?;
    let encapsulation_public_key = current_state
        .get("encapsulationPublicKey")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let member_user_ids = extract_projection_member_user_ids(&current_projection);
    authority_states.push(json!({
        "head": head.to_json(),
        "projection": current_projection,
    }));
    let tree_size = head.version;
    Ok(Some(VerifiedPrincipalHistorySummary {
        scope_id: principal_history_scope_id(principal_type, principal_id),
        head,
        encapsulation_public_key,
        member_user_ids,
        current_bundle,
        authority_states,
        index_root_hash: String::new(),
        tree_size,
        pages_fetched: 0,
    }))
}

pub(super) fn verify_and_build_current_bundle(
    current_state: &Value,
    current_projection: &Value,
    current_grants: &Value,
    current_payload: Option<&Value>,
    current_member_envelopes: Option<&Value>,
) -> Result<Option<Value>, SyncError> {
    let (Some(payload), Some(member_envelopes)) = (current_payload, current_member_envelopes)
    else {
        return Ok(None);
    };
    let ciphertext = req_str(
        req_obj(payload, "currentPayload")?,
        "ciphertext",
        "currentPayload",
    )?;
    let expected_payload_hash = req_non_empty_str(
        req_obj(current_state, "currentState")?,
        "payloadCiphertextHash",
        "currentState",
    )?;
    if hex_lower(&principal_state_payload_ciphertext_hash(&ciphertext)) != expected_payload_hash {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "currentPayload.ciphertext hash does not match signed currentState.payloadCiphertextHash",
        )));
    }
    let env_obj = req_obj(member_envelopes, "currentMemberEnvelopes")?;
    let envelopes = env_obj
        .get("envelopes")
        .filter(|v| v.is_array())
        .ok_or_else(|| SyncError::protocol("currentMemberEnvelopes missing envelopes array"))?;
    let env_art = artifact_from_json(envelopes)?;
    let env_root = hex_lower(&read_artifact(
        Some(&env_art),
        "memberEnvelopes",
        principal_member_envelopes_root,
    )??);
    let expected_env_root = req_non_empty_str(
        req_obj(current_state, "currentState")?,
        "memberEnvelopesRoot",
        "currentState",
    )?;
    if env_root != expected_env_root {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "currentMemberEnvelopes root does not match signed currentState.memberEnvelopesRoot",
        )));
    }
    Ok(Some(json!({
        "currentState": current_state,
        "currentProjection": current_projection,
        "currentGrants": current_grants,
        "currentPayload": payload,
        "currentMemberEnvelopes": member_envelopes,
    })))
}
