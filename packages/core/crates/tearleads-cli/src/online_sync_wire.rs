//! Shared JSON wire extraction and ML-KEM-1024 envelope decoding helpers for
//! [`crate::online_sync`].

use serde_json::{Value, json};
use tearleads_core::envelope::dek::WrappedDekRef;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope,
    PrincipalProjectionEntry,
};
use tearleads_engine::sync::SyncError;

/// Decoded ML-KEM-1024 recipient envelope bytes ready for `unwrap_dek`.
pub(crate) struct DecodedEnv {
    fp: String,
    kem: Vec<u8>,
    wrapped: Vec<u8>,
}

impl DecodedEnv {
    /// Borrows this decoded envelope as a [`WrappedDekRef`].
    pub(crate) fn as_ref(&self) -> WrappedDekRef<'_> {
        WrappedDekRef {
            key_fingerprint: &self.fp,
            kem_ciphertext: &self.kem,
            wrapped_key: &self.wrapped,
        }
    }
}

/// Extracts base64-decoded ML-KEM-1024 recipient envelopes from wire JSON.
pub(crate) fn decode_envelope_refs(envs: &[Value], fp_field: &str) -> Vec<DecodedEnv> {
    let mut out = Vec::with_capacity(envs.len());
    for env in envs {
        let (Some(fp), Some(kem_b64), Some(wrapped_b64)) = (
            env.get(fp_field).and_then(Value::as_str),
            env.get("kemCipherText").and_then(Value::as_str),
            env.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        if let (Some(kem), Some(wrapped)) = (
            decode_canonical_base64(kem_b64),
            decode_canonical_base64(wrapped_b64),
        ) {
            out.push(DecodedEnv {
                fp: fp.to_owned(),
                kem,
                wrapped,
            });
        }
    }
    out
}

/// Extracts a required non-empty string field from a wire JSON object.
pub(crate) fn req_str<'a>(obj: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

/// Extracts a required positive `u32` integer field from a wire JSON object.
pub(crate) fn req_u32(obj: &Value, field: &str, label: &str) -> Result<u32, SyncError> {
    let raw = obj
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))?;
    u32::try_from(raw).map_err(|_| SyncError::Protocol(format!("{label} {field} exceeds u32")))
}

/// Compact `{ manifestHash, state }` predecessor reference for manifest verification.
pub(crate) fn manifest_ref_obj(bundle: &Value) -> Value {
    json!({
        "manifestHash": bundle.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": bundle.get("state").cloned().unwrap_or(Value::Null),
    })
}

/// Container path entry `{ manifestHash, state, principals }` for verification crossing.
pub(crate) fn manifest_path_entry(bundle: &Value) -> Value {
    let principals = bundle
        .pointer("/state/referencedPrincipalHeads")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    json!({
        "manifestHash": bundle.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": bundle.get("state").cloned().unwrap_or(Value::Null),
        "principals": principals,
    })
}

/// Extracts a member-envelopes array from either a bare `[...]` JSON array
/// (live API) or `{ "envelopes": [...] }` (cached / wrapper shape).
pub(crate) fn extract_member_envelopes_array(val: Option<&Value>) -> Option<&Vec<Value>> {
    val.and_then(|v| {
        v.as_array()
            .or_else(|| v.get("envelopes").and_then(Value::as_array))
    })
}

pub(crate) fn policy_head_json(state: &Value, state_hash_override: Option<&str>) -> Value {
    let state_hash = state_hash_override
        .map(|h| Value::String(h.to_owned()))
        .or_else(|| state.get("stateHash").cloned())
        .unwrap_or(Value::Null);
    json!({
        "principalType": state.get("principalType").cloned().unwrap_or(Value::Null),
        "principalId": state.get("principalId").cloned().unwrap_or(Value::Null),
        "version": state.get("version").cloned().unwrap_or(Value::Null),
        "keyEpoch": state.get("keyEpoch").cloned().unwrap_or(Value::Null),
        "stateHash": state_hash,
        "keyFingerprint": state.get("keyFingerprint").cloned().unwrap_or(Value::Null),
    })
}

fn projection_member_ids(projection: &Value) -> Value {
    Value::Array(
        projection
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|m| m.get("userId").and_then(Value::as_str))
                    .map(|uid| Value::String(uid.to_owned()))
                    .collect()
            })
            .unwrap_or_default(),
    )
}

pub(crate) fn build_policy_directory_entry(
    state: &Value,
    state_hash: &str,
    projection: &Value,
    previous_states: Option<&Value>,
) -> Value {
    let history: Vec<Value> = previous_states
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let st = item.get("state")?;
                    let prev_hash = item.get("stateHash").and_then(Value::as_str);
                    Some(json!({
                        "head": policy_head_json(st, prev_hash),
                        "members": projection_member_ids(
                            item.get("projection").unwrap_or(&Value::Null),
                        ),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "current": policy_head_json(state, Some(state_hash)),
        "currentMembers": projection_member_ids(projection),
        "history": history,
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
    let head = PrincipalHeadRef::from_json(&policy_head_json(state, Some(state_hash))).ok()?;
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
    let projection_entries: Vec<PrincipalProjectionEntry> = projection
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
    let grant_entries: Vec<PrincipalGrantEntry> = grants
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
    let env_entries: Vec<PrincipalMemberEnvelope> =
        extract_member_envelopes_array(member_envelopes)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|e| {
                        Some(PrincipalMemberEnvelope {
                            user_id: e.get("userId")?.as_str()?.to_owned(),
                            user_device_state_hash: e
                                .get("userDeviceStateHash")?
                                .as_str()?
                                .to_owned(),
                            user_key_epoch: e.get("userKeyEpoch")?.as_u64()?,
                            member_key_fingerprint: e
                                .get("memberKeyFingerprint")?
                                .as_str()?
                                .to_owned(),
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
