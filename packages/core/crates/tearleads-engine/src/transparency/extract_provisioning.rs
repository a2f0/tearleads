//! Organization and user registration provisioning leaf extractors backing [`super::extract`].

use serde_json::Value;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::principal::PrincipalState;
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind, VerifiedEnvelopeLeafIndex,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, compute_user_device_state_hash_from_value, opt_str,
    proof_refusal, push_dek_bundle_leaf, push_device_state_leaf_from_state,
    push_root_identity_pop_leaf, req_str, req_u64, shape_refusal,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower};

#[inline(never)]
pub(super) fn extract_provisioning(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    include_user_reg: bool,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    out.requires_envelope = true;
    let req = req_body.ok_or_else(|| shape_refusal("provisioning request missing request body"))?;
    if include_user_reg {
        let pop = req
            .get("rootIdentityPop")
            .ok_or_else(|| shape_refusal("auth register request missing rootIdentityPop"))?;
        push_root_identity_pop_leaf(out, pop)?;
        let state = req
            .get("initialUserDeviceState")
            .and_then(|d| d.get("link"))
            .and_then(|l| l.get("state"))
            .ok_or_else(|| {
                shape_refusal("auth register request missing initialUserDeviceState.link.state")
            })?;
        let sh = compute_user_device_state_hash_from_value(state)?;
        push_device_state_leaf_from_state(out, state, &sh)?;
    }
    let org_id = opt_str(resp_body, "organizationId")
        .or_else(|| resp_body.get("organization").and_then(|o| opt_str(o, "id")))
        .or_else(|| opt_str(req, "organizationId"))
        .ok_or_else(|| shape_refusal("provisioning response missing organizationId"))?;
    let req_org_id = opt_str(req, "organizationId");
    let req_root_id = opt_str(req, "rootContainerId");
    let resp_root_id = opt_str(resp_body, "rootContainerId");
    let adopted_replacement = !include_user_reg
        && (req_org_id.is_some_and(|r| r != org_id)
            || req_root_id
                .zip(resp_root_id)
                .is_some_and(|(req_r, resp_r)| req_r != resp_r));
    if adopted_replacement {
        push_adopted_replacement_obligations(out, req, resp_body, org_id, resp_root_id)?;
        return push_provisioning_response_manifests(out, resp_body, org_id);
    }
    push_provisioning_genesis_policies(out, req, org_id)?;
    push_provisioning_response_manifests(out, resp_body, org_id)?;
    push_provisioning_req_deks(out, req, resp_body, leaf_index)
}

#[inline(never)]
fn push_adopted_replacement_obligations(
    out: &mut ExtractedObligation,
    req: &Value,
    resp_body: &Value,
    org_id: &str,
    resp_root_id: Option<&str>,
) -> Result<(), SyncError> {
    if opt_str(req, "replacesOrganizationId").is_none() {
        return Err(shape_refusal(
            "provisioning response returned different organization without replacesOrganizationId",
        ));
    }
    let auth = resp_body
        .get("replacementAuthorization")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            shape_refusal("adopted replacement response missing replacementAuthorization")
        })?;
    if req_str(auth, "organizationId")? != org_id {
        return Err(shape_refusal(
            "replacementAuthorization.organizationId disagrees with response organizationId",
        ));
    }
    let auth_root_id = req_str(auth, "rootContainerId")?;
    if resp_root_id.is_some_and(|rcid| rcid != auth_root_id) {
        return Err(shape_refusal(
            "replacementAuthorization.rootContainerId disagrees with response rootContainerId",
        ));
    }
    let auth_root_mh = req_str(auth, "rootManifestHash")?;
    if let Some(resp_root_mh) = opt_str(resp_body, "rootMetadataAccessStateHash")
        && resp_root_mh != auth_root_mh
    {
        return Err(shape_refusal(
            "replacementAuthorization.rootManifestHash disagrees with rootMetadataAccessStateHash",
        ));
    }
    for (pid, state_hash) in [
        (org_id, req_str(auth, "organizationStateHash")?),
        (
            req_str(auth, "adminGroupId")?,
            req_str(auth, "adminGroupStateHash")?,
        ),
        (
            req_str(auth, "memberGroupId")?,
            req_str(auth, "memberGroupStateHash")?,
        ),
    ] {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
            object_kind: None,
            object_id: Some(pid.to_owned()),
            organization_id: Some(org_id.to_owned()),
            lineage_hash: state_hash.to_owned(),
        });
    }
    if opt_str(resp_body, "rootMetadataAccessStateHash").is_none() {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::AccessManifestHead,
            object_kind: Some(TransparencyManifestObjectKind::Container),
            object_id: Some(auth_root_id.to_owned()),
            organization_id: Some(org_id.to_owned()),
            lineage_hash: auth_root_mh.to_owned(),
        });
    }
    Ok(())
}

fn push_provisioning_response_manifests(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    org_id: &str,
) -> Result<(), SyncError> {
    if let Some(root_hash) = opt_str(resp_body, "rootMetadataAccessStateHash") {
        let root_cid = opt_str(resp_body, "rootContainerId");
        let root_epoch = resp_body
            .get("rootMetadataAccessEpoch")
            .and_then(Value::as_u64);
        if let (Some(cid), Some(1)) = (root_cid, root_epoch) {
            let _ = out.push_leaf(TransparencyLeaf::AccessManifestHead(
                AccessManifestHeadLeaf {
                    object_kind: TransparencyManifestObjectKind::Container,
                    object_id: cid.to_owned(),
                    organization_id: org_id.to_owned(),
                    epoch: 1,
                    prev_hash: None,
                    manifest_hash: root_hash.to_owned(),
                },
            ))?;
        } else {
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::AccessManifestHead,
                object_kind: Some(TransparencyManifestObjectKind::Container),
                object_id: root_cid.map(str::to_owned),
                organization_id: Some(org_id.to_owned()),
                lineage_hash: root_hash.to_owned(),
            });
        }
    }
    for container_key in ["organizationMetadataContainer", "rosterProfileContainer"] {
        if let Some(entry) = resp_body.get(container_key).filter(|v| v.is_object()) {
            push_provisioned_container_entry(out, Some(org_id), entry);
        }
    }
    if let Some(sys) = resp_body.get("systemContainers").and_then(Value::as_array) {
        for entry in sys {
            push_provisioned_container_entry(out, Some(org_id), entry);
        }
    }
    for doc_key in [
        "rootMetadataDocument",
        "organizationProfileDocument",
        "rosterProfileDocument",
    ] {
        if let Some(doc) = resp_body.get(doc_key).filter(|v| v.is_object())
            && let Some(mh) = opt_str(doc, "manifestHash")
        {
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::AccessManifestHead,
                object_kind: Some(TransparencyManifestObjectKind::Document),
                object_id: opt_str(doc, "id").map(str::to_owned),
                organization_id: Some(org_id.to_owned()),
                lineage_hash: mh.to_owned(),
            });
        }
    }
    Ok(())
}

fn push_provisioned_container_entry(
    out: &mut ExtractedObligation,
    org_id: Option<&str>,
    entry: &Value,
) {
    if let Some(container) = entry.get("container")
        && let Some(mh) = container
            .get("manifestHead")
            .and_then(|m| opt_str(m, "manifestHash"))
    {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::AccessManifestHead,
            object_kind: Some(TransparencyManifestObjectKind::Container),
            object_id: opt_str(container, "containerId").map(str::to_owned),
            organization_id: opt_str(container, "organizationId")
                .or(org_id)
                .map(str::to_owned),
            lineage_hash: mh.to_owned(),
        });
    }
    if let Some(doc) = entry.get("metadataDocument")
        && let Some(mh) = opt_str(doc, "manifestHash")
    {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::AccessManifestHead,
            object_kind: Some(TransparencyManifestObjectKind::Document),
            object_id: opt_str(doc, "id").map(str::to_owned),
            organization_id: org_id.map(str::to_owned),
            lineage_hash: mh.to_owned(),
        });
    }
}

fn push_genesis_provisioning_policy_leaf(
    out: &mut ExtractedObligation,
    org_id: &str,
    expected_type: ManagedPrincipalKind,
    state: &Value,
) -> Result<(), SyncError> {
    let actual_type = match req_str(state, "principalType")? {
        "organization" => ManagedPrincipalKind::Organization,
        "group" => ManagedPrincipalKind::Group,
        _ => {
            return Err(shape_refusal(
                "invalid principalType in provisioning policy",
            ));
        }
    };
    if actual_type != expected_type || req_u64(state, "version")? != 1 {
        return Err(shape_refusal(
            "provisioning genesis policy type/version mismatch",
        ));
    }
    if opt_str(state, "prevStateHash").is_some() {
        return Err(shape_refusal(
            "provisioning genesis policy must have null prevStateHash",
        ));
    }
    let art = artifact_from_json(state)?;
    let state_hash = read_artifact(Some(&art), "principalState", |val| {
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(
            &PrincipalState::normalize(val)?.hash(),
        ))
    })
    .map_err(|err| shape_refusal(&err.to_string()))?
    .map_err(proof_refusal)?;
    if let Some(claimed) = opt_str(state, "stateHash")
        && claimed != state_hash
    {
        return Err(shape_refusal(
            "provisioning policy stateHash disagrees with canonical hash",
        ));
    }
    let _ = out.push_leaf(TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: org_id.to_owned(),
            principal_type: actual_type,
            principal_id: req_str(state, "principalId")?.to_owned(),
            policy_version: 1,
            prev_hash: None,
            key_epoch: req_u64(state, "keyEpoch")?,
            state_hash,
            key_fingerprint: req_str(state, "keyFingerprint")?.to_owned(),
        },
    ))?;
    Ok(())
}

fn push_provisioning_genesis_policies(
    out: &mut ExtractedObligation,
    req: &Value,
    org_id: &str,
) -> Result<(), SyncError> {
    let org_state = req
        .get("initialOrganizationPolicy")
        .and_then(|p| p.get("state"))
        .ok_or_else(|| {
            shape_refusal("provisioning request missing initialOrganizationPolicy.state")
        })?;
    push_genesis_provisioning_policy_leaf(
        out,
        org_id,
        ManagedPrincipalKind::Organization,
        org_state,
    )?;
    for field in ["initialAdminGroup", "initialMemberGroup"] {
        let group_state = req
            .get(field)
            .and_then(|g| g.get("initialGroupPolicy"))
            .and_then(|p| p.get("state"))
            .ok_or_else(|| {
                shape_refusal("provisioning request missing initial group policy state")
            })?;
        push_genesis_provisioning_policy_leaf(
            out,
            org_id,
            ManagedPrincipalKind::Group,
            group_state,
        )?;
    }
    Ok(())
}

fn push_provisioning_req_deks(
    out: &mut ExtractedObligation,
    req: &Value,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    for key in [
        "initialRootMetadataDocument",
        "initialOrganizationProfileDocument",
        "initialRosterProfileDocument",
    ] {
        if let Some(sb) = req
            .get(key)
            .and_then(|d| d.get("contentKeyBundle"))
            .and_then(|c| c.get("signedBundle"))
        {
            let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
        }
    }
    let push_ctr_dek = |out: &mut ExtractedObligation, entry: &Value| -> Result<(), SyncError> {
        let sb = entry
            .get("metadataDocument")
            .and_then(|m| m.get("contentKeyBundle"))
            .and_then(|c| c.get("signedBundle"))
            .ok_or_else(|| {
                shape_refusal(
                    "provisioning container missing metadataDocument.contentKeyBundle.signedBundle",
                )
            })?;
        let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
        Ok(())
    };
    for (req_key, resp_key) in [
        (
            "initialOrganizationMetadataContainer",
            "organizationMetadataContainer",
        ),
        ("initialRosterProfileContainer", "rosterProfileContainer"),
    ] {
        if let Some(entry) = req.get(req_key).filter(|v| v.is_object()) {
            push_ctr_dek(out, entry)?;
        } else if resp_body
            .get(resp_key)
            .and_then(|c| c.get("metadataDocument"))
            .is_some_and(Value::is_object)
        {
            return Err(shape_refusal(
                "provisioning request missing container metadata DEK for response",
            ));
        }
    }
    if let Some(items) = req.get("initialSystemContainers").and_then(Value::as_array) {
        for entry in items {
            push_ctr_dek(out, entry)?;
        }
    } else if resp_body
        .get("systemContainers")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter()
                .any(|c| c.get("metadataDocument").is_some_and(Value::is_object))
        })
    {
        return Err(shape_refusal(
            "provisioning request missing initialSystemContainers DEK for response",
        ));
    }
    Ok(())
}
