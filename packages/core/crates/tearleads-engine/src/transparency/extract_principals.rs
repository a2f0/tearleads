//! Auth, user device-state, and principal-policy leaf extractors backing [`super::extract`].

use serde_json::Value;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::transparency::{
    PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyLeafKind, UserDeviceStateHeadLeaf,
    VerifiedEnvelopeLeafIndex,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, compute_user_device_state_hash_from_value, opt_str,
    push_device_state_leaf_from_state, push_policy_evidence_leaves, push_principal_policy_leaf,
    push_root_identity_pop_leaf, req_str, req_u64, resolve_prev_hash, shape_refusal,
};
use super::extract_containers::{collect_req_prev_manifest_hashes, push_container_manifest_head};
use super::route::{TransparencyRouteKind, path_segment};
use super::types::TransparencyLogScope;
use crate::sync::SyncError;

fn push_full_principal_state_or_lineage(
    out: &mut ExtractedObligation,
    state: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let principal_type = req_str(state, "principalType")?;
    let org_id = if principal_type == "organization" {
        Some(req_str(state, "principalId")?)
    } else {
        state
            .get("externalAuthority")
            .filter(|ext| opt_str(ext, "principalType") == Some("organization"))
            .and_then(|ext| opt_str(ext, "principalId"))
    };
    if let Some(org_id) = org_id {
        push_principal_policy_leaf(out, org_id, state, leaf_index)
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

fn push_container_mutation_entries(
    out: &mut ExtractedObligation,
    org_id: &str,
    policy_result: &Value,
    req_body: Option<&Value>,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let Some(muts) = policy_result
        .get("containerMutations")
        .and_then(Value::as_array)
    else {
        return Ok(());
    };
    if muts.is_empty() {
        return Ok(());
    }
    let req_prev = collect_req_prev_manifest_hashes(req_body, "containerMutations");
    for m in muts {
        let mh = m
            .get("manifestHead")
            .and_then(|head| opt_str(head, "manifestHash"));
        let cid = opt_str(m, "containerId");
        let fallback_prev = mh
            .and_then(|h| req_prev.get(h))
            .or_else(|| cid.and_then(|id| req_prev.get(id)))
            .map(String::as_str);
        push_container_manifest_head(out, m, Some(org_id), fallback_prev, leaf_index)?;
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_auth_or_principal(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    path_and_query: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::AuthUserIdentity
        | TransparencyRouteKind::AuthDeviceStateChain
        | TransparencyRouteKind::AuthDeviceStateCommit
        | TransparencyRouteKind::AuthDeviceStateKeys => {
            extract_auth_route(out, route, req_body, resp_body, leaf_index)
        }
        _ => extract_principal_or_org_route(
            out,
            route,
            path_and_query,
            req_body,
            resp_body,
            leaf_index,
        ),
    }
}

fn extract_auth_route(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::AuthUserIdentity => {
            let pop = resp_body
                .get("rootIdentityPop")
                .ok_or_else(|| shape_refusal("user-identity response missing rootIdentityPop"))?;
            push_root_identity_pop_leaf(out, pop)?;
        }
        TransparencyRouteKind::AuthDeviceStateChain => {
            let mut covered_hashes = std::collections::BTreeSet::new();
            if let Some(links) = resp_body.get("links").and_then(Value::as_array) {
                for link in links {
                    let state = link
                        .get("state")
                        .ok_or_else(|| shape_refusal("device-states link missing state"))?;
                    let state_hash = compute_user_device_state_hash_from_value(state)?;
                    push_device_state_leaf_from_state(out, state, &state_hash)?;
                    let _ = covered_hashes.insert(state_hash);
                }
            }
            if let Some(head) = resp_body.get("head").filter(|v| v.is_object()) {
                let state_hash = req_str(head, "stateHash")?;
                if !covered_hashes.contains(state_hash) {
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
                    leaf_index,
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

fn push_org_policy_section(
    out: &mut ExtractedObligation,
    org_id: &str,
    resp_body: &Value,
    req_body: Option<&Value>,
    field: &str,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    if let Some(pol) = resp_body.get(field).filter(|v| v.is_object()) {
        if let Some(head) = pol.get("head") {
            push_principal_policy_leaf(out, org_id, head, leaf_index)?;
        }
        push_container_mutation_entries(
            out,
            org_id,
            pol,
            req_body.and_then(|r| r.get(field)),
            leaf_index,
        )?;
    }
    Ok(())
}

fn extract_org_policy_history(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let org_id = req_str(resp_body, "organizationId")?;
    let ev = resp_body.get("evidence").filter(|v| v.is_object());
    let has_org_head = ev
        .and_then(|e| e.get("organization"))
        .and_then(|o| o.get("head"))
        .is_some_and(|h| !h.is_null());
    if let Some(ev) = ev {
        // Group heads in `evidence.groups` are bound inside the signed
        // organization directory payloads and proved via `GET /principals/history`.
        push_policy_evidence_leaves(out, org_id, ev, false, leaf_index)?;
    }
    if !has_org_head && let Some(sh) = opt_str(resp_body, "stateHash") {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
            object_kind: None,
            object_id: Some(org_id.to_owned()),
            organization_id: Some(org_id.to_owned()),
            lineage_hash: sh.to_owned(),
        });
    }
    Ok(())
}

fn extract_principal_or_org_route(
    out: &mut ExtractedObligation,
    route: TransparencyRouteKind,
    path_and_query: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    match route {
        TransparencyRouteKind::PrincipalPolicy => {
            if resp_body.get("unchanged").and_then(Value::as_bool) == Some(true) {
                let head = resp_body
                    .get("head")
                    .ok_or_else(|| shape_refusal("unchanged policy response missing head"))?;
                if opt_str(head, "principalType") == Some("organization") {
                    push_principal_policy_leaf(
                        out,
                        req_str(head, "principalId")?,
                        head,
                        leaf_index,
                    )?;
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
                extract_policy_states(out, resp_body, leaf_index)?;
            }
        }
        TransparencyRouteKind::PrincipalHistory => {
            extract_policy_states(out, resp_body, leaf_index)?;
        }
        TransparencyRouteKind::PrincipalMemberEnvelopes => {
            let ptype = path_segment(path_and_query, 1);
            let pid = path_segment(path_and_query, 2).map(str::to_owned);
            let org_id = (ptype == Some("organization"))
                .then(|| pid.clone())
                .flatten();
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
                object_kind: None,
                object_id: pid,
                organization_id: org_id,
                lineage_hash: req_str(resp_body, "stateHash")?.to_owned(),
            });
        }
        TransparencyRouteKind::OrgPolicyHistory => {
            extract_org_policy_history(out, resp_body, leaf_index)?;
        }
        TransparencyRouteKind::OrgGroupPolicyCommit => {
            let org_id = path_segment(path_and_query, 1)
                .ok_or_else(|| shape_refusal("policy-commit path missing organizationId"))?;
            for field in ["organizationPolicy", "groupPolicy", "memberPolicy"] {
                push_org_policy_section(out, org_id, resp_body, req_body, field, leaf_index)?;
            }
        }
        TransparencyRouteKind::OrgGroupCreate => {
            let org_id = path_segment(path_and_query, 1)
                .ok_or_else(|| shape_refusal("group create path missing organizationId"))?;
            push_org_policy_section(
                out,
                org_id,
                resp_body,
                req_body,
                "organizationPolicy",
                leaf_index,
            )?;
            push_group_create_summary_leaf(out, org_id, resp_body, leaf_index)?;
        }
        TransparencyRouteKind::OrgGroupDelete => {
            let org_id = req_str(resp_body, "organizationId")?;
            push_org_policy_section(
                out,
                org_id,
                resp_body,
                req_body,
                "organizationPolicy",
                leaf_index,
            )?;
        }
        _ => {}
    }
    Ok(())
}

#[inline(never)]
fn push_group_create_summary_leaf(
    out: &mut ExtractedObligation,
    org_id: &str,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let group = resp_body
        .get("group")
        .filter(|v| v.is_object())
        .ok_or_else(|| shape_refusal("group create response missing group"))?;
    let group_id = req_str(group, "groupId")?.to_owned();
    let cur = group
        .get("currentState")
        .filter(|v| v.is_object())
        .ok_or_else(|| shape_refusal("group create response missing group.currentState"))?;
    let version = req_u64(cur, "version")?;
    let state_hash = req_str(cur, "stateHash")?.to_owned();
    let prev_hash = resolve_prev_hash(
        TransparencyLeafKind::PrincipalPolicyHead,
        opt_str(cur, "prevStateHash"),
        version == 1,
        &state_hash,
        leaf_index,
    )?;
    let _ = out.push_leaf(TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: org_id.to_owned(),
            principal_type: ManagedPrincipalKind::Group,
            principal_id: group_id,
            policy_version: version,
            prev_hash,
            key_epoch: req_u64(cur, "keyEpoch")?,
            state_hash,
            key_fingerprint: req_str(cur, "keyFingerprint")?.to_owned(),
        },
    ))?;
    Ok(())
}

fn extract_policy_states(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    if let Some(cur) = resp_body.get("currentState").filter(|v| v.is_object()) {
        push_full_principal_state_or_lineage(out, cur, leaf_index)?;
    }
    if let Some(prevs) = resp_body.get("previousStates").and_then(Value::as_array) {
        for entry in prevs {
            if let Some(st) = entry.get("state").filter(|v| v.is_object()) {
                push_full_principal_state_or_lineage(out, st, leaf_index)?;
            }
        }
    }
    Ok(())
}
