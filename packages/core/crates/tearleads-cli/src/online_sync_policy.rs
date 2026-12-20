//! Wire JSON parsing helpers for cached and fetched principal policy snapshots
//! used by [`crate::online_sync_orgs`] and `tearleads seed --roster`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope,
    PrincipalProjectionEntry,
};

pub(crate) fn extract_member_envelopes_array(val: Option<&Value>) -> Option<&Vec<Value>> {
    val.and_then(|v| {
        v.as_array()
            .or_else(|| v.get("envelopes").and_then(Value::as_array))
    })
}

pub(crate) fn json_field_str(obj: &Value, field: &str) -> String {
    obj.get(field)
        .map_or_else(|| "null".to_owned(), Value::to_string)
}

pub(crate) fn json_array_field_str(obj: &Value, field: &str) -> String {
    obj.get(field)
        .filter(|v| v.is_array())
        .map_or_else(|| "[]".to_owned(), Value::to_string)
}

pub(crate) fn json_member_envelopes_str(obj: &Value) -> String {
    extract_member_envelopes_array(obj.get("currentMemberEnvelopes")).map_or_else(
        || "[]".to_owned(),
        |arr| Value::Array(arr.clone()).to_string(),
    )
}

pub(crate) fn parse_policy_snapshot(
    state: &Value,
    state_hash: &str,
    payload: Option<&Value>,
    projection: Option<&Value>,
    grants: Option<&Value>,
    member_envelopes: Option<&Value>,
) -> Option<CurrentPrincipalPolicySnapshot> {
    let head = PrincipalHeadRef::from_json(&json!({
        "principalType": state.get("principalType").cloned().unwrap_or(Value::Null),
        "principalId": state.get("principalId").cloned().unwrap_or(Value::Null),
        "version": state.get("version").cloned().unwrap_or(Value::Null),
        "keyEpoch": state.get("keyEpoch").cloned().unwrap_or(Value::Null),
        "stateHash": state_hash,
        "keyFingerprint": state.get("keyFingerprint").cloned().unwrap_or(Value::Null),
    }))
    .ok()?;
    let encapsulation_public_key = state
        .get("encapsulationPublicKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let payload_ciphertext = payload
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let projection_entries = projection
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|m| {
                    Some(PrincipalProjectionEntry {
                        user_id: m.get("userId")?.as_str()?.to_owned(),
                        role: m.get("role")?.as_str()?.to_owned(),
                        identity_bundle_fingerprint: m
                            .get("identityBundleFingerprint")?
                            .as_str()?
                            .to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let grant_entries = grants
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|g| {
                    Some(PrincipalGrantEntry {
                        container_id: g.get("containerId")?.as_str()?.to_owned(),
                        access_level: g.get("accessLevel")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let env_entries = extract_member_envelopes_array(member_envelopes)
        .map(|items| {
            items
                .iter()
                .filter_map(|e| {
                    Some(PrincipalMemberEnvelope {
                        user_id: e.get("userId")?.as_str()?.to_owned(),
                        user_device_state_hash: e.get("userDeviceStateHash")?.as_str()?.to_owned(),
                        user_key_epoch: e.get("userKeyEpoch")?.as_u64()?,
                        member_key_fingerprint: e.get("memberKeyFingerprint")?.as_str()?.to_owned(),
                        kem_cipher_text: e.get("kemCipherText")?.as_str()?.to_owned(),
                        wrapped_key: e.get("wrappedKey")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(CurrentPrincipalPolicySnapshot {
        head,
        encapsulation_public_key,
        payload_ciphertext,
        projection: projection_entries,
        grants: grant_entries,
        member_envelopes: env_entries,
    })
}

/// Collects `(signerUserId, signerDeviceId)` pairs referenced by a policy
/// bundle's `currentState` and `previousStates`.
#[must_use]
pub(crate) fn collect_policy_bundle_signer_refs(bundle: &Value) -> BTreeSet<(String, String)> {
    let mut signer_refs = BTreeSet::new();
    let mut collect_state = |state: &Value| {
        if let Some(uid) = state
            .get("signerUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let did = state
                .get("signerDeviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = signer_refs.insert((uid.to_owned(), did.to_owned()));
        }
    };
    if let Some(cur) = bundle.get("currentState") {
        collect_state(cur);
    }
    if let Some(prevs) = bundle.get("previousStates").and_then(Value::as_array) {
        for prev in prevs {
            if let Some(st) = prev.get("state") {
                collect_state(st);
            }
        }
    }
    signer_refs
}
