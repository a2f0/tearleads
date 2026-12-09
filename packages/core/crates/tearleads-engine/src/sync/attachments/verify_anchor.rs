//! Document-manifest and container-path anchoring checks for attachment blob
//! `WriteHeader` verification (`blobWriteAuthorizationAnchor.ts` parity).

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::canonical::parse_canonical_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, access_event_body_hash, access_event_hash, access_event_signing_bytes,
};
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::enums::{AccessEventType, AccessObjectKind};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_verify;

use super::super::{SyncError, artifact_from_json, hex_lower};
use super::envelope::BlobEncryptionPlan;
use super::keys::BlobContentKeyTargetRef;
use super::verify::VerifiedBlobKekProjection;
use super::wire_types::BlobAttachmentSummaryWire;

pub(super) fn assert_write_targets_anchored_to_document(
    doc_auth_json: &Value,
    write_header: &Value,
    write_targets: &VerifiedBlobKekProjection,
    document_id: &str,
    document_manifest_hash: &str,
) -> Result<(), SyncError> {
    let anchored_doc_hash = doc_auth_json
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    let anchored_containers: BTreeSet<&str> = doc_auth_json
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let has_anchored_manifest = anchored_doc_hash == Some(document_manifest_hash)
        && anchored_doc_hash.is_some_and(|h| {
            write_targets
                .document_manifest_hashes
                .iter()
                .any(|dh| dh == h)
        });
    let doc_targets: Vec<&BlobContentKeyTargetRef> = write_targets
        .targets
        .iter()
        .filter(|t| t.document_id == document_id)
        .collect();
    let all_doc_targets_anchored = !doc_targets.is_empty()
        && doc_targets
            .iter()
            .all(|t| anchored_containers.contains(t.container_id.as_str()));
    if !has_anchored_manifest || !all_doc_targets_anchored {
        return Err(SyncError::Crypto(
            "attachment blob writeAuthorization is not anchored to a verified document manifest and linked container"
                .to_owned(),
        ));
    }
    assert_write_header_deps_anchored(doc_auth_json, write_header, &doc_targets)
}

fn assert_write_header_deps_anchored(
    doc_auth_json: &Value,
    write_header: &Value,
    anchored_targets: &[&BlobContentKeyTargetRef],
) -> Result<(), SyncError> {
    let anchored_leaf_hashes: BTreeSet<&str> = anchored_targets
        .iter()
        .map(|t| t.container_manifest_hash.as_str())
        .collect();
    let mut allowed_hashes = anchored_leaf_hashes.clone();
    let containers = doc_auth_json
        .get("containers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if let Some(chains) = doc_auth_json.get("chains").and_then(Value::as_array) {
        for chain in chains {
            let idxs: Vec<usize> = chain
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_u64().and_then(|n| usize::try_from(n).ok()))
                .collect();
            let leaf_hash = idxs
                .last()
                .and_then(|&i| containers.get(i))
                .and_then(|c| c.get("manifestHash"))
                .and_then(Value::as_str);
            if leaf_hash.is_some_and(|h| anchored_leaf_hashes.contains(h)) {
                for &idx in &idxs {
                    if let Some(h) = containers
                        .get(idx)
                        .and_then(|c| c.get("manifestHash"))
                        .and_then(Value::as_str)
                    {
                        allowed_hashes.insert(h);
                    }
                }
            }
        }
    }
    let deps = write_header
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if deps.is_empty()
        || !deps
            .iter()
            .all(|d| d.as_str().is_some_and(|h| allowed_hashes.contains(h)))
    {
        return Err(SyncError::Crypto(
            "attachment blob writeHeader cites an unanchored container manifest".to_owned(),
        ));
    }
    Ok(())
}

/// Cryptographically verifies that an active server binding adopted during 404
/// stage recovery has BOTH a self-authored ML-DSA-87 `WriteHeader` matching the
/// staged `BlobEncryptionPlan` AND a self-authored ML-DSA-87 `attachment.bind`
/// `bindingEvent` matching `(document_id, slot_id, binding_id, blob_id)`.
pub(super) fn verify_self_authored_adopted_binding(
    active: &BlobAttachmentSummaryWire,
    document_id: &str,
    slot_id: &str,
    plan: &BlobEncryptionPlan,
    signer_public_key: &[u8],
) -> Result<(), SyncError> {
    let hdr_art = artifact_from_json(&active.write_header)?;
    let expected_fp = hex_lower(&sha256_bytes(signer_public_key));
    let (signing_bytes, sig_b64) = read_artifact(Some(&hdr_art), "writeHeader", |val| {
        let hdr = WriteHeader::normalize(val)?;
        hdr.assert_nonce_domain_hash()?;
        let matches = hdr.object_id.well_formed() == Some(plan.blob_id.as_str())
            && hdr.organization_id.well_formed() == Some(plan.organization_id.as_str())
            && hdr.ciphertext_hash == plan.encrypted_sha256.as_str()
            && hdr.metadata_hash == plan.metadata_hash.as_str()
            && hdr.nonce_domain_hash == plan.nonce_domain_hash.as_str()
            && hdr.writer_key_fingerprint == expected_fp.as_str();
        if !matches {
            return Err(tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::ObjectMismatch,
                "adopted attachment binding writeHeader did not match staged blob plan",
            ));
        }
        let sig = hdr
            .signature
            .and_then(tearleads_core::keying::JsString::well_formed)
            .map(str::to_owned)
            .ok_or_else(|| {
                tearleads_core::keying::KeyingRefusal::verification(
                    tearleads_core::keying::KeyingVerificationCode::SignatureMismatch,
                    "adopted attachment binding writeHeader missing signature",
                )
            })?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((hdr.signing_bytes()?, sig))
    })??;
    let sig_bytes = decode_canonical_base64(&sig_b64).ok_or_else(|| {
        SyncError::Crypto("adopted attachment writeHeader signature invalid base64".to_owned())
    })?;
    if !ml_dsa87_verify(&sig_bytes, &signing_bytes, signer_public_key, &[]) {
        return Err(SyncError::Crypto(
            "adopted attachment writeHeader ML-DSA-87 signature invalid".to_owned(),
        ));
    }
    verify_self_authored_binding_event(
        active,
        document_id,
        slot_id,
        plan,
        &expected_fp,
        signer_public_key,
    )
}

fn verify_self_authored_binding_event(
    active: &BlobAttachmentSummaryWire,
    document_id: &str,
    slot_id: &str,
    plan: &BlobEncryptionPlan,
    expected_fp: &str,
    signer_public_key: &[u8],
) -> Result<(), SyncError> {
    let ev_obj = active
        .binding_event
        .get("event")
        .ok_or_else(|| SyncError::Crypto("adopted bindingEvent missing event".to_owned()))?;
    let body_val = active
        .binding_event
        .get("body")
        .ok_or_else(|| SyncError::Crypto("adopted bindingEvent missing body".to_owned()))?;
    let claimed_hash = active
        .binding_event
        .get("eventHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Crypto("adopted bindingEvent missing eventHash".to_owned()))?;
    let body_matches = body_val.get("eventType").and_then(Value::as_str) == Some("attachment.bind")
        && body_val.get("bindingId").and_then(Value::as_str) == Some(active.binding_id.as_str())
        && body_val.get("blobId").and_then(Value::as_str) == Some(plan.blob_id.as_str())
        && body_val.get("documentId").and_then(Value::as_str) == Some(document_id)
        && body_val.get("slotId").and_then(Value::as_str) == Some(slot_id);
    if !body_matches {
        return Err(SyncError::Crypto(
            "adopted bindingEvent body did not match slot, document, blob, or bindingId".to_owned(),
        ));
    }
    let body_raw = serde_json::to_string(body_val).map_err(|_| {
        SyncError::Crypto("failed to serialize adopted bindingEvent body".to_owned())
    })?;
    let body_canon = parse_canonical_json(&body_raw)
        .map_err(|_| SyncError::Crypto("invalid canonical adopted bindingEvent body".to_owned()))?;
    let expected_body_hash = hex_lower(&access_event_body_hash(&body_canon));
    let ev_art = artifact_from_json(ev_obj)?;
    let (ev_signing_bytes, ev_sig_b64) = read_artifact(Some(&ev_art), "bindingEvent", |val| {
        let ev = AccessEvent::normalize(val)?;
        let matches = ev.unsigned.event_type == AccessEventType::AttachmentBind
            && ev.unsigned.object_kind == AccessObjectKind::Blob
            && ev.unsigned.object_id.well_formed() == Some(plan.blob_id.as_str())
            && ev.unsigned.organization_id.well_formed() == Some(plan.organization_id.as_str())
            && ev.unsigned.body_hash == expected_body_hash.as_str()
            && ev.unsigned.signer_key_fingerprint == expected_fp;
        if !matches {
            return Err(tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::ObjectMismatch,
                "adopted bindingEvent header did not match staged blob or author",
            ));
        }
        if hex_lower(&access_event_hash(&ev)?) != claimed_hash {
            return Err(tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::HashMismatch,
                "adopted bindingEvent eventHash mismatch",
            ));
        }
        let sig = ev
            .signature
            .well_formed()
            .map(str::to_owned)
            .ok_or_else(|| {
                tearleads_core::keying::KeyingRefusal::verification(
                    tearleads_core::keying::KeyingVerificationCode::SignatureMismatch,
                    "adopted bindingEvent missing signature",
                )
            })?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((
            access_event_signing_bytes(&ev.unsigned)?,
            sig,
        ))
    })??;
    let ev_sig = decode_canonical_base64(&ev_sig_b64).ok_or_else(|| {
        SyncError::Crypto("adopted bindingEvent signature invalid base64".to_owned())
    })?;
    if !ml_dsa87_verify(&ev_sig, &ev_signing_bytes, signer_public_key, &[]) {
        return Err(SyncError::Crypto(
            "adopted bindingEvent ML-DSA-87 signature invalid".to_owned(),
        ));
    }
    Ok(())
}
