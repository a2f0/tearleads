//! Wire JSON parsing helpers for cached and fetched principal policy snapshots
//! used by [`crate::online_sync_orgs`] and `tearleads seed --roster`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, OrganizationAuthorityDescriptor, PrincipalGrantEntry,
    PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    parse_organization_authority_descriptor,
};
use tearleads_engine::sync::OrganizationAdmins;

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;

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

/// Orders an organization descriptor's group heads so its reserved `Admins`
/// group is always verified first before any group that may cite `Admins` as
/// `externalAuthority`.
#[must_use]
pub(crate) fn ordered_org_group_ids(desc: &OrganizationAuthorityDescriptor) -> Vec<String> {
    let mut ids = Vec::with_capacity(desc.group_heads.len());
    if desc
        .group_heads
        .iter()
        .any(|h| h.principal_id == desc.admin_group_id)
    {
        ids.push(desc.admin_group_id.clone());
    }
    for head in &desc.group_heads {
        if head.principal_id != desc.admin_group_id {
            ids.push(head.principal_id.clone());
        }
    }
    ids
}

/// Builds verified [`OrganizationAdmins`] authority for verifying a non-admin
/// group policy bundle inside `organization_id` when the session has already
/// verified both the organization policy and its `Admins` group policy.
pub(crate) fn verified_org_admins_for_group(
    session: &CliSyncSession,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
) -> Result<Option<OrganizationAdmins>, CliError> {
    if principal_type != "group" {
        return Ok(None);
    }
    let Some(org_bundle) = session
        .verified_policy_bundles
        .get(&("organization".to_owned(), organization_id.to_owned()))
    else {
        return Ok(None);
    };
    let Some(payload_ct) = org_bundle
        .pointer("/currentPayload/ciphertext")
        .and_then(Value::as_str)
    else {
        return Ok(None);
    };
    let Ok(descriptor) = parse_organization_authority_descriptor(payload_ct) else {
        return Ok(None);
    };
    if principal_id == descriptor.admin_group_id {
        return Ok(None);
    }
    let Some(admins_bundle) = session
        .verified_policy_bundles
        .get(&("group".to_owned(), descriptor.admin_group_id))
    else {
        return Ok(None);
    };
    Ok(Some(OrganizationAdmins::from_verified_bundles(
        organization_id,
        org_bundle,
        admins_bundle,
    )?))
}

/// Rebuilds a verified wire-shaped policy bundle JSON object from a cached
/// [`tearleads_client::repos::principal_policy::PrincipalPolicyBundle`] row.
#[must_use]
pub(crate) fn cached_bundle_to_json(
    cached: &tearleads_client::repos::principal_policy::PrincipalPolicyBundle,
) -> Option<Value> {
    let mut state_val = serde_json::from_str::<Value>(&cached.current_state_json).ok()?;
    if let Some(obj) = state_val.as_object_mut()
        && !obj.contains_key("stateHash")
    {
        let _ = obj.insert(
            "stateHash".to_owned(),
            Value::String(cached.state_hash.clone()),
        );
    }
    Some(json!({
        "currentState": state_val,
        "currentPayload": serde_json::from_str::<Value>(&cached.current_payload_json).unwrap_or(Value::Null),
        "currentProjection": serde_json::from_str::<Value>(&cached.current_projection_json).unwrap_or_else(|_| json!([])),
        "currentGrants": serde_json::from_str::<Value>(&cached.current_grants_json).unwrap_or_else(|_| json!([])),
        "currentMemberEnvelopes": serde_json::from_str::<Value>(&cached.current_member_envelopes_json).unwrap_or_else(|_| json!([])),
        "previousStates": serde_json::from_str::<Value>(&cached.previous_states_json).unwrap_or_else(|_| json!([])),
    }))
}
