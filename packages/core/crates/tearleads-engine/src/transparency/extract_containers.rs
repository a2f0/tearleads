//! Provisioning and container route leaf extractors backing [`super::extract`].

use serde_json::Value;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, PurgeProofLeaf, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind, TransparencyProofEnvelope,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, compute_access_event_hash_from_value, opt_str,
    push_dek_bundle_leaf, push_device_state_leaf_from_state, push_manifest_bundle_leaf,
    push_policy_evidence_leaves, push_root_identity_pop_leaf, req_str, req_u64, resolve_prev_hash,
    shape_refusal,
};
use super::route::path_segment;
use crate::sync::SyncError;

pub(super) fn push_batch_bundles_and_policies(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(bundles) = resp_body.get("bundles").and_then(Value::as_object) {
        for (manifest_hash, bundle) in bundles {
            push_manifest_bundle_leaf(out, bundle, Some(manifest_hash))?;
        }
    }
    if let Some(by_org) = resp_body
        .get("policyEvidenceByOrganization")
        .and_then(Value::as_object)
    {
        for (org_id, evidence) in by_org {
            push_policy_evidence_leaves(out, org_id, evidence, envelope)?;
        }
    }
    Ok(())
}

pub(super) fn extract_provisioning(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    include_user_reg: bool,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    out.requires_envelope = true;
    if include_user_reg && let Some(req) = req_body {
        if let Some(pop) = req.get("rootIdentityPop") {
            push_root_identity_pop_leaf(out, pop)?;
        }
        if let Some(state) = req
            .get("initialUserDeviceState")
            .and_then(|d| d.get("link"))
            .and_then(|l| l.get("state"))
            && let Some(sh) = opt_str(state, "stateHash")
        {
            push_device_state_leaf_from_state(out, state, sh)?;
        }
    }
    let org_id = resp_body
        .get("organization")
        .and_then(|o| opt_str(o, "id"))
        .or_else(|| opt_str(resp_body, "organizationId"));
    if let Some(root_hash) = opt_str(resp_body, "rootMetadataAccessStateHash") {
        out.push_compact(CompactLeafObligation {
            leaf_kind: TransparencyLeafKind::PrincipalPolicyHead,
            object_kind: None,
            object_id: org_id.map(str::to_owned),
            organization_id: org_id.map(str::to_owned),
            lineage_hash: root_hash.to_owned(),
        });
    }
    for container_key in ["organizationMetadataContainer", "rosterProfileContainer"] {
        if let Some(entry) = resp_body.get(container_key).filter(|v| v.is_object()) {
            push_provisioned_container_entry(out, org_id, entry);
        }
    }
    if let Some(sys) = resp_body.get("systemContainers").and_then(Value::as_array) {
        for entry in sys {
            push_provisioned_container_entry(out, org_id, entry);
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
                organization_id: org_id.map(str::to_owned),
                lineage_hash: mh.to_owned(),
            });
        }
    }
    if let Some(req) = req_body {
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
                let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
            }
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

pub(super) fn extract_container_writer_projections(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    push_batch_bundles_and_policies(out, resp_body, envelope)?;
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        for item in results {
            if let Some(sb) = item
                .get("metadataDocument")
                .and_then(|m| m.get("contentKeyBundle"))
                .and_then(|c| c.get("signedBundle"))
            {
                let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
            }
            if let Some(del) = item.get("deletion").filter(|v| v.is_object()) {
                push_container_deletion_purge_leaf(out, item, del)?;
            }
        }
    }
    Ok(())
}

fn push_container_deletion_purge_leaf(
    out: &mut ExtractedObligation,
    item: &Value,
    deletion: &Value,
) -> Result<(), SyncError> {
    let container_id = req_str(item, "containerId")?.to_owned();
    let terminal = deletion
        .get("terminalManifest")
        .or_else(|| deletion.get("containerManifest"))
        .ok_or_else(|| shape_refusal("container deletion missing terminalManifest"))?;
    let prev_hash = req_str(terminal, "manifestHash")?.to_owned();
    let organization_id = terminal
        .get("state")
        .and_then(|s| opt_str(s, "organizationId"))
        .or_else(|| {
            deletion
                .get("deleteEvent")
                .and_then(|d| d.get("event"))
                .and_then(|e| opt_str(e, "organizationId"))
        })
        .ok_or_else(|| shape_refusal("container deletion missing organizationId"))?
        .to_owned();
    let event_hash = deletion
        .get("deleteEvent")
        .and_then(|d| opt_str(d, "eventHash"))
        .or_else(|| opt_str(deletion, "eventHash"))
        .ok_or_else(|| shape_refusal("container deletion missing eventHash"))?
        .to_owned();
    let _ = out.push_leaf(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: container_id,
        organization_id,
        prev_hash,
        event_hash,
        source_container_id: None,
    }))?;
    Ok(())
}

pub(super) fn extract_container_create_with_metadata(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(container) = resp_body.get("container") {
        push_container_manifest_head(out, container, None, envelope)?;
    }
    if let Some(meta) = resp_body.get("metadataDocument") {
        let doc_id = req_str(meta, "id")?.to_owned();
        let mh = req_str(meta, "manifestHash")?.to_owned();
        if let Some(sb) = req_body
            .and_then(|r| r.get("metadataDocument"))
            .and_then(|m| m.get("contentKeyBundle"))
            .and_then(|c| c.get("signedBundle"))
        {
            let org_id = req_str(sb, "organizationId")?.to_owned();
            let _ = out.push_leaf(TransparencyLeaf::AccessManifestHead(
                AccessManifestHeadLeaf {
                    object_kind: TransparencyManifestObjectKind::Document,
                    object_id: doc_id,
                    organization_id: org_id,
                    epoch: 1,
                    prev_hash: None,
                    manifest_hash: mh,
                },
            ))?;
            let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
        } else {
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::AccessManifestHead,
                object_kind: Some(TransparencyManifestObjectKind::Document),
                object_id: Some(doc_id),
                organization_id: resp_body
                    .get("container")
                    .and_then(|c| opt_str(c, "organizationId"))
                    .map(str::to_owned),
                lineage_hash: mh,
            });
        }
    }
    Ok(())
}

fn push_container_manifest_head(
    out: &mut ExtractedObligation,
    container_resp: &Value,
    explicit_prev: Option<&str>,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let head = container_resp
        .get("manifestHead")
        .ok_or_else(|| shape_refusal("container response missing manifestHead"))?;
    let object_id = req_str(container_resp, "containerId")?.to_owned();
    let organization_id = req_str(container_resp, "organizationId")?.to_owned();
    let epoch = req_u64(head, "epoch")?;
    let manifest_hash = req_str(head, "manifestHash")?.to_owned();
    let prev_hash = resolve_prev_hash(
        TransparencyLeafKind::AccessManifestHead,
        explicit_prev,
        epoch == 1,
        &manifest_hash,
        envelope,
    )?;
    let _ = out.push_leaf(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id,
            organization_id,
            epoch,
            prev_hash,
            manifest_hash,
        },
    ))?;
    Ok(())
}

pub(super) fn extract_container_mutation(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let prev = req_body
        .and_then(|r| r.get("event"))
        .and_then(|e| opt_str(e, "previousManifestHash"));
    push_container_manifest_head(out, resp_body, prev, envelope)?;
    if let Some(rekeys) = resp_body.get("containerRekeys").and_then(Value::as_array) {
        let resp_org = opt_str(resp_body, "organizationId");
        for rekey in rekeys {
            if let Some(mh) = rekey
                .get("manifestHead")
                .and_then(|m| opt_str(m, "manifestHash"))
            {
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::AccessManifestHead,
                    object_kind: Some(TransparencyManifestObjectKind::Container),
                    object_id: opt_str(rekey, "containerId").map(str::to_owned),
                    organization_id: opt_str(rekey, "organizationId")
                        .or(resp_org)
                        .map(str::to_owned),
                    lineage_hash: mh.to_owned(),
                });
            }
        }
    }
    Ok(())
}

pub(super) fn extract_container_delete(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Result<(), SyncError> {
    let container_id = req_str(resp_body, "containerId")?.to_owned();
    let event = req_body
        .and_then(|r| r.get("event"))
        .ok_or_else(|| shape_refusal("container delete request missing event"))?;
    let organization_id = req_str(event, "organizationId")?.to_owned();
    let prev_hash = req_str(event, "previousManifestHash")?.to_owned();
    let event_hash = compute_access_event_hash_from_value(event)?;
    let _ = out.push_leaf(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: container_id,
        organization_id,
        prev_hash,
        event_hash,
        source_container_id: None,
    }))?;
    Ok(())
}

pub(super) fn extract_container_kek_log(
    out: &mut ExtractedObligation,
    path_and_query: &str,
    resp_body: &Value,
) {
    let container_id = path_segment(path_and_query, 1).map(str::to_owned);
    if let Some(epochs) = resp_body.get("epochs").and_then(Value::as_array) {
        for epoch in epochs {
            if let Some(mh) = opt_str(epoch, "accessManifestHash") {
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::AccessManifestHead,
                    object_kind: Some(TransparencyManifestObjectKind::Container),
                    object_id: opt_str(epoch, "containerId")
                        .map(str::to_owned)
                        .or_else(|| container_id.clone()),
                    organization_id: None,
                    lineage_hash: mh.to_owned(),
                });
            }
        }
    }
}
