//! Document and attachment route leaf extractors backing [`super::extract`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::transparency::{
    PurgeProofLeaf, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyManifestObjectKind, TransparencyProofEnvelope,
};

use super::extract::{
    AttachmentLeafInput, ExtractedObligation, compute_access_event_hash_from_value, opt_str,
    push_attachment_leaf, push_dek_bundle_leaf, push_manifest_bundle_leaf,
    push_policy_evidence_leaves, req_str, req_u64, shape_refusal,
};
use super::extract_containers::push_batch_bundles_and_policies;
use crate::sync::SyncError;

pub(super) fn extract_document_writer_projections(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    push_batch_bundles_and_policies(out, resp_body, envelope)?;
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        for item in results {
            if let Some(sb) = item
                .get("projection")
                .and_then(|p| p.get("contentKeyBundle"))
                .and_then(|c| c.get("signedBundle"))
            {
                let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
            }
        }
    }
    Ok(())
}

pub(super) fn extract_document_create_link(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    out.push_lineage_hash(req_str(resp_body, "manifestHash")?.to_owned());
    if let Some(sb) = req_body
        .and_then(|r| r.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
    }
    push_req_rekey_hashes(out, req_body);
    Ok(())
}

pub(super) fn extract_document_sync(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(sb) = req_body
        .and_then(|r| r.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
    }
    push_req_rekey_hashes(out, req_body);
    if let Some(bundles) = resp_body.get("contentKeyBundles").and_then(Value::as_array) {
        for bundle in bundles {
            if let Some(sb) = bundle.get("signedBundle") {
                let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
            }
        }
    }
    Ok(())
}

pub(super) fn extract_document_pulls(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        for item in results {
            if let Some(bundles) = item
                .get("sync")
                .and_then(|s| s.get("contentKeyBundles"))
                .and_then(Value::as_array)
            {
                for bundle in bundles {
                    if let Some(sb) = bundle.get("signedBundle") {
                        let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
                    }
                }
            }
        }
    }
    Ok(())
}

pub(super) fn extract_document_dek_log(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let Some(epochs) = resp_body.get("epochs").and_then(Value::as_array) else {
        return Ok(());
    };
    let mut bundle_hashes_by_epoch: BTreeMap<u64, String> = BTreeMap::new();
    for entry in epochs {
        let sb = entry
            .get("signedBundle")
            .ok_or_else(|| shape_refusal("dek-log epoch missing signedBundle"))?;
        let epoch_num = req_u64(sb, "contentKeyEpoch")?;
        let prev = epoch_num
            .checked_sub(1)
            .and_then(|prev_ep| bundle_hashes_by_epoch.get(&prev_ep))
            .map(String::as_str);
        let bh = push_dek_bundle_leaf(out, sb, prev, envelope)?;
        let _ = bundle_hashes_by_epoch.insert(epoch_num, bh);
        if let Some(mh) = opt_str(sb, "linkSetManifestHash") {
            out.push_lineage_hash(mh.to_owned());
        }
    }
    Ok(())
}

pub(super) fn extract_document_purge(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let doc_id = req_str(resp_body, "documentId")?.to_owned();
    let doc_manifest = resp_body
        .get("documentManifest")
        .ok_or_else(|| shape_refusal("document purge response missing documentManifest"))?;
    let prev_hash = req_str(doc_manifest, "manifestHash")?.to_owned();
    let purge_event = resp_body
        .get("purgeEvent")
        .ok_or_else(|| shape_refusal("document purge response missing purgeEvent"))?;
    let event_hash = req_str(purge_event, "eventHash")?.to_owned();
    let organization_id = purge_event
        .get("event")
        .and_then(|e| opt_str(e, "organizationId"))
        .ok_or_else(|| shape_refusal("document purgeEvent missing organizationId"))?
        .to_owned();
    let _ = out.push_leaf(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: doc_id,
        organization_id: organization_id.clone(),
        prev_hash,
        event_hash,
        source_container_id: None,
    }))?;
    push_manifest_bundle_leaf(out, doc_manifest, None)?;
    for arr_key in [
        "authorizingContainerPath",
        "documentManifestPredecessors",
        "documentContainerManifestHistory",
    ] {
        if let Some(items) = resp_body.get(arr_key).and_then(Value::as_array) {
            for b in items {
                push_manifest_bundle_leaf(out, b, None)?;
            }
        }
    }
    if let Some(paths) = resp_body
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
    {
        for path in paths {
            if let Some(items) = path.as_array() {
                for b in items {
                    push_manifest_bundle_leaf(out, b, None)?;
                }
            }
        }
    }
    if let Some(ev) = resp_body.get("policyEvidence").filter(|v| v.is_object()) {
        push_policy_evidence_leaves(out, &organization_id, ev, envelope)?;
    }
    Ok(())
}

pub(super) fn extract_attachment_bind(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let org_id = req_body
        .and_then(|r| r.get("event"))
        .and_then(|e| opt_str(e, "organizationId"))
        .ok_or_else(|| shape_refusal("attachment bind request missing event.organizationId"))?;
    push_attachment_leaf(
        out,
        &AttachmentLeafInput {
            organization_id: org_id,
            document_id: req_str(resp_body, "documentId")?,
            slot_id: req_str(resp_body, "slotId")?,
            blob_id: req_str(resp_body, "blobId")?,
            binding_id: req_str(resp_body, "bindingId")?,
            previous_binding_id: opt_str(resp_body, "previousBindingId"),
            event_type: TransparencyAttachmentEventType::Bind,
            event_hash: req_str(resp_body, "eventHash")?,
            document_manifest_hash: req_str(resp_body, "documentManifestHash")?,
        },
        envelope,
    )?;
    if let Some(sb) = req_body
        .and_then(|r| r.get("documentSync"))
        .and_then(|d| d.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, envelope)?;
    }
    push_req_rekey_hashes(out, req_body);
    Ok(())
}

pub(super) fn extract_attachment_detach(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let event = req_body
        .and_then(|r| r.get("event"))
        .ok_or_else(|| shape_refusal("attachment detach request missing event"))?;
    let org_id = req_str(event, "organizationId")?;
    let doc_manifest_hash = req_body
        .and_then(|r| r.get("body"))
        .and_then(|b| opt_str(b, "documentManifestHash"))
        .ok_or_else(|| shape_refusal("attachment detach request missing documentManifestHash"))?;
    let event_hash = compute_access_event_hash_from_value(event)?;
    push_attachment_leaf(
        out,
        &AttachmentLeafInput {
            organization_id: org_id,
            document_id: req_str(resp_body, "documentId")?,
            slot_id: req_str(resp_body, "slotId")?,
            blob_id: req_str(resp_body, "blobId")?,
            binding_id: req_str(resp_body, "bindingId")?,
            previous_binding_id: None,
            event_type: TransparencyAttachmentEventType::Detach,
            event_hash: &event_hash,
            document_manifest_hash: doc_manifest_hash,
        },
        envelope,
    )?;
    push_req_rekey_hashes(out, req_body);
    Ok(())
}

pub(super) fn extract_attachment_list(
    out: &mut ExtractedObligation,
    doc_id: &str,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let Some(attachments) = resp_body.get("attachments").and_then(Value::as_array) else {
        return Ok(());
    };
    for item in attachments {
        let org_id = item
            .get("blobKekTargets")
            .and_then(|t| opt_str(t, "organizationId"))
            .ok_or_else(|| shape_refusal("attachment list item missing organizationId"))?;
        let event_hash = item
            .get("bindingEvent")
            .and_then(|e| opt_str(e, "eventHash"))
            .ok_or_else(|| shape_refusal("attachment list item missing bindingEvent.eventHash"))?;
        push_attachment_leaf(
            out,
            &AttachmentLeafInput {
                organization_id: org_id,
                document_id: doc_id,
                slot_id: req_str(item, "slotId")?,
                blob_id: req_str(item, "blobId")?,
                binding_id: req_str(item, "bindingId")?,
                previous_binding_id: opt_str(item, "previousBindingId"),
                event_type: TransparencyAttachmentEventType::Bind,
                event_hash,
                document_manifest_hash: req_str(item, "documentManifestHash")?,
            },
            envelope,
        )?;
    }
    Ok(())
}

fn push_req_rekey_hashes(out: &mut ExtractedObligation, req_body: Option<&Value>) {
    if let Some(rekeys) = req_body
        .and_then(|r| r.get("containerRekeys"))
        .and_then(Value::as_array)
    {
        for rekey in rekeys {
            if let Some(mh) = opt_str(rekey, "expectedManifestHash") {
                out.push_lineage_hash(mh.to_owned());
            }
        }
    }
}
