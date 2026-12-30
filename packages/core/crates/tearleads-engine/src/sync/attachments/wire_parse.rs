//! Strict JSON response parsers for multipart stage, part-upload grant,
//! attachment summary (with `writeAuthorization.targets` refill), and download
//! descriptor responses.

use serde_json::{Map, Value};

use super::super::{SyncError, is_sha256_hex};
use super::wire_types::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    MultipartPartUploadGrantWire, MultipartStageStatusWire, MultipartUploadedPartWire,
    RecoverableBlobAttachmentSummaryWire,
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
