//! Strict JSON response parsers for multipart stage, part-upload grant,
//! attachment summary (with `writeAuthorization.targets` refill), and download
//! descriptor responses.

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use super::super::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use super::super::{SyncError, is_sha256_hex};
use super::keys::BlobContentKeyTargetRef;
use super::wire_types::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    BlobKekTargetsWire, BlobWrappedKeyTarget, DocumentManifestAnchor, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, MultipartUploadedPartWire, RecoverableBlobAttachmentSummaryWire,
};
use crate::sync::transport::fields_parse::{
    opt_string, req_array, req_epoch, req_number, req_str, req_strings, req_value,
};

/// What a refusal calls an answer about attachments.
pub(super) const ATTACHMENT: &str = "attachment wire payload";

pub(super) fn parse_attachment_summary(
    entry: &Value,
) -> Result<BlobAttachmentSummaryWire, SyncError> {
    let text = |field| req_str(entry, field, ATTACHMENT).map(str::to_owned);
    let value = |field| req_value(entry, field, ATTACHMENT).cloned();
    let blob_kek_targets = value("blobKekTargets")?;
    let mut write_authorization = value("writeAuthorization")?;
    refill_write_authorization_targets(&mut write_authorization, &blob_kek_targets)?;
    let content_key_bundle = value("contentKeyBundle")?;
    Ok(BlobAttachmentSummaryWire {
        binding_id: text("bindingId")?,
        blob_id: text("blobId")?,
        slot_id: text("slotId")?,
        previous_binding_id: opt_string(entry, "previousBindingId"),
        document_manifest_hash: text("documentManifestHash")?,
        binding_event: value("bindingEvent")?,
        write_header: value("writeHeader")?,
        blob_kek_targets,
        write_authorization,
        content_key_epoch: req_epoch(&content_key_bundle, "contentKeyEpoch", "contentKeyBundle")?,
        content_key_bundle,
        bytes_missing: entry.get("bytesMissing").and_then(Value::as_bool) == Some(true),
    })
}

/// The bindings that a document has, at most one for each slot.
pub(crate) fn parse_document_attachments_list(
    resp: &Value,
) -> Result<Vec<BlobAttachmentSummaryWire>, SyncError> {
    let entries = req_array(resp, "attachments", "document attachments response")?;
    let mut seen_slots = StringSet::new();
    let mut listed = Vec::with_capacity(entries.len());
    for entry in entries {
        let binding = parse_attachment_summary(entry)?;
        if !seen_slots.insert(binding.slot_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate slotId '{}' in document attachments response",
                binding.slot_id
            )));
        }
        listed.push(binding);
    }
    Ok(listed)
}

pub(crate) fn parse_recoverable_document_attachments_list(
    resp: &Value,
) -> Result<Vec<RecoverableBlobAttachmentSummaryWire>, SyncError> {
    let label = "recoverable document attachments response";
    let entries = req_array(resp, "attachments", label)?.iter();
    entries
        .map(|entry| {
            Ok(RecoverableBlobAttachmentSummaryWire {
                detached_at: req_str(entry, "detachedAt", ATTACHMENT)?.to_owned(),
                summary: parse_attachment_summary(entry)?,
            })
        })
        .collect()
}

fn refill_write_authorization_targets(
    write_auth: &mut Value,
    blob_kek_targets: &Value,
) -> Result<(), SyncError> {
    let wa_obj = write_auth
        .as_object_mut()
        .ok_or_else(|| SyncError::protocol("writeAuthorization must be object"))?;
    if wa_obj.contains_key("targets") {
        return Ok(());
    }
    let wa_hash = wa_obj.get("blobKeyTargetHash").and_then(Value::as_str);
    let cur_hash = blob_kek_targets
        .get("blobKeyTargetHash")
        .and_then(Value::as_str);
    let cur_targets = blob_kek_targets.get("targets").cloned();
    match (wa_hash, cur_hash, cur_targets) {
        (Some(a), Some(b), Some(t)) if a == b => {
            wa_obj.insert("targets".to_owned(), t);
            Ok(())
        }
        _ => Err(SyncError::Crypto(
            "attachment writeAuthorization omitted targets with distinct blobKeyTargetHash"
                .to_owned(),
        )),
    }
}

/// A SHA-256 of a file, as lowercase hex.
fn req_sha256(val: &Value, label: &str) -> Result<String, SyncError> {
    let sha256 = req_str(val, "sha256", label)?;
    if !is_sha256_hex(sha256) {
        return Err(SyncError::Protocol(format!("{label} sha256 invalid")));
    }
    Ok(sha256.to_owned())
}

pub(super) fn parse_multipart_stage(
    stage: &Value,
    require_completed: bool,
) -> Result<MultipartStageStatusWire, SyncError> {
    let text = |field| req_str(stage, field, ATTACHMENT).map(str::to_owned);
    let completed = stage.get("completed").and_then(Value::as_bool);
    if completed.is_none() && require_completed {
        return Err(SyncError::protocol(
            "multipart stage status missing completed",
        ));
    }
    let parts = |field| stage.get(field).and_then(Value::as_array);
    let mut initial_part_grants: Vec<MultipartPartUploadGrantWire> = Vec::new();
    for grant in parts("partUploads").into_iter().flatten() {
        let grant = parse_part_grant(grant)?;
        let mut known = initial_part_grants.iter_mut();
        match known.find(|known| known.part_number == grant.part_number) {
            Some(known) => *known = grant,
            None => initial_part_grants.push(grant),
        }
    }
    Ok(MultipartStageStatusWire {
        stage_id: text("stageId")?,
        upload_id: text("uploadId")?,
        organization_id: text("organizationId")?,
        byte_length: req_number(stage, "byteLength", ATTACHMENT)?,
        sha256: req_sha256(stage, "multipart stage")?,
        completed: completed == Some(true),
        expires_at: text("expiresAt")?,
        uploaded_parts: parts("uploadedParts")
            .into_iter()
            .flatten()
            .map(|part| {
                Ok(MultipartUploadedPartWire {
                    part_number: req_number(part, "partNumber", ATTACHMENT)?,
                    byte_length: req_number(part, "byteLength", ATTACHMENT)?,
                    etag: req_str(part, "etag", ATTACHMENT)?.to_owned(),
                })
            })
            .collect::<Result<_, SyncError>>()?,
        initial_part_grants,
    })
}

pub(super) fn parse_part_grant(grant: &Value) -> Result<MultipartPartUploadGrantWire, SyncError> {
    let source = req_value(grant, "source", "part upload grant")?;
    if req_str(source, "kind", ATTACHMENT)? != "signed-url" {
        return Err(SyncError::protocol(
            "part upload source kind must be signed-url",
        ));
    }
    Ok(MultipartPartUploadGrantWire {
        part_number: req_number(grant, "partNumber", ATTACHMENT)?,
        byte_length: req_number(grant, "byteLength", ATTACHMENT)?,
        content_md5: req_str(grant, "contentMd5", ATTACHMENT)?.to_owned(),
        signed_url: req_str(source, "url", ATTACHMENT)?.to_owned(),
        expires_at: req_str(source, "expiresAt", ATTACHMENT)?.to_owned(),
    })
}

pub(crate) fn parse_download_descriptor(
    descriptor: &Value,
    expected_blob_id: &str,
) -> Result<BlobDownloadDescriptorWire, SyncError> {
    let blob_id = req_str(descriptor, "blobId", ATTACHMENT)?;
    if blob_id != expected_blob_id {
        return Err(SyncError::protocol("download descriptor blobId mismatch"));
    }
    let source = req_value(descriptor, "source", "download descriptor")?;
    let source = match req_str(source, "kind", ATTACHMENT)? {
        "signed-url" => BlobDownloadSourceWire::SignedUrl {
            url: req_str(source, "url", ATTACHMENT)?.to_owned(),
            expires_at: req_str(source, "expiresAt", ATTACHMENT)?.to_owned(),
        },
        "api" => BlobDownloadSourceWire::Api,
        other => {
            return Err(SyncError::Protocol(format!(
                "unsupported blob download source kind: {other}"
            )));
        }
    };
    Ok(BlobDownloadDescriptorWire {
        blob_id: blob_id.to_owned(),
        byte_length: req_number(descriptor, "byteLength", ATTACHMENT)?,
        sha256: req_sha256(descriptor, "download descriptor")?,
        source,
    })
}

/// What the keys of a file are sealed for is evidence. If it can't be read, it
/// counts as evidence that fails the check.
fn failed_check(err: SyncError) -> SyncError {
    match err {
        SyncError::Protocol(message) => SyncError::Crypto(message),
        other => other,
    }
}

/// Reads the list `targets` of `owner` strictly, to compute its hash.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if any entry is malformed or missing a field.
pub(super) fn parse_blob_target_refs(
    owner: &Value,
    label: &str,
) -> Result<Vec<BlobContentKeyTargetRef>, SyncError> {
    let read = |target: &Value| {
        let text = |field| req_str(target, field, label).map(str::to_owned);
        Ok(BlobContentKeyTargetRef {
            binding_id: text("bindingId")?,
            document_id: text("documentId")?,
            container_id: text("containerId")?,
            container_manifest_hash: text("containerManifestHash")?,
            container_key_epoch_id: text("containerKeyEpochId")?,
            container_key_epoch: req_epoch(target, "containerKeyEpoch", label)?,
        })
    };
    let targets = req_array(owner, "targets", label);
    targets
        .and_then(|targets| targets.iter().map(read).collect())
        .map_err(failed_check)
}

/// Parses a raw `blobKekTargets` / `writeAuthorization` JSON projection into
/// a typed [`BlobKekTargetsWire`] ready for cryptographic verification.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on missing or malformed projection fields.
pub(super) fn parse_blob_kek_targets_wire(
    projection: &Value,
) -> Result<BlobKekTargetsWire, SyncError> {
    let label = "blobKekTargets";
    let text = |field| {
        let text = req_str(projection, field, label).map_err(failed_check)?;
        Ok::<_, SyncError>(text.to_owned())
    };
    let texts = |field| {
        let texts = req_strings(projection, field, label).map_err(failed_check)?;
        Ok::<_, SyncError>(texts.into_iter().map(str::to_owned).collect())
    };
    Ok(BlobKekTargetsWire {
        blob_id: text("blobId")?,
        organization_id: text("organizationId")?,
        active_binding_ids: texts("activeBindingIds")?,
        document_manifest_hashes: texts("documentManifestHashes")?,
        linked_container_manifest_hashes: texts("linkedContainerManifestHashes")?,
        linked_container_key_epoch_ids: texts("linkedContainerKeyEpochIds")?,
        blob_key_target_hash: text("blobKeyTargetHash")?,
        blob_access_manifest_hash: text("blobAccessManifestHash")?,
        targets: parse_blob_target_refs(projection, label)?,
    })
}

/// Parses raw `contentKeyBundle.targets` JSON objects into typed
/// [`BlobWrappedKeyTarget`] entries for blob DEK unwrapping.
#[must_use]
pub(crate) fn parse_blob_wrapped_key_targets(targets: &[Value]) -> Vec<BlobWrappedKeyTarget> {
    let mut parsed = Vec::with_capacity(targets.len());
    for entry in targets {
        let (Some(binding_id), Some(document_id)) = (
            opt_string(entry, "bindingId"),
            opt_string(entry, "documentId"),
        ) else {
            continue;
        };
        let metadata = entry.get("wrappingMetadata");
        let metadata = |field| metadata.and_then(|metadata| opt_string(metadata, field));
        parsed.push(BlobWrappedKeyTarget {
            binding_id,
            document_id,
            container_id: opt_string(entry, "containerId"),
            container_key_epoch_id: opt_string(entry, "containerKeyEpochId"),
            wrapped_key: opt_string(entry, "wrappedKey"),
            suite: metadata("suite"),
            kem_ciphertext: metadata("kemCipherText"),
        });
    }
    parsed
}

/// Extracts `(userId, deviceId, keyFingerprint)` from a signed attachment
/// event or write-header JSON object into a typed [`WriterKeyIdentity`].
///
/// # Errors
/// Returns [`SyncError::Crypto`] if any identity field is missing.
pub(in crate::sync) fn parse_signer_identity_from_json(
    obj: &Value,
    fields: (&str, &str, &str),
) -> Result<WriterKeyIdentity, SyncError> {
    let text = |field| {
        let text = obj.get(field).and_then(Value::as_str);
        text.ok_or_else(|| SyncError::Crypto(format!("attachment artifact missing {field}")))
    };
    Ok(WriterKeyIdentity::new(
        text(fields.0)?,
        text(fields.1)?,
        text(fields.2)?,
    ))
}

/// Extracts the document manifest hash and linked container IDs from
/// [`DocumentWriteAuthorizationEvidence`] for anchor checks.
pub(super) fn parse_document_manifest_anchor(
    doc_auth: &DocumentWriteAuthorizationEvidence,
) -> DocumentManifestAnchor {
    let manifest_hash = opt_string(&doc_auth.document_manifest, "manifestHash");
    let linked_container_ids = doc_auth
        .document_manifest
        .get("state")
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| StringSet::from_iter(arr.iter().filter_map(Value::as_str).map(str::to_owned)))
        .unwrap_or_default();
    DocumentManifestAnchor {
        manifest_hash,
        linked_container_ids,
    }
}

/// Extracts container manifest hash chains from a serialized scoped
/// `documentAuthorization` JSON object (`{ containers, chains }`).
///
/// Any chain with a non-array entry, invalid/out-of-range container index, or
/// missing `manifestHash` is discarded completely so a dropped leaf cannot
/// promote an ancestor to leaf position.
pub(super) fn parse_container_manifest_chains(doc_auth_json: &Value) -> Vec<Vec<String>> {
    let containers = doc_auth_json
        .get("containers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let Some(chains) = doc_auth_json.get("chains").and_then(Value::as_array) else {
        return Vec::new();
    };
    chains
        .iter()
        .filter_map(|chain| {
            let items = chain.as_array()?;
            items
                .iter()
                .map(|v| {
                    let idx = usize::try_from(v.as_u64()?).ok()?;
                    containers
                        .get(idx)?
                        .get("manifestHash")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect::<Option<Vec<String>>>()
        })
        .collect()
}

/// Parses `dependencyManifestHashes` strictly from a `WriteHeader` JSON object,
/// rejecting missing/non-array fields and non-string or empty entries.
pub(super) fn parse_write_header_dependency_hashes(header: &Value) -> Result<Vec<&str>, SyncError> {
    let label = "attachment blob writeHeader";
    req_strings(header, "dependencyManifestHashes", label).map_err(failed_check)
}

#[cfg(test)]
#[path = "wire_parse_tests.rs"]
mod tests;
