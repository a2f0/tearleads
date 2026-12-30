//! Container route leaf extractors backing [`super::extract`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, PurgeProofLeaf, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind, VerifiedEnvelopeLeafIndex,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, compute_access_event_hash_from_value, opt_str,
    push_dek_bundle_leaf, push_manifest_bundle_leaf, push_policy_evidence_leaves, req_str, req_u64,
    resolve_prev_hash, shape_refusal,
};
use super::route::path_segment;
use crate::sync::SyncError;

pub(super) fn push_batch_bundles_and_policies(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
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
            push_policy_evidence_leaves(out, org_id, evidence, true, leaf_index)?;
        }
    }
    Ok(())
}

pub(super) fn extract_container_writer_projections(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    push_batch_bundles_and_policies(out, resp_body, leaf_index)?;
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        for item in results {
            if let Some(sb) = item
                .get("metadataDocument")
                .and_then(|m| m.get("contentKeyBundle"))
                .and_then(|c| c.get("signedBundle"))
            {
                let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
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
    let organization_id = req_str(deletion, "organizationId")?.to_owned();
    let prev_hash = deletion
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| shape_refusal("container deletion missing non-empty path"))?
        .to_owned();
    let event = deletion
        .get("event")
        .filter(|v| v.is_object())
        .ok_or_else(|| shape_refusal("container deletion missing event"))?;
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

pub(super) fn extract_container_create_with_metadata(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    if let Some(container) = resp_body.get("container") {
        push_container_manifest_head(out, container, None, None, leaf_index)?;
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
            let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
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

pub(super) fn collect_req_prev_manifest_hashes(
    req_body: Option<&Value>,
    array_field: &str,
) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Some(items) = req_body
        .and_then(|r| r.get(array_field))
        .and_then(Value::as_array)
    else {
        return map;
    };
    for item in items {
        if let Some(prev) = item
            .get("event")
            .and_then(|e| opt_str(e, "previousManifestHash"))
        {
            if let Some(mh) = opt_str(item, "expectedManifestHash") {
                let _ = map.insert(mh.to_owned(), prev.to_owned());
            }
            if let Some(cid) = opt_str(item, "containerId")
                .or_else(|| item.get("event").and_then(|e| opt_str(e, "containerId")))
                .or_else(|| item.get("event").and_then(|e| opt_str(e, "objectId")))
            {
                let _ = map.entry(cid.to_owned()).or_insert_with(|| prev.to_owned());
            }
        }
    }
    map
}

pub(super) fn push_container_manifest_head(
    out: &mut ExtractedObligation,
    container_resp: &Value,
    default_org_id: Option<&str>,
    explicit_prev: Option<&str>,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let head = container_resp
        .get("manifestHead")
        .filter(|v| v.is_object())
        .ok_or_else(|| shape_refusal("container response missing manifestHead"))?;
    let object_id = req_str(container_resp, "containerId")?.to_owned();
    let organization_id = opt_str(container_resp, "organizationId")
        .or(default_org_id)
        .ok_or_else(|| shape_refusal("container response missing organizationId"))?
        .to_owned();
    let epoch = req_u64(head, "epoch")?;
    let manifest_hash = req_str(head, "manifestHash")?.to_owned();
    let prev_hint = opt_str(head, "previousManifestHash").or(explicit_prev);
    let prev_hash = resolve_prev_hash(
        TransparencyLeafKind::AccessManifestHead,
        prev_hint,
        epoch == 1,
        &manifest_hash,
        leaf_index,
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
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let prev = req_body
        .and_then(|r| r.get("event"))
        .and_then(|e| opt_str(e, "previousManifestHash"));
    push_container_manifest_head(out, resp_body, None, prev, leaf_index)?;
    if let Some(rekeys) = resp_body.get("containerRekeys").and_then(Value::as_array) {
        let resp_org = opt_str(resp_body, "organizationId");
        let req_prev = collect_req_prev_manifest_hashes(req_body, "containerRekeys");
        for rekey in rekeys {
            let mh = rekey
                .get("manifestHead")
                .and_then(|m| opt_str(m, "manifestHash"));
            let cid = opt_str(rekey, "containerId");
            let fallback_prev = mh
                .and_then(|h| req_prev.get(h))
                .or_else(|| cid.and_then(|id| req_prev.get(id)))
                .map(String::as_str);
            push_container_manifest_head(out, rekey, resp_org, fallback_prev, leaf_index)?;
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
) -> Result<(), SyncError> {
    let container_id = path_segment(path_and_query, 1).map(str::to_owned);
    let epochs = resp_body
        .get("epochs")
        .and_then(Value::as_array)
        .ok_or_else(|| shape_refusal("kek-log response missing epochs"))?;
    for epoch in epochs {
        let mh = req_str(epoch, "accessManifestHash")?;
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
    Ok(())
}
