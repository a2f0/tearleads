//! `document_content_head` transparency leaf extraction for document create,
//! sync, and batch-pull responses (`#4643` Phase 5).

use serde_json::Value;
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::{DocumentContentHeadLeaf, TransparencyLeaf};

use super::extract::ExtractedObligation;
use super::extract_fields::{opt_str, proof_refusal, req_str, req_u64, shape_refusal};
use crate::sync::{SyncError, artifact_from_json, hex_lower};

fn compute_write_header_hash_from_value(write_header: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(write_header)?;
    let digest = read_artifact(Some(&art), "writeHeader", |val| {
        let normalized = WriteHeader::normalize(val)?;
        normalized.hash()
    })
    .map_err(|err| shape_refusal(&err.to_string()))?
    .map_err(proof_refusal)?;
    Ok(hex_lower(&digest))
}

fn push_one_content_head(
    out: &mut ExtractedObligation,
    document_id: &str,
    update_id: &str,
    write_header: &Value,
    content_head: &Value,
) -> Result<(), SyncError> {
    let organization_id = req_str(write_header, "organizationId")?.to_owned();
    let sequence = req_u64(content_head, "sequence")?;
    let prev_hash = match content_head.get("prevHash") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err(shape_refusal("contentHead has invalid prevHash")),
    };
    let committed_version_vector_hash =
        req_str(content_head, "committedVersionVectorHash")?.to_owned();
    let write_header_hash = compute_write_header_hash_from_value(write_header)?;
    let leaf_hash = out.push_leaf(TransparencyLeaf::DocumentContentHead(
        DocumentContentHeadLeaf {
            document_id: document_id.to_owned(),
            organization_id,
            sequence,
            prev_hash,
            write_header_hash,
            committed_version_vector_hash,
        },
    ))?;
    out.attribution_content_head_leaves
        .push((update_id.to_owned(), leaf_hash));
    Ok(())
}

/// Extracts `document_content_head` leaves from `POST /documents` `initialSync`.
pub(super) fn extract_create_content_heads(
    out: &mut ExtractedObligation,
    doc_id: Option<&str>,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Result<(), SyncError> {
    let (Some(doc_id), Some(init_sync)) = (doc_id, resp_body.get("initialSync")) else {
        return Ok(());
    };
    let req_outgoing = req_body
        .and_then(|r| r.get("initialSync"))
        .and_then(|s| s.get("outgoingUpdates"))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    push_accepted_outgoing_content_heads(
        out,
        doc_id,
        req_outgoing,
        init_sync.get("acceptedOutgoingContentHeads"),
    )
}

/// Extracts `document_content_head` leaves from `POST /blobs/{id}/bind-attachment`
/// when `documentSync.acceptedOutgoingContentHeads` is present.
pub(super) fn extract_attachment_bind_content_heads(
    out: &mut ExtractedObligation,
    doc_id: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Result<(), SyncError> {
    let Some(doc_sync) = resp_body.get("documentSync") else {
        return Ok(());
    };
    let req_outgoing = req_body
        .and_then(|r| r.get("documentSync"))
        .and_then(|s| s.get("outgoingUpdates"))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    push_accepted_outgoing_content_heads(
        out,
        doc_id,
        req_outgoing,
        doc_sync.get("acceptedOutgoingContentHeads"),
    )
}

/// Extracts `document_content_head` leaves from `POST /documents/{id}/sync`.
pub(super) fn extract_sync_content_heads(
    out: &mut ExtractedObligation,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Result<(), SyncError> {
    let Some(doc_id) = opt_str(resp_body, "documentId") else {
        return Ok(());
    };
    let req_outgoing = req_body
        .and_then(|r| r.get("outgoingUpdates"))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    push_accepted_outgoing_content_heads(
        out,
        doc_id,
        req_outgoing,
        resp_body.get("acceptedOutgoingContentHeads"),
    )?;
    push_pulled_content_head_leaves(
        out,
        doc_id,
        resp_body
            .get("updates")
            .and_then(Value::as_array)
            .map(Vec::as_slice),
    )
}

/// Extracts `document_content_head` leaves from `POST /documents/pulls/query`.
pub(super) fn extract_pulls_content_heads(
    out: &mut ExtractedObligation,
    results: &[Value],
) -> Result<(), SyncError> {
    for item in results {
        let Some(sync) = item.get("sync") else {
            continue;
        };
        let Some(doc_id) = opt_str(sync, "documentId").or_else(|| opt_str(item, "documentId"))
        else {
            continue;
        };
        push_pulled_content_head_leaves(
            out,
            doc_id,
            sync.get("updates")
                .and_then(Value::as_array)
                .map(Vec::as_slice),
        )?;
    }
    Ok(())
}

/// Extracts `document_content_head` leaves for pulled `updates[]` carrying
/// `contentHead` metadata.
fn push_pulled_content_head_leaves(
    out: &mut ExtractedObligation,
    document_id: &str,
    updates: Option<&[Value]>,
) -> Result<(), SyncError> {
    let Some(items) = updates else {
        return Ok(());
    };
    for upd in items {
        let Some(head) = upd.get("contentHead").filter(|v| v.is_object()) else {
            continue;
        };
        let update_id = req_str(upd, "id")?;
        let write_header = upd
            .get("writeHeader")
            .ok_or_else(|| shape_refusal("pulled update with contentHead missing writeHeader"))?;
        push_one_content_head(out, document_id, update_id, write_header, head)?;
    }
    Ok(())
}

/// Extracts `document_content_head` leaves for `acceptedOutgoingContentHeads`
/// maps by pairing each update ID with its outbound `writeHeader` from the
/// request body.
fn push_accepted_outgoing_content_heads(
    out: &mut ExtractedObligation,
    document_id: &str,
    req_outgoing_updates: Option<&[Value]>,
    accepted_heads: Option<&Value>,
) -> Result<(), SyncError> {
    let Some(heads_map) = accepted_heads.and_then(Value::as_object) else {
        return Ok(());
    };
    if heads_map.is_empty() {
        return Ok(());
    }
    let outgoing = req_outgoing_updates.ok_or_else(|| {
        shape_refusal("acceptedOutgoingContentHeads returned without outgoingUpdates in request")
    })?;
    for (update_id, head_val) in heads_map {
        let matching = outgoing
            .iter()
            .find(|u| opt_str(u, "id") == Some(update_id.as_str()))
            .ok_or_else(|| {
                shape_refusal("acceptedOutgoingContentHeads references unknown outgoing update id")
            })?;
        let write_header = matching.get("writeHeader").ok_or_else(|| {
            shape_refusal("outgoing update missing writeHeader for acceptedOutgoingContentHeads")
        })?;
        push_one_content_head(out, document_id, update_id, write_header, head_val)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::collections::BTreeMap;

    use serde_json::json;
    use tearleads_client::repos::document_attribution::TransparencyProofCoords;
    use tearleads_core::transparency::{
        DocumentContentHeadLeaf, TransparencyLeaf, VerifiedLeafInclusion,
    };

    use super::*;
    use crate::transparency::{VerifiedTransparencyCoordsCache, VerifiedTransparencyEnforcement};

    fn sample_write_header() -> (Value, String, String) {
        let hex64 = "a".repeat(64);
        let wh = json!({
            "version": 1,
            "organizationId": "org-1",
            "objectKind": "document",
            "objectId": "doc-1",
            "contentRecordId": "11111111-1111-4111-8111-111111111111",
            "accessManifestHash": hex64,
            "dependencyManifestHashes": [],
            "targetHash": hex64,
            "contentKeyEpoch": 1,
            "encryptionSuite": crate::sync::crypto_records::CONTENT_RECORD_ENCRYPTION_SUITE,
            "nonceDomainHash": hex64,
            "metadataHash": hex64,
            "ciphertextHash": hex64,
            "writerUserId": "user-1",
            "writerDeviceId": "device:dev-1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "writerKeyFingerprint": hex64,
            "signedAt": "2026-06-01T00:00:00.000Z",
            "signature": "AAAA",
        });
        let wh_hash = compute_write_header_hash_from_value(&wh).unwrap();
        let cvv = "a".repeat(64);
        let expected_leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
            document_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            sequence: 1,
            prev_hash: None,
            write_header_hash: wh_hash,
            committed_version_vector_hash: cvv.clone(),
        });
        let expected_hash = hex_lower(&expected_leaf.leaf_hash().unwrap());
        (wh, cvv, expected_hash)
    }

    #[test]
    fn extracts_sync_and_pull_content_heads_and_caches_per_update_coords() {
        let (wh, cvv, expected_hash) = sample_write_header();

        let req = json!({
            "outgoingUpdates": [{ "id": "upd-out", "writeHeader": wh }]
        });
        let resp = json!({
            "documentId": "doc-1",
            "acceptedOutgoingContentHeads": {
                "upd-out": { "sequence": 1, "prevHash": null, "committedVersionVectorHash": cvv }
            },
            "updates": [{
                "id": "upd-in",
                "writeHeader": wh,
                "contentHead": { "sequence": 1, "prevHash": null, "committedVersionVectorHash": cvv }
            }]
        });
        let mut obl = ExtractedObligation::default();
        extract_sync_content_heads(&mut obl, Some(&req), &resp).unwrap();
        assert_eq!(obl.required_leaves.len(), 1);
        assert_eq!(obl.attribution_content_head_leaves.len(), 2);

        let verified = VerifiedTransparencyEnforcement {
            pins: BTreeMap::new(),
            freshness: BTreeMap::new(),
            degraded_log_ids: Vec::new(),
            verified_leaves: vec![VerifiedLeafInclusion {
                log_id: "transparency.tearleads.com/v1/local".to_owned(),
                leaf_hash: expected_hash,
                leaf_index: 9,
                tree_size: 10,
                included_in_witnessed: true,
            }],
        };
        let mut cache = VerifiedTransparencyCoordsCache::default();
        cache.record_from_verified(&obl, &verified, &BTreeMap::new());
        let coords = cache.get_for_update_or_doc_epoch("upd-out", "doc-1", 1);
        assert_eq!(
            coords,
            TransparencyProofCoords {
                log_id: Some("transparency.tearleads.com/v1/local".to_owned()),
                tree_size: Some(10),
                leaf_index: Some(9),
            }
        );
        assert_eq!(
            cache.get_for_update_or_doc_epoch("upd-other", "doc-1", 1),
            TransparencyProofCoords::default()
        );

        let bad_resp = json!({
            "documentId": "doc-1",
            "acceptedOutgoingContentHeads": {
                "unknown-id": { "sequence": 1, "prevHash": null, "committedVersionVectorHash": cvv }
            }
        });
        let mut bad_obl = ExtractedObligation::default();
        assert!(extract_sync_content_heads(&mut bad_obl, Some(&req), &bad_resp).is_err());
    }

    #[test]
    fn extracts_attachment_bind_document_sync_content_heads() {
        let (wh, cvv, expected_hash) = sample_write_header();
        let bind_req = json!({
            "documentSync": {
                "outgoingUpdates": [{ "id": "upd-bind", "writeHeader": wh }]
            }
        });
        let bind_resp = json!({
            "documentId": "doc-1",
            "documentSync": {
                "acceptedOutgoingContentHeads": {
                    "upd-bind": { "sequence": 1, "prevHash": null, "committedVersionVectorHash": cvv }
                }
            }
        });
        let mut bind_obl = ExtractedObligation::default();
        extract_attachment_bind_content_heads(&mut bind_obl, "doc-1", Some(&bind_req), &bind_resp)
            .unwrap();
        assert_eq!(bind_obl.required_leaves.len(), 1);
        assert_eq!(
            bind_obl.attribution_content_head_leaves,
            vec![("upd-bind".to_owned(), expected_hash)]
        );

        let bind_bad_resp = json!({
            "documentId": "doc-1",
            "documentSync": {
                "acceptedOutgoingContentHeads": {
                    "unknown-bind-id": { "sequence": 1, "prevHash": null, "committedVersionVectorHash": cvv }
                }
            }
        });
        let mut bind_bad_obl = ExtractedObligation::default();
        assert!(
            extract_attachment_bind_content_heads(
                &mut bind_bad_obl,
                "doc-1",
                Some(&bind_req),
                &bind_bad_resp,
            )
            .is_err()
        );
    }
}
