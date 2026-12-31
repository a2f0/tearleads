//! Strict JSON response parsers for multipart stage, part-upload grant,
//! attachment summary (with `writeAuthorization.targets` refill), and download
//! descriptor responses.

use serde_json::{Map, Value};
use tearleads_core::canonical::StringSet;

use super::super::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use super::super::{SyncError, is_sha256_hex};
use super::keys::BlobContentKeyTargetRef;
use super::wire_types::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    BlobKekTargetsWire, BlobWrappedKeyTarget, DocumentManifestAnchor, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, MultipartUploadedPartWire, RecoverableBlobAttachmentSummaryWire,
};

pub(super) fn parse_attachment_summary(
    entry: &Value,
) -> Result<BlobAttachmentSummaryWire, SyncError> {
    let obj = entry
        .as_object()
        .ok_or_else(|| SyncError::protocol("attachment summary must be object"))?;
    let blob_kek_targets = req_val(obj, "blobKekTargets")?;
    let mut write_auth = req_val(obj, "writeAuthorization")?;
    refill_write_authorization_targets(&mut write_auth, &blob_kek_targets)?;
    let ckb = req_val(obj, "contentKeyBundle")?;
    let ep_u64 = ckb
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing contentKeyEpoch"))?;
    Ok(BlobAttachmentSummaryWire {
        binding_id: req_str(obj, "bindingId")?.to_owned(),
        blob_id: req_str(obj, "blobId")?.to_owned(),
        slot_id: req_str(obj, "slotId")?.to_owned(),
        previous_binding_id: obj
            .get("previousBindingId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        document_manifest_hash: req_str(obj, "documentManifestHash")?.to_owned(),
        binding_event: req_val(obj, "bindingEvent")?,
        write_header: req_val(obj, "writeHeader")?,
        blob_kek_targets,
        write_authorization: write_auth,
        content_key_bundle: ckb,
        content_key_epoch: u32::try_from(ep_u64)
            .map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?,
        bytes_missing: obj
            .get("bytesMissing")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

pub(crate) fn parse_recoverable_document_attachments_list(
    resp: &Value,
) -> Result<Vec<RecoverableBlobAttachmentSummaryWire>, SyncError> {
    let arr = resp
        .as_object()
        .and_then(|obj| obj.get("attachments"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::protocol(
                "recoverable document attachments response must be object with attachments array",
            )
        })?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry
            .as_object()
            .ok_or_else(|| SyncError::protocol("recoverable attachment summary must be object"))?;
        let detached_at = req_str(obj, "detachedAt")?.to_owned();
        let summary = parse_attachment_summary(entry)?;
        out.push(RecoverableBlobAttachmentSummaryWire {
            summary,
            detached_at,
        });
    }
    Ok(out)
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

pub(crate) fn parse_multipart_stage(
    val: &Value,
    require_completed: bool,
) -> Result<MultipartStageStatusWire, SyncError> {
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::protocol("multipart stage response must be object"))?;
    let sha256 = req_str(obj, "sha256")?.to_owned();
    if !is_sha256_hex(&sha256) {
        return Err(SyncError::protocol("multipart stage sha256 invalid"));
    }
    let completed = match obj.get("completed").and_then(Value::as_bool) {
        Some(b) => b,
        None if !require_completed => false,
        None => {
            return Err(SyncError::protocol(
                "multipart stage status missing completed",
            ));
        }
    };
    let mut uploaded_parts = Vec::new();
    if let Some(arr) = obj.get("uploadedParts").and_then(Value::as_array) {
        for p in arr {
            let po = p
                .as_object()
                .ok_or_else(|| SyncError::protocol("uploadedPart must be object"))?;
            uploaded_parts.push(MultipartUploadedPartWire {
                part_number: u32::try_from(req_u64(po, "partNumber")?)
                    .map_err(|_| SyncError::protocol("partNumber overflow"))?,
                byte_length: usize::try_from(req_u64(po, "byteLength")?)
                    .map_err(|_| SyncError::protocol("byteLength overflow"))?,
                etag: req_str(po, "etag")?.to_owned(),
            });
        }
    }
    let mut initial_part_grants = Vec::new();
    if let Some(arr) = obj.get("partUploads").and_then(Value::as_array) {
        for g in arr {
            let grant = parse_part_grant(g)?;
            if let Some(slot) = initial_part_grants.iter_mut().find(
                |existing: &&mut MultipartPartUploadGrantWire| {
                    existing.part_number == grant.part_number
                },
            ) {
                *slot = grant;
            } else {
                initial_part_grants.push(grant);
            }
        }
    }
    Ok(MultipartStageStatusWire {
        stage_id: req_str(obj, "stageId")?.to_owned(),
        upload_id: req_str(obj, "uploadId")?.to_owned(),
        organization_id: req_str(obj, "organizationId")?.to_owned(),
        byte_length: req_u64(obj, "byteLength")?,
        sha256,
        completed,
        expires_at: req_str(obj, "expiresAt")?.to_owned(),
        uploaded_parts,
        initial_part_grants,
    })
}

pub(crate) fn parse_part_grant(val: &Value) -> Result<MultipartPartUploadGrantWire, SyncError> {
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::protocol("part upload grant must be object"))?;
    let src = obj
        .get("source")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("part upload grant missing source"))?;
    if req_str(src, "kind")? != "signed-url" {
        return Err(SyncError::protocol(
            "part upload source kind must be signed-url",
        ));
    }
    Ok(MultipartPartUploadGrantWire {
        part_number: u32::try_from(req_u64(obj, "partNumber")?)
            .map_err(|_| SyncError::protocol("partNumber overflow"))?,
        byte_length: usize::try_from(req_u64(obj, "byteLength")?)
            .map_err(|_| SyncError::protocol("byteLength overflow"))?,
        content_md5: req_str(obj, "contentMd5")?.to_owned(),
        signed_url: req_str(src, "url")?.to_owned(),
        expires_at: req_str(src, "expiresAt")?.to_owned(),
    })
}

pub(crate) fn parse_download_descriptor(
    val: &Value,
    expected_blob_id: &str,
) -> Result<BlobDownloadDescriptorWire, SyncError> {
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::protocol("download descriptor must be object"))?;
    let blob_id = req_str(obj, "blobId")?;
    if blob_id != expected_blob_id {
        return Err(SyncError::protocol("download descriptor blobId mismatch"));
    }
    let sha256 = req_str(obj, "sha256")?.to_owned();
    if !is_sha256_hex(&sha256) {
        return Err(SyncError::protocol("download descriptor sha256 invalid"));
    }
    let src = obj
        .get("source")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("download descriptor missing source"))?;
    let source = match req_str(src, "kind")? {
        "signed-url" => BlobDownloadSourceWire::SignedUrl {
            url: req_str(src, "url")?.to_owned(),
            expires_at: req_str(src, "expiresAt")?.to_owned(),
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
        byte_length: req_u64(obj, "byteLength")?,
        sha256,
        source,
    })
}

#[inline(never)]
pub(super) fn req_val(obj: &Map<String, Value>, key: &str) -> Result<Value, SyncError> {
    obj.get(key)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("attachment wire payload missing {key}")))
}

#[inline(never)]
pub(super) fn req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("attachment wire payload missing {key}")))
}

#[inline(never)]
fn req_u64(obj: &Map<String, Value>, key: &str) -> Result<u64, SyncError> {
    obj.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol(format!("attachment wire payload missing u64 {key}")))
}

#[inline(never)]
fn req_crypto_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Crypto(format!("attachment payload missing {key}")))
}

#[inline(never)]
fn req_crypto_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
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

/// Parses a slice of `BlobContentKeyTarget` wire JSON objects strictly for
/// target-hash verification.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if any entry is malformed or missing a field.
pub(super) fn parse_blob_target_refs(
    raw_targets: &[Value],
    context: &str,
) -> Result<Vec<BlobContentKeyTargetRef>, SyncError> {
    let mut targets = Vec::with_capacity(raw_targets.len());
    for entry in raw_targets {
        let t = entry
            .as_object()
            .ok_or_else(|| SyncError::Crypto(format!("{context} target must be object")))?;
        let ep_u64 = t
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SyncError::Crypto(format!("{context} target invalid containerKeyEpoch"))
            })?;
        targets.push(BlobContentKeyTargetRef {
            binding_id: req_crypto_str(t, "bindingId")?.to_owned(),
            document_id: req_crypto_str(t, "documentId")?.to_owned(),
            container_id: req_crypto_str(t, "containerId")?.to_owned(),
            container_manifest_hash: req_crypto_str(t, "containerManifestHash")?.to_owned(),
            container_key_epoch_id: req_crypto_str(t, "containerKeyEpochId")?.to_owned(),
            container_key_epoch: u32::try_from(ep_u64)
                .map_err(|_| SyncError::crypto("containerKeyEpoch exceeds u32"))?,
        });
    }
    Ok(targets)
}

/// Parses a raw `blobKekTargets` / `writeAuthorization` JSON projection into
/// a typed [`BlobKekTargetsWire`] ready for cryptographic verification.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on missing or malformed projection fields.
pub(super) fn parse_blob_kek_targets_wire(
    projection: &Value,
) -> Result<BlobKekTargetsWire, SyncError> {
    let obj = projection
        .as_object()
        .ok_or_else(|| SyncError::crypto("blobKekTargets must be JSON object"))?;
    let raw_targets = obj
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::crypto("blobKekTargets missing targets array"))?;
    Ok(BlobKekTargetsWire {
        blob_id: req_crypto_str(obj, "blobId")?.to_owned(),
        organization_id: req_crypto_str(obj, "organizationId")?.to_owned(),
        active_binding_ids: req_crypto_str_vec(obj, "activeBindingIds")?,
        document_manifest_hashes: req_crypto_str_vec(obj, "documentManifestHashes")?,
        linked_container_manifest_hashes: req_crypto_str_vec(obj, "linkedContainerManifestHashes")?,
        linked_container_key_epoch_ids: req_crypto_str_vec(obj, "linkedContainerKeyEpochIds")?,
        claimed_target_hash: req_crypto_str(obj, "blobKeyTargetHash")?.to_owned(),
        claimed_manifest_hash: req_crypto_str(obj, "blobAccessManifestHash")?.to_owned(),
        targets: parse_blob_target_refs(raw_targets, "blob KEK")?,
    })
}

/// Parses raw `contentKeyBundle.targets` JSON objects into typed
/// [`BlobWrappedKeyTarget`] entries for blob DEK unwrapping.
#[must_use]
pub(crate) fn parse_blob_wrapped_key_targets(targets: &[Value]) -> Vec<BlobWrappedKeyTarget> {
    let mut parsed = Vec::with_capacity(targets.len());
    for entry in targets {
        let (Some(binding_id), Some(document_id)) = (
            entry.get("bindingId").and_then(Value::as_str),
            entry.get("documentId").and_then(Value::as_str),
        ) else {
            continue;
        };
        let meta = entry.get("wrappingMetadata").and_then(Value::as_object);
        parsed.push(BlobWrappedKeyTarget {
            binding_id: binding_id.to_owned(),
            document_id: document_id.to_owned(),
            container_id: entry
                .get("containerId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            container_key_epoch_id: entry
                .get("containerKeyEpochId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            wrapped_key: entry
                .get("wrappedKey")
                .and_then(Value::as_str)
                .map(str::to_owned),
            suite: meta
                .and_then(|m| m.get("suite"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            kem_ciphertext: meta
                .and_then(|m| m.get("kemCipherText"))
                .and_then(Value::as_str)
                .map(str::to_owned),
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
    Ok(WriterKeyIdentity::new(uid, did, fp))
}

/// Extracts the document manifest hash and linked container IDs from
/// [`DocumentWriteAuthorizationEvidence`] for anchor checks.
pub(super) fn parse_document_manifest_anchor(
    doc_auth: &DocumentWriteAuthorizationEvidence,
) -> DocumentManifestAnchor {
    let manifest_hash = doc_auth
        .document_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        .map(str::to_owned);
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
    header
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::crypto("attachment blob writeHeader missing dependencyManifestHashes")
        })?
        .iter()
        .map(|entry| {
            entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                SyncError::crypto("attachment blob writeHeader has invalid dependency hash")
            })
        })
        .collect()
}

#[cfg(test)]
#[path = "wire_parse_tests.rs"]
mod tests;
