//! Document and attachment route leaf extractors backing [`super::extract`].

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    AttachmentBindingEventLeaf, PurgeProofLeaf, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyLeafKind, TransparencyManifestObjectKind, VerifiedEnvelopeLeafIndex,
    compute_attachment_slot_id_hash,
};

use super::extract::{
    CompactLeafObligation, ExtractedObligation, compute_access_event_hash_from_value,
    compute_signed_bundle_hash, opt_str, proof_refusal, push_dek_bundle_leaf,
    push_manifest_bundle_leaf, push_policy_evidence_leaves, req_str, req_u64, shape_refusal,
};
use super::extract_containers::push_batch_bundles_and_policies;
use super::extract_content_heads::{
    extract_create_content_heads, extract_pulls_content_heads, extract_sync_content_heads,
};
use super::route::path_segment;
use crate::sync::SyncError;

#[inline(never)]
pub(super) fn extract_document_writer_projections(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    push_batch_bundles_and_policies(out, resp_body, leaf_index)?;
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        for item in results {
            if let Some(sb) = item
                .get("projection")
                .and_then(|p| p.get("contentKeyBundle"))
                .and_then(|c| c.get("signedBundle"))
            {
                let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
            }
        }
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_document_create_link(
    out: &mut ExtractedObligation,
    path_and_query: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let doc_id = opt_str(resp_body, "id")
        .or_else(|| path_segment(path_and_query, 1))
        .map(str::to_owned);
    let org_id = req_body
        .and_then(|r| r.get("event"))
        .and_then(|e| opt_str(e, "organizationId"))
        .or_else(|| {
            req_body
                .and_then(|r| r.get("contentKeyBundle"))
                .and_then(|c| c.get("signedBundle"))
                .and_then(|sb| opt_str(sb, "organizationId"))
        })
        .map(str::to_owned);
    out.push_compact(CompactLeafObligation {
        leaf_kind: TransparencyLeafKind::AccessManifestHead,
        object_kind: Some(TransparencyManifestObjectKind::Document),
        object_id: doc_id,
        organization_id: org_id,
        lineage_hash: req_str(resp_body, "manifestHash")?.to_owned(),
    });
    if let Some(sb) = req_body
        .and_then(|r| r.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
    }
    push_req_rekey_hashes(out, req_body);
    extract_create_content_heads(
        out,
        opt_str(resp_body, "id").or_else(|| path_segment(path_and_query, 1)),
        req_body,
        resp_body,
    )?;
    Ok(())
}

#[inline(never)]
fn push_dek_bundle_array(
    out: &mut ExtractedObligation,
    bundles: &[&Value],
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let mut parsed: Vec<(&Value, &Value, &str, u64, String)> = Vec::with_capacity(bundles.len());
    for bundle in bundles {
        let sb = bundle
            .get("signedBundle")
            .ok_or_else(|| shape_refusal("contentKeyBundles entry missing signedBundle"))?;
        let doc_id = req_str(sb, "documentId")?;
        let ep = req_u64(sb, "contentKeyEpoch")?;
        let bh = compute_signed_bundle_hash(sb)?;
        parsed.push((bundle, sb, doc_id, ep, bh));
    }
    for (bundle, sb, doc_id, ep, _) in &parsed {
        let explicit_prev = opt_str(bundle, "previousBundleHash").or_else(|| {
            ep.checked_sub(1).and_then(|prev_ep| {
                parsed
                    .iter()
                    .rev()
                    .find(|(_, _, d, e, _)| *d == *doc_id && *e == prev_ep)
                    .map(|(_, _, _, _, bh)| bh.as_str())
            })
        });
        let _ = push_dek_bundle_leaf(out, sb, explicit_prev, leaf_index)?;
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_document_sync(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    if let Some(sb) = req_body
        .and_then(|r| r.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
    }
    push_req_rekey_hashes(out, req_body);
    if let Some(bundles) = resp_body.get("contentKeyBundles").and_then(Value::as_array) {
        let refs: Vec<&Value> = bundles.iter().collect();
        push_dek_bundle_array(out, &refs, leaf_index)?;
    }
    extract_sync_content_heads(out, req_body, resp_body)?;
    Ok(())
}

#[inline(never)]
pub(super) fn extract_document_pulls(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    if let Some(results) = resp_body.get("results").and_then(Value::as_array) {
        let mut refs = Vec::new();
        for item in results {
            if let Some(bundles) = item
                .get("sync")
                .and_then(|s| s.get("contentKeyBundles"))
                .and_then(Value::as_array)
            {
                refs.extend(bundles.iter());
            }
        }
        if !refs.is_empty() {
            push_dek_bundle_array(out, &refs, leaf_index)?;
        }
        extract_pulls_content_heads(out, results)?;
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_document_dek_log(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let epochs = resp_body
        .get("epochs")
        .and_then(Value::as_array)
        .ok_or_else(|| shape_refusal("dek-log response missing epochs"))?;
    let mut bundle_hashes_by_epoch: Vec<(u64, String)> = Vec::with_capacity(epochs.len());
    for entry in epochs {
        let sb = entry
            .get("signedBundle")
            .ok_or_else(|| shape_refusal("dek-log epoch missing signedBundle"))?;
        let epoch_num = req_u64(sb, "contentKeyEpoch")?;
        let prev = epoch_num.checked_sub(1).and_then(|prev_ep| {
            bundle_hashes_by_epoch
                .iter()
                .rev()
                .find(|(e, _)| *e == prev_ep)
                .map(|(_, bh)| bh.as_str())
        });
        let bh = push_dek_bundle_leaf(out, sb, prev, leaf_index)?;
        bundle_hashes_by_epoch.push((epoch_num, bh));
        if let Some(mh) = opt_str(sb, "linkSetManifestHash") {
            out.push_compact(CompactLeafObligation {
                leaf_kind: TransparencyLeafKind::AccessManifestHead,
                object_kind: Some(TransparencyManifestObjectKind::Document),
                object_id: opt_str(sb, "documentId").map(str::to_owned),
                organization_id: opt_str(sb, "organizationId").map(str::to_owned),
                lineage_hash: mh.to_owned(),
            });
        }
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_document_purge(
    out: &mut ExtractedObligation,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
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
        push_policy_evidence_leaves(out, &organization_id, ev, true, leaf_index)?;
    }
    Ok(())
}

#[inline(never)]
pub(super) fn extract_attachment_bind(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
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
            prev_hint: AttachmentPrevHint::Absent,
            allow_inline_initial_bind_default: true,
        },
        leaf_index,
    )?;
    if let Some(sb) = req_body
        .and_then(|r| r.get("documentSync"))
        .and_then(|d| d.get("contentKeyBundle"))
        .and_then(|c| c.get("signedBundle"))
    {
        let _ = push_dek_bundle_leaf(out, sb, None, leaf_index)?;
    }
    super::extract_content_heads::extract_attachment_bind_content_heads(
        out,
        req_str(resp_body, "documentId")?,
        req_body,
        resp_body,
    )?;
    push_req_rekey_hashes(out, req_body);
    Ok(())
}

#[inline(never)]
pub(super) fn extract_attachment_detach(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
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
            prev_hint: AttachmentPrevHint::Absent,
            allow_inline_initial_bind_default: false,
        },
        leaf_index,
    )?;
    push_req_rekey_hashes(out, req_body);
    Ok(())
}

#[inline(never)]
pub(super) fn extract_attachment_list(
    out: &mut ExtractedObligation,
    doc_id: &str,
    resp_body: &Value,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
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
        let prev_hint = match item.get("previousEventHash") {
            Some(Value::Null) => AttachmentPrevHint::GenesisNull,
            Some(Value::String(s)) if !s.is_empty() => AttachmentPrevHint::Hash(s.as_str()),
            Some(_) => {
                return Err(shape_refusal(
                    "attachment list item has invalid previousEventHash",
                ));
            }
            None => AttachmentPrevHint::Absent,
        };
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
                prev_hint,
                allow_inline_initial_bind_default: false,
            },
            leaf_index,
        )?;
    }
    Ok(())
}

enum AttachmentPrevHint<'a> {
    Absent,
    GenesisNull,
    Hash(&'a str),
}

struct AttachmentLeafInput<'a> {
    organization_id: &'a str,
    document_id: &'a str,
    slot_id: &'a str,
    blob_id: &'a str,
    binding_id: &'a str,
    previous_binding_id: Option<&'a str>,
    event_type: TransparencyAttachmentEventType,
    event_hash: &'a str,
    document_manifest_hash: &'a str,
    prev_hint: AttachmentPrevHint<'a>,
    allow_inline_initial_bind_default: bool,
}

fn push_attachment_leaf(
    out: &mut ExtractedObligation,
    input: &AttachmentLeafInput<'_>,
    leaf_index: Option<&VerifiedEnvelopeLeafIndex>,
) -> Result<(), SyncError> {
    let slot_id_hash =
        compute_attachment_slot_id_hash(input.organization_id, input.document_id, input.slot_id)
            .map_err(proof_refusal)?;
    let Some(index) = leaf_index else {
        out.requires_envelope = true;
        return Err(proof_refusal(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "server omitted transparencyProof for attachment event",
        )));
    };
    let prev_hash = match index.prev_hash_for(
        TransparencyLeafKind::AttachmentBindingEvent,
        input.event_hash,
    ) {
        Some(prev) => prev.map(str::to_owned),
        None => match input.prev_hint {
            AttachmentPrevHint::Hash(h) => Some(h.to_owned()),
            AttachmentPrevHint::GenesisNull => None,
            AttachmentPrevHint::Absent
                if input.allow_inline_initial_bind_default
                    && input.previous_binding_id.is_none()
                    && input.event_type == TransparencyAttachmentEventType::Bind =>
            {
                None
            }
            AttachmentPrevHint::Absent => {
                return Err(proof_refusal(KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "transparencyProof missing verified canonicalLeafJson or previousEventHash for attachment event",
                )));
            }
        },
    };
    let _ = out.push_leaf(TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: input.organization_id.to_owned(),
            document_id: input.document_id.to_owned(),
            slot_id_hash,
            blob_id: input.blob_id.to_owned(),
            binding_id: input.binding_id.to_owned(),
            previous_binding_id: input.previous_binding_id.map(str::to_owned),
            event_type: input.event_type,
            prev_hash,
            event_hash: input.event_hash.to_owned(),
            document_manifest_hash: input.document_manifest_hash.to_owned(),
        },
    ))?;
    Ok(())
}

fn push_req_rekey_hashes(out: &mut ExtractedObligation, req_body: Option<&Value>) {
    if let Some(rekeys) = req_body
        .and_then(|r| r.get("containerRekeys"))
        .and_then(Value::as_array)
    {
        for rekey in rekeys {
            if let Some(mh) = opt_str(rekey, "expectedManifestHash") {
                let ev = rekey.get("event");
                out.push_compact(CompactLeafObligation {
                    leaf_kind: TransparencyLeafKind::AccessManifestHead,
                    object_kind: Some(TransparencyManifestObjectKind::Container),
                    object_id: opt_str(rekey, "containerId")
                        .or_else(|| ev.and_then(|e| opt_str(e, "containerId")))
                        .map(str::to_owned),
                    organization_id: ev
                        .and_then(|e| opt_str(e, "organizationId"))
                        .map(str::to_owned),
                    lineage_hash: mh.to_owned(),
                });
            }
        }
    }
}
