//! Auth, user device-state, and principal-policy leaf extractors backing [`super::extract`].

use serde_json::Value;
use tearleads_core::transparency::{
    TransparencyLeaf, TransparencyLeafKind, TransparencyManifestObjectKind,
    TransparencyProofEnvelope, UserDeviceStateHeadLeaf,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, opt_str, push_device_state_leaf_from_state,
    push_policy_evidence_leaves, push_principal_policy_leaf, push_root_identity_pop_leaf, req_str,
    req_u64, resolve_prev_hash, shape_refusal,
};
use super::route::{TransparencyRouteKind, path_segment};
use super::types::TransparencyLogScope;
use crate::sync::SyncError;

fn push_full_principal_state_or_lineage(
    out: &mut ExtractedObligation,
    state: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let principal_type = req_str(state, "principalType")?;
    let org_id = if principal_type == "organization" {
        Some(req_str(state, "principalId")?)
    } else {
        state
            .get("externalAuthority")
            .and_then(|ext| opt_str(ext, "principalId"))
    };
    if let Some(org_id) = org_id {
        push_principal_policy_leaf(out, org_id, state, envelope)
    } else {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
            object_kind: None,
            object_id: Some(req_str(state, "principalId")?.to_owned()),
            organization_id: None,
            lineage_hash: req_str(state, "stateHash")?.to_owned(),
        });
        Ok(())
    }
}

fn push_container_mutation_hashes(
    out: &mut ExtractedObligation,
    org_id: &str,
    policy_result: &Value,
) {
    if let Some(muts) = policy_result
        .get("containerMutations")
        .and_then(Value::as_array)
    {
        for m in muts {
            if let Some(hash) = opt_str(m, "manifestHash") {
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::AccessManifestHead,
                    object_kind: Some(TransparencyManifestObjectKind::Container),
                    object_id: opt_str(m, "containerId").map(str::to_owned),
                    organization_id: Some(org_id.to_owned()),
                    lineage_hash: hash.to_owned(),
                });
            }
        }
    }
}

pub(super) fn extract_auth_or_principal(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    path_and_query: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::AuthUserIdentity
        | TransparencyRouteKind::AuthDeviceStateChain
        | TransparencyRouteKind::AuthDeviceStateCommit
        | TransparencyRouteKind::AuthDeviceStateKeys => {
            extract_auth_route(out, route, req_body, resp_body, envelope)
        }
        _ => extract_principal_or_org_route(out, route, path_and_query, resp_body, envelope),
    }
}

fn extract_auth_route(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::AuthUserIdentity => {
            let pop = resp_body
                .get("rootIdentityPop")
                .ok_or_else(|| shape_refusal("user-identity response missing rootIdentityPop"))?;
            push_root_identity_pop_leaf(out, pop)?;
        }
        TransparencyRouteKind::AuthDeviceStateChain => {
            if let Some(links) = resp_body.get("links").and_then(Value::as_array) {
                for link in links {
                    if let Some(state) = link.get("state") {
                        let state_hash = req_str(state, "stateHash")?;
                        push_device_state_leaf_from_state(out, state, state_hash)?;
                    }
                }
            }
        }
        TransparencyRouteKind::AuthDeviceStateCommit => {
            let head = resp_body
                .get("head")
                .ok_or_else(|| shape_refusal("device-state commit response missing head"))?;
            let state_hash = req_str(head, "stateHash")?;
            if let Some(state) = req_body
                .and_then(|r| r.get("link"))
                .and_then(|l| l.get("state"))
            {
                push_device_state_leaf_from_state(out, state, state_hash)?;
            } else {
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::UserDeviceStateHead,
                    object_kind: None,
                    object_id: opt_str(head, "userId").map(str::to_owned),
                    organization_id: None,
                    lineage_hash: state_hash.to_owned(),
                });
                out.required_scopes.push(TransparencyLogScope::Global);
            }
        }
        TransparencyRouteKind::AuthDeviceStateKeys => {
            let head = resp_body
                .get("head")
                .ok_or_else(|| shape_refusal("device-state keys response missing head"))?;
            let state_hash = req_str(head, "stateHash")?;
            let version = req_u64(head, "version")?;
            if let Some(keyring) = resp_body.get("sealedUserKeyring").filter(|v| v.is_object()) {
                let prev_hash = resolve_prev_hash(
                    TransparencyLeafKind::UserDeviceStateHead,
                    None,
                    version == 1,
                    state_hash,
                    envelope,
                )?;
                let _ = out.push_leaf(TransparencyLeaf::UserDeviceStateHead(
                    UserDeviceStateHeadLeaf {
                        user_id: req_str(head, "userId")?.to_owned(),
                        device_state_version: version,
                        prev_hash,
                        state_hash: state_hash.to_owned(),
                        key_epoch: req_u64(keyring, "keyEpoch")?,
                        user_encryption_key_fingerprint: req_str(
                            keyring,
                            "userEncryptionKeyFingerprint",
                        )?
                        .to_owned(),
                    },
                ))?;
            } else {
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::UserDeviceStateHead,
                    object_kind: None,
                    object_id: opt_str(head, "userId").map(str::to_owned),
                    organization_id: None,
                    lineage_hash: state_hash.to_owned(),
                });
                out.required_scopes.push(TransparencyLogScope::Global);
            }
        }
        _ => {}
    }
    Ok(())
}

fn extract_principal_or_org_route(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    path_and_query: &str,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::PrincipalPolicy => {
            if resp_body.get("unchanged").and_then(Value::as_bool) == Some(true) {
                let head = resp_body
                    .get("head")
                    .ok_or_else(|| shape_refusal("unchanged policy response missing head"))?;
                if opt_str(head, "principalType") == Some("organization") {
                    push_principal_policy_leaf(out, req_str(head, "principalId")?, head, envelope)?;
                } else {
                    out.push_compact(CompactLeafObligation {
                        leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
                        object_kind: None,
                        object_id: opt_str(head, "principalId").map(str::to_owned),
                        organization_id: None,
                        lineage_hash: req_str(head, "stateHash")?.to_owned(),
                    });
                }
            } else {
                extract_policy_states(out, resp_body, envelope)?;
            }
        }
        TransparencyRouteKind::PrincipalHistory => {
            extract_policy_states(out, resp_body, envelope)?;
        }
        TransparencyRouteKind::PrincipalMemberEnvelopes => {
            let ptype = path_segment(path_and_query, 1);
            let pid = path_segment(path_and_query, 2).map(str::to_owned);
            let org_id = if ptype == Some("organization") {
                pid.clone()
            } else {
                None
            };
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
                object_kind: None,
                object_id: pid,
                organization_id: org_id,
                lineage_hash: req_str(resp_body, "stateHash")?.to_owned(),
            });
        }
        TransparencyRouteKind::OrgPolicyHistory => {
            let org_id = req_str(resp_body, "organizationId")?;
            if let Some(ev) = resp_body.get("evidence").filter(|v| v.is_object()) {
                push_policy_evidence_leaves(out, org_id, ev, envelope)?;
            }
        }
        TransparencyRouteKind::OrgGroupPolicyCommit => {
            let org_id = path_segment(path_and_query, 1)
                .ok_or_else(|| shape_refusal("policy-commit path missing organizationId"))?;
            for field in ["organizationPolicy", "groupPolicy", "memberPolicy"] {
                if let Some(pol) = resp_body.get(field).filter(|v| v.is_object()) {
                    if let Some(head) = pol.get("head") {
                        push_principal_policy_leaf(out, org_id, head, envelope)?;
                    }
                    push_container_mutation_hashes(out, org_id, pol);
                }
            }
        }
        TransparencyRouteKind::OrgGroupCreate => {
            let org_id = path_segment(path_and_query, 1)
                .ok_or_else(|| shape_refusal("group create path missing organizationId"))?;
            if let Some(pol) = resp_body
                .get("organizationPolicy")
                .filter(|v| v.is_object())
            {
                if let Some(head) = pol.get("head") {
                    push_principal_policy_leaf(out, org_id, head, envelope)?;
                }
                push_container_mutation_hashes(out, org_id, pol);
            }
            if let Some(cur) = resp_body
                .get("group")
                .and_then(|g| g.get("currentState"))
                .filter(|v| v.is_object())
            {
                push_principal_policy_leaf(out, org_id, cur, envelope)?;
            }
        }
        TransparencyRouteKind::OrgGroupDelete => {
            let org_id = req_str(resp_body, "organizationId")?;
            if let Some(pol) = resp_body
                .get("organizationPolicy")
                .filter(|v| v.is_object())
            {
                if let Some(head) = pol.get("head") {
                    push_principal_policy_leaf(out, org_id, head, envelope)?;
                }
                push_container_mutation_hashes(out, org_id, pol);
            }
        }
        _ => {}
    }
    Ok(())
}

fn extract_policy_states(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(cur) = resp_body.get("currentState").filter(|v| v.is_object()) {
        push_full_principal_state_or_lineage(out, cur, envelope)?;
    }
    if let Some(prevs) = resp_body.get("previousStates").and_then(Value::as_array) {
        for entry in prevs {
            if let Some(st) = entry.get("state").filter(|v| v.is_object()) {
                push_full_principal_state_or_lineage(out, st, envelope)?;
            }
        }
    }
    Ok(())
}
