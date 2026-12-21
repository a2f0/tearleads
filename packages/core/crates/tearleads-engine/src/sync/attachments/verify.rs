//! Cryptographic verification of attachment binding events, anchored blob KEK
//! target projections, and signed blob `WriteHeader`s (`attachmentBindingVerification.ts`
//! + `blobWriteHeaderVerification.ts` + `blobWriteAuthorizationAnchor.ts`).

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::document::access::{AttachmentEventInput, verify_attachment_event};
use tearleads_core::keying::document::header::{WriteHeaderInput, verify_write_header};
use tearleads_core::keying::{Obligations, read_artifacts};

use super::super::cited_paths::{
    build_authorization_json_for_dependencies, read_dependency_hash_strs,
};
use super::super::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use super::super::{
    SyncError, artifact_from_json, artifact_undefined, hex_lower, verify_obligations,
};
use super::keys::{
    BlobContentKeyTargetRef, compute_blob_access_manifest_hash, compute_blob_target_hash,
};
use super::verify_anchor::{
    assert_write_header_deps_anchored, assert_write_targets_anchored_to_document_manifest,
};

/// Verified blob KEK target projection (`VerifiedBlobKekTargets` parity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedBlobKekProjection {
    /// Blob ID.
    pub blob_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Sorted active binding IDs.
    pub active_binding_ids: Vec<String>,
    /// Sorted document manifest hashes.
    pub document_manifest_hashes: Vec<String>,
    /// Sorted linked container manifest hashes.
    pub linked_container_manifest_hashes: Vec<String>,
    /// Sorted linked container key epoch IDs.
    pub linked_container_key_epoch_ids: Vec<String>,
    /// Verified target tuples.
    pub targets: Vec<BlobContentKeyTargetRef>,
    /// Verified 64-hex `blobKeyTargetHash`.
    pub blob_key_target_hash: String,
    /// Verified 64-hex `blobAccessManifestHash`.
    pub blob_access_manifest_hash: String,
}

impl VerifiedBlobKekProjection {
    /// Serializes this verified projection into the `blobKekTargets` evidence
    /// object expected by `tearleads_core::keying::document::header::verify_write_header`.
    #[must_use]
    pub fn to_evidence_json(&self) -> Value {
        crate::json_obj! {
                    "blobId": &self.blob_id,
                    "organizationId": &self.organization_id,
                    "activeBindings": self.active_binding_ids.len(),
                    "activeBindingIds": &self.active_binding_ids,
                    "documentManifestHashes": &self.document_manifest_hashes,
                    "linkedContainerManifestHashes": &self.linked_container_manifest_hashes,
                    "linkedContainerKeyEpochIds": &self.linked_container_key_epoch_ids,
                    "targets": self.targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
                    "blobKeyTargetHash": &self.blob_key_target_hash,
                    "blobAccessManifestHash": &self.blob_access_manifest_hash,
        }
    }
}

/// Verifies a `BlobKekTargets` JSON object (`verifiedBlobKekTargetsForBinding` parity).
///
/// # Errors
/// Returns [`SyncError::Crypto`] if hashes, membership, or set consistency fail.
pub fn verify_blob_kek_targets_projection(
    projection: &Value,
    expected_blob_id: &str,
    expected_organization_id: &str,
    required_binding: Option<(&str, &str)>,
) -> Result<VerifiedBlobKekProjection, SyncError> {
    let obj = projection
        .as_object()
        .ok_or_else(|| SyncError::crypto("blobKekTargets must be JSON object"))?;
    let blob_id = req_str(obj, "blobId")?;
    let organization_id = req_str(obj, "organizationId")?;
    if blob_id != expected_blob_id || organization_id != expected_organization_id {
        return Err(SyncError::crypto(
            "blobKekTargets blobId or organizationId mismatch",
        ));
    }
    let active_binding_ids = req_str_vec(obj, "activeBindingIds")?;
    let document_manifest_hashes = req_str_vec(obj, "documentManifestHashes")?;
    let linked_cm = req_str_vec(obj, "linkedContainerManifestHashes")?;
    let linked_ke = req_str_vec(obj, "linkedContainerKeyEpochIds")?;
    let claimed_target_hash = req_str(obj, "blobKeyTargetHash")?;
    let claimed_manifest_hash = req_str(obj, "blobAccessManifestHash")?;
    let targets = parse_blob_kek_targets_array(obj)?;
    if compute_blob_target_hash(&targets)? != claimed_target_hash {
        return Err(SyncError::crypto(
            "blobKekTargets blobKeyTargetHash mismatch",
        ));
    }
    if let Some((bind_id, doc_id)) = required_binding
        && (!active_binding_ids.iter().any(|b| b == bind_id)
            || !targets
                .iter()
                .any(|t| t.binding_id == bind_id && t.document_id == doc_id))
    {
        return Err(SyncError::crypto(
            "attachment binding is absent from blobKekTargets",
        ));
    }
    assert_target_sets_match(&targets, &linked_cm, &linked_ke)?;
    let manifest_json = crate::json_obj! {
        "version": 1,
        "blobId": blob_id,
        "organizationId": organization_id,
        "activeBindingIds": &active_binding_ids,
        "documentManifestHashes": &document_manifest_hashes,
        "linkedContainerManifestHashes": &linked_cm,
        "linkedContainerKeyEpochIds": &linked_ke,
        "blobKeyTargetHash": claimed_target_hash,
    };
    if compute_blob_access_manifest_hash(&manifest_json)? != claimed_manifest_hash {
        return Err(SyncError::crypto(
            "blobKekTargets blobAccessManifestHash mismatch",
        ));
    }
    Ok(VerifiedBlobKekProjection {
        blob_id: blob_id.to_owned(),
        organization_id: organization_id.to_owned(),
        active_binding_ids,
        document_manifest_hashes,
        linked_container_manifest_hashes: linked_cm,
        linked_container_key_epoch_ids: linked_ke,
        targets,
        blob_key_target_hash: claimed_target_hash.to_owned(),
        blob_access_manifest_hash: claimed_manifest_hash.to_owned(),
    })
}

#[inline(never)]
fn parse_blob_kek_targets_array(
    obj: &serde_json::Map<String, Value>,
) -> Result<Vec<BlobContentKeyTargetRef>, SyncError> {
    let raw_targets = obj
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::crypto("blobKekTargets missing targets array"))?;
    let mut targets = Vec::with_capacity(raw_targets.len());
    for entry in raw_targets {
        let t = entry
            .as_object()
            .ok_or_else(|| SyncError::crypto("blob KEK target must be object"))?;
        let ep_u64 = t
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::crypto("blob KEK target invalid containerKeyEpoch"))?;
        targets.push(BlobContentKeyTargetRef {
            binding_id: req_str(t, "bindingId")?.to_owned(),
            document_id: req_str(t, "documentId")?.to_owned(),
            container_id: req_str(t, "containerId")?.to_owned(),
            container_manifest_hash: req_str(t, "containerManifestHash")?.to_owned(),
            container_key_epoch_id: req_str(t, "containerKeyEpochId")?.to_owned(),
            container_key_epoch: u32::try_from(ep_u64)
                .map_err(|_| SyncError::crypto("containerKeyEpoch exceeds u32"))?,
        });
    }
    Ok(targets)
}

#[inline(never)]
fn assert_target_sets_match(
    targets: &[BlobContentKeyTargetRef],
    linked_cm: &[String],
    linked_ke: &[String],
) -> Result<(), SyncError> {
    let expected_cm: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(
            targets.iter().map(|t| t.container_manifest_hash.clone()),
        );
    let actual_cm: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(linked_cm.iter().cloned());
    let expected_ke: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(
            targets.iter().map(|t| t.container_key_epoch_id.clone()),
        );
    let actual_ke: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(linked_ke.iter().cloned());
    if expected_cm != actual_cm || expected_ke != actual_ke {
        return Err(SyncError::crypto(
            "blobKekTargets container manifest/KEK sets are inconsistent",
        ));
    }
    Ok(())
}

/// Cryptographic context required to verify an attachment binding event and its
/// blob `WriteHeader`.
#[derive(Debug)]
pub struct AttachmentBindingVerifyInput<'a> {
    /// Expected binding ID.
    pub binding_id: &'a str,
    /// Expected blob ID.
    pub blob_id: &'a str,
    /// Expected document ID.
    pub document_id: &'a str,
    /// Expected slot ID.
    pub slot_id: &'a str,
    /// Expected previous binding ID (`None` for first binding in slot).
    pub previous_binding_id: Option<&'a str>,
    /// Expected document manifest hash cited by the binding.
    pub document_manifest_hash: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Binding event bundle JSON (`{ event, body, eventHash }`).
    pub binding_event_bundle: &'a Value,
    /// Signed blob `WriteHeader` JSON.
    pub write_header: &'a Value,
    /// Expected content-key epoch from the binding's `contentKeyBundle`.
    pub content_key_epoch: u32,
    /// Current `blobKekTargets` JSON.
    pub blob_kek_targets: &'a Value,
    /// Write-time `writeAuthorization` JSON (already refilled with targets if omitted).
    pub write_authorization: &'a Value,
    /// Verified document write authorization evidence (containers + link-set manifest).
    pub document_authorization: &'a DocumentWriteAuthorizationEvidence,
    /// Trusted ML-DSA-87 public keys keyed by `(userId, deviceId, fingerprint)`.
    pub signer_public_keys: &'a super::super::WriterKeyMap,
}

/// Verifies BOTH the signed `attachment.bind` event (`verify_attachment_event`)
/// and the anchored signed blob `WriteHeader` (`verify_write_header`), settling
/// every ML-DSA-87 signature obligation FIRST.
///
/// # Errors
/// Returns [`SyncError`] on missing keys, signature failure, unanchored write
/// authority, scope violation, or target/manifest hash mismatch.
pub fn verify_attachment_binding_and_write_header(
    input: &AttachmentBindingVerifyInput<'_>,
) -> Result<VerifiedBlobKekProjection, SyncError> {
    verify_signed_attachment_bind_event(input)?;
    let _current_targets = verify_blob_kek_targets_projection(
        input.blob_kek_targets,
        input.blob_id,
        input.organization_id,
        Some((input.binding_id, input.document_id)),
    )?;
    let write_targets = verify_blob_kek_targets_projection(
        input.write_authorization,
        input.blob_id,
        input.organization_id,
        None,
    )?;
    verify_signed_blob_write_header(input, &write_targets)?;
    Ok(write_targets)
}

#[inline(never)]
fn verify_signed_attachment_bind_event(
    input: &AttachmentBindingVerifyInput<'_>,
) -> Result<(), SyncError> {
    let bundle = input
        .binding_event_bundle
        .as_object()
        .ok_or_else(|| SyncError::crypto("bindingEvent must be object"))?;
    let event = bundle
        .get("event")
        .ok_or_else(|| SyncError::crypto("bindingEvent missing event"))?;
    let body = bundle
        .get("body")
        .ok_or_else(|| SyncError::crypto("bindingEvent missing body"))?;
    let claimed_event_hash = req_str(bundle, "eventHash")?;
    let signer_pk = resolve_identity_pk(
        event,
        ("signerUserId", "signerDeviceId", "signerKeyFingerprint"),
        input.signer_public_keys,
    )?;
    let event_deps = read_dependency_hash_strs(event);
    let doc_auth_json = build_authorization_json_for_dependencies(
        input.document_authorization,
        &event_deps,
        Some(input.document_manifest_hash),
    )?;
    let doc_manifest = doc_auth_json
        .get("documentManifest")
        .ok_or_else(|| SyncError::crypto("missing verified documentManifest"))?;
    let evi_json = crate::json_obj! {
            "kind": "attachment.bind",
            "documentManifest": doc_manifest,
            "historical": input.document_authorization.historical,
            "expected": crate::json_obj! {
                "bindingId": input.binding_id,
                "blobId": input.blob_id,
                "documentId": input.document_id,
                "documentManifestHash": input.document_manifest_hash,
                "previousBindingId": input.previous_binding_id,
    },
    };
    let (event_art, body_art, evi_art, paths_art, undef_art) = (
        artifact_from_json(event)?,
        artifact_from_json(body)?,
        artifact_from_json(&evi_json)?,
        artifact_from_json(&doc_auth_json)?,
        artifact_undefined(),
    );
    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&event_art), "event"),
            (Some(&body_art), "body"),
            (Some(&evi_art), "evidence"),
            (Some(&paths_art), "paths"),
            (Some(&undef_art), "undef"),
        ],
        |[ev_v, bd_v, evi_v, paths_v, undef]| {
            let verified = verify_attachment_event(
                &AttachmentEventInput {
                    event: ev_v,
                    body: bd_v,
                    signer_public_key: signer_pk,
                    evidence: evi_v,
                    paths: paths_v,
                    path_hashes: undef,
                },
                &mut obligations,
            )?;
            let ev_hash = hex_lower(&verified.event.event_hash);
            let slot_ok = verified.body.slot_id.well_formed() == Some(input.slot_id);
            Ok::<_, tearleads_core::keying::KeyingRefusal>((ev_hash, slot_ok))
        },
    )?;
    verify_obligations(&obligations)?;
    let (actual_hash, slot_ok) = res?;
    if !slot_ok || actual_hash != claimed_event_hash {
        return Err(SyncError::crypto(
            "attachment binding slotId or eventHash disagreed with signed event",
        ));
    }
    Ok(())
}

#[inline(never)]
fn verify_signed_blob_write_header(
    input: &AttachmentBindingVerifyInput<'_>,
    write_targets: &VerifiedBlobKekProjection,
) -> Result<(), SyncError> {
    if input
        .write_header
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        != Some(u64::from(input.content_key_epoch))
    {
        return Err(SyncError::crypto(
            "blob writeHeader contentKeyEpoch disagrees with contentKeyBundle",
        ));
    }
    let writer_pk = resolve_identity_pk(
        input.write_header,
        ("writerUserId", "writerDeviceId", "writerKeyFingerprint"),
        input.signer_public_keys,
    )?;
    let anchored_targets = assert_write_targets_anchored_to_document_manifest(
        &input.document_authorization.document_manifest,
        write_targets,
        input.document_id,
        input.document_manifest_hash,
    )?;
    let header_deps = read_dependency_hash_strs(input.write_header);
    let doc_auth_json = build_authorization_json_for_dependencies(
        input.document_authorization,
        &header_deps,
        None,
    )?;
    assert_write_header_deps_anchored(&doc_auth_json, input.write_header, &anchored_targets)?;
    let blob_auth_json = crate::json_obj! {
            "blobKekTargets": write_targets.to_evidence_json(),
    };
    let evi_json = crate::json_obj! {
            "expectedAccessManifestHash": &write_targets.blob_access_manifest_hash,
            "expectedTargetHash": &write_targets.blob_key_target_hash,
            "expectedObject": crate::json_obj! {
                "objectKind": "blob",
                "objectId": input.blob_id,
                "organizationId": input.organization_id,
    },
            "historical": input.document_authorization.historical,
            "blobAuthorization": blob_auth_json,
    };
    let (hdr_art, evi_art, paths_art, undef_art) = (
        artifact_from_json(input.write_header)?,
        artifact_from_json(&evi_json)?,
        artifact_from_json(&doc_auth_json)?,
        artifact_undefined(),
    );
    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&hdr_art), "header"),
            (Some(&evi_art), "evidence"),
            (Some(&paths_art), "blobPaths"),
            (Some(&undef_art), "undef"),
        ],
        |[hdr_v, evi_v, paths_v, undef]| {
            verify_write_header(
                &WriteHeaderInput {
                    header: hdr_v,
                    writer_public_key: writer_pk,
                    evidence: evi_v,
                    paths: [(undef, undef), (paths_v, undef)],
                },
                &mut obligations,
            )
            .map(|_| ())
        },
    )?;
    verify_obligations(&obligations)?;
    res?;
    Ok(())
}

fn resolve_identity_pk<'a>(
    obj: &Value,
    fields: (&str, &str, &str),
    keys: &'a super::super::WriterKeyMap,
) -> Result<&'a [u8], SyncError> {
    let uid = obj
        .get(fields.0)
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Crypto(format!("attachment artifact missing {}", fields.0)))?;
    let did = obj
        .get(fields.1)
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Crypto(format!("attachment artifact missing {}", fields.1)))?;
    let fp = obj
        .get(fields.2)
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Crypto(format!("attachment artifact missing {}", fields.2)))?;
    keys.get(&WriterKeyIdentity::new(uid, did, fp))
        .or_else(|| match parse_artifact_signer(did) {
            ArtifactSigner::Device { device_id, .. } => {
                keys.get(&WriterKeyIdentity::new(uid, device_id, fp))
            }
            ArtifactSigner::Root => keys.get(&WriterKeyIdentity::new(uid, "root", fp)),
        })
        .map(Vec::as_slice)
        .ok_or_else(|| {
            SyncError::Crypto(format!("missing trusted public key for {uid}/{did}/{fp}"))
        })
}

#[inline(never)]
fn req_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Crypto(format!("attachment payload missing {key}")))
}

#[inline(never)]
fn req_str_vec(obj: &serde_json::Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
    let arr = obj
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Crypto(format!("attachment payload missing array {key}")))?;
    arr.iter()
        .map(|v| {
            v.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    SyncError::Crypto(format!("attachment {key} must be non-empty strings"))
                })
        })
        .collect()
}
