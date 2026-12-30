//! HTTP transport helpers for attachment staging, bind/detach, listing, and download.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpHeader, HttpPort, StoragePort};
use tearleads_core::hash::sha256_bytes;

use super::super::error::find_header;
use super::super::http::SyncHttpClient;
use super::super::{SyncError, hex_lower, validate_path_segment};
use super::parts::MAX_MULTIPART_BLOB_PART_BYTES;
use super::wire_parse::{
    parse_attachment_summary, parse_download_descriptor, parse_multipart_stage, parse_part_grant,
    req_str,
};
use super::wire_types::{
    BlobAttachmentBindAck, BlobAttachmentDetachAck, BlobAttachmentSummaryWire,
    BlobDownloadDescriptorWire, BlobDownloadSourceWire, MAX_MULTIPART_FIRST_PARTS,
    MultipartFirstPartRequest, MultipartPartUploadGrantWire, MultipartStageStatusWire,
};

/// Calls `POST /blobs/stages/multipart` and validates echoed organization, size, and SHA-256.
///
/// # Errors
/// Returns [`SyncError`] on invalid request, HTTP failure, or response mismatch.
pub fn initiate_multipart_blob_stage<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    byte_length: u64,
    sha256: &str,
    first_parts: &[MultipartFirstPartRequest],
) -> Result<MultipartStageStatusWire, SyncError> {
    if first_parts.is_empty() || first_parts.len() > MAX_MULTIPART_FIRST_PARTS {
        return Err(SyncError::Protocol(format!(
            "multipart stage initiation requires 1..={MAX_MULTIPART_FIRST_PARTS} firstParts"
        )));
    }
    let parts_json: Vec<Value> = first_parts
        .iter()
        .map(|p| {
            crate::json_obj! {
                "partNumber": p.part_number,
                "byteLength": p.byte_length,
                "contentMd5": &p.content_md5,
            }
        })
        .collect();
    let resp = client.post_json(
        "/blobs/stages/multipart",
        Some(&crate::json_obj! {
            "organizationId": organization_id,
            "byteLength": byte_length,
            "sha256": sha256,
            "firstParts": parts_json,
        }),
        true,
    )?;
    let stage = parse_multipart_stage(&resp, false)?;
    if stage.organization_id != organization_id
        || stage.byte_length != byte_length
        || stage.sha256 != sha256
    {
        return Err(SyncError::protocol(
            "multipart blob stage initiation response disagrees with request",
        ));
    }
    Ok(stage)
}

/// Calls `GET /blobs/stages/multipart/{stageId}` and validates echoed stage identity and bytes.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure or mismatch.
pub fn get_multipart_blob_stage<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
    expected_org_id: &str,
    expected_byte_length: u64,
    expected_sha256: &str,
) -> Result<MultipartStageStatusWire, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    let resp = client.get_json(&format!("/blobs/stages/multipart/{stage_id}"), true)?;
    let stage = parse_multipart_stage(&resp, true)?;
    if stage.stage_id != stage_id
        || stage.organization_id != expected_org_id
        || stage.byte_length != expected_byte_length
        || stage.sha256 != expected_sha256
    {
        return Err(SyncError::protocol(
            "multipart blob resume stage response disagrees with persisted metadata",
        ));
    }
    Ok(stage)
}

/// Calls `POST /blobs/stages/multipart/{stageId}/parts/{partNumber}/upload` to mint a signed URL.
///
/// # Errors
/// Returns [`SyncError`] on invalid bounds, HTTP failure, or echoed-field mismatch.
pub fn request_multipart_part_upload_grant<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
    upload_id: &str,
    part_number: u32,
    byte_length: usize,
    content_md5: &str,
) -> Result<MultipartPartUploadGrantWire, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    if part_number == 0 || byte_length == 0 || byte_length > MAX_MULTIPART_BLOB_PART_BYTES {
        return Err(SyncError::protocol("invalid multipart part parameters"));
    }
    let path = format!("/blobs/stages/multipart/{stage_id}/parts/{part_number}/upload");
    let resp = client.post_json(
        &path,
        Some(&crate::json_obj! {
            "uploadId": upload_id,
            "byteLength": byte_length,
            "contentMd5": content_md5,
        }),
        true,
    )?;
    if resp.get("stageId").and_then(Value::as_str) != Some(stage_id)
        || resp.get("uploadId").and_then(Value::as_str) != Some(upload_id)
    {
        return Err(SyncError::protocol(
            "part upload grant stage/upload mismatch",
        ));
    }
    let grant = parse_part_grant(&resp)?;
    if grant.part_number != part_number
        || grant.byte_length != byte_length
        || grant.content_md5 != content_md5
    {
        return Err(SyncError::protocol("part upload grant metadata mismatch"));
    }
    Ok(grant)
}

/// Uploads one encrypted part directly to the presigned object-store URL with
/// `Content-MD5` and WITHOUT attaching any Tearleads Bearer credential.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure or missing `ETag` response header.
pub fn upload_multipart_part_to_signed_url<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    grant: &MultipartPartUploadGrantWire,
    part_bytes: Vec<u8>,
) -> Result<String, SyncError> {
    if part_bytes.len() != grant.byte_length {
        return Err(SyncError::protocol("multipart part byte length mismatch"));
    }
    let resp = client.put_raw_absolute(
        &grant.signed_url,
        &[HttpHeader {
            name: "Content-MD5".to_owned(),
            value: grant.content_md5.clone(),
        }],
        part_bytes,
    )?;
    find_header(&resp.headers, "etag")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| SyncError::protocol("signed part PUT response missing ETag"))
}

/// Calls `POST /blobs/{blobId}/attachment-bindings` and parses the hash-only ack.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error or malformed ack.
pub fn post_blob_attachment_bind<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_id: &str,
    request_body: &Value,
) -> Result<BlobAttachmentBindAck, SyncError> {
    validate_path_segment(blob_id, "blobId")?;
    let resp = client.post_json_verified(
        storage,
        &format!("/blobs/{blob_id}/attachment-bindings"),
        Some(request_body),
        true,
    )?;
    parse_blob_attachment_bind_ack(&resp)
}

pub(crate) fn parse_blob_attachment_bind_ack(
    resp: &Value,
) -> Result<BlobAttachmentBindAck, SyncError> {
    let obj = resp
        .as_object()
        .ok_or_else(|| SyncError::protocol("bind ack must be object"))?;
    let ep_u64 = obj
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("bind ack missing contentKeyEpoch"))?;
    Ok(BlobAttachmentBindAck {
        binding_id: req_str(obj, "bindingId")?.to_owned(),
        blob_id: req_str(obj, "blobId")?.to_owned(),
        document_id: req_str(obj, "documentId")?.to_owned(),
        slot_id: req_str(obj, "slotId")?.to_owned(),
        previous_binding_id: obj
            .get("previousBindingId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        document_manifest_hash: req_str(obj, "documentManifestHash")?.to_owned(),
        blob_access_manifest_hash: req_str(obj, "blobAccessManifestHash")?.to_owned(),
        blob_key_target_hash: req_str(obj, "blobKeyTargetHash")?.to_owned(),
        content_key_epoch: u32::try_from(ep_u64)
            .map_err(|_| SyncError::protocol("bind ack epoch exceeds u32"))?,
        event_hash: req_str(obj, "eventHash")?.to_owned(),
        write_header_hash: req_str(obj, "writeHeaderHash")?.to_owned(),
        document_sync: obj.get("documentSync").cloned(),
    })
}

/// Calls `POST /blobs/{blobId}/attachment-bindings/{bindingId}/detach` and validates echoed IDs.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure or echoed-field mismatch.
pub fn post_blob_attachment_detach<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_id: &str,
    binding_id: &str,
    expected_document_id: &str,
    expected_slot_id: &str,
    request_body: &Value,
) -> Result<BlobAttachmentDetachAck, SyncError> {
    validate_path_segment(blob_id, "blobId")?;
    validate_path_segment(binding_id, "bindingId")?;
    let path = format!("/blobs/{blob_id}/attachment-bindings/{binding_id}/detach");
    let resp = client.post_json_verified(storage, &path, Some(request_body), true)?;
    verify_blob_attachment_detach_ack(
        &resp,
        blob_id,
        binding_id,
        expected_document_id,
        expected_slot_id,
    )
}

pub(crate) fn verify_blob_attachment_detach_ack(
    resp: &Value,
    blob_id: &str,
    binding_id: &str,
    expected_document_id: &str,
    expected_slot_id: &str,
) -> Result<BlobAttachmentDetachAck, SyncError> {
    let obj = resp
        .as_object()
        .ok_or_else(|| SyncError::protocol("detach ack must be object"))?;
    let ack = BlobAttachmentDetachAck {
        binding_id: req_str(obj, "bindingId")?.to_owned(),
        blob_id: req_str(obj, "blobId")?.to_owned(),
        document_id: req_str(obj, "documentId")?.to_owned(),
        slot_id: req_str(obj, "slotId")?.to_owned(),
    };
    if ack.binding_id != binding_id
        || ack.blob_id != blob_id
        || ack.document_id != expected_document_id
        || ack.slot_id != expected_slot_id
    {
        return Err(SyncError::protocol(
            "attachment detach response did not match request",
        ));
    }
    Ok(ack)
}

/// Calls `GET /documents/{documentId}/attachments`, refilling omitted
/// `writeAuthorization.targets` ONLY when `writeAuthorization.blobKeyTargetHash`
/// equals `blobKekTargets.blobKeyTargetHash`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure or malformed summary entry.
pub fn list_document_attachments<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
) -> Result<Vec<BlobAttachmentSummaryWire>, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let resp = client.get_json_verified(
        storage,
        &format!("/documents/{document_id}/attachments"),
        true,
    )?;
    parse_document_attachments_list(&resp)
}

pub(crate) fn parse_document_attachments_list(
    resp: &Value,
) -> Result<Vec<BlobAttachmentSummaryWire>, SyncError> {
    let arr = resp
        .as_object()
        .and_then(|obj| obj.get("attachments"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::protocol(
                "document attachments response must be object with attachments array",
            )
        })?;
    let mut out = Vec::with_capacity(arr.len());
    let mut seen_slots = tearleads_core::canonical::StringSet::new();
    for entry in arr {
        let item = parse_attachment_summary(entry)?;
        if !seen_slots.insert(item.slot_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate slotId '{}' in document attachments response",
                item.slot_id
            )));
        }
        out.push(item);
    }
    Ok(out)
}

/// Calls `GET /blobs/{blobId}/download` and fetches raw encrypted blob bytes
/// (unauthenticated for `signed-url`, authenticated `/blobs/{blobId}/bytes` for `api`),
/// enforcing `max_encrypted_bytes`, exact `byteLength`, and SHA-256.
///
/// Note: [`HttpPort`] currently returns buffered `Vec<u8>` bodies, so
/// `max_encrypted_bytes` is checked against the descriptor metadata before
/// downloading and again against the received payload; mid-stream transfer
/// cancellation pairs with Stage 4B's streaming `HttpPort`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, size cap exceeded, or length/SHA-256 mismatch.
pub fn download_encrypted_blob_bytes<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    blob_id: &str,
    max_encrypted_bytes: Option<u64>,
) -> Result<(BlobDownloadDescriptorWire, Vec<u8>), SyncError> {
    validate_path_segment(blob_id, "blobId")?;
    let desc_resp = client.get_json(&format!("/blobs/{blob_id}/download"), true)?;
    let desc = parse_download_descriptor(&desc_resp, blob_id)?;
    if let Some(limit) = max_encrypted_bytes
        && desc.byte_length > limit
    {
        return Err(SyncError::Protocol(format!(
            "blob {blob_id} size {} exceeds max expected encrypted bytes {limit}",
            desc.byte_length
        )));
    }
    let raw_resp = match &desc.source {
        BlobDownloadSourceWire::SignedUrl { url, .. } => client.get_raw_bytes(url, false)?,
        BlobDownloadSourceWire::Api => {
            client.get_raw_bytes(&format!("/blobs/{blob_id}/bytes"), true)?
        }
    };
    let actual_len = u64::try_from(raw_resp.body.len()).unwrap_or(u64::MAX);
    if let Some(limit) = max_encrypted_bytes
        && actual_len > limit
    {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {blob_id} size {actual_len} exceeds max expected encrypted bytes {limit}"
        )));
    }
    if actual_len != desc.byte_length {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {blob_id} byte length mismatch"
        )));
    }
    if matches!(desc.source, BlobDownloadSourceWire::Api)
        && let Some(hdr_sha) = find_header(&raw_resp.headers, "x-tearleads-blob-sha256")
        && hdr_sha.trim() != desc.sha256
    {
        return Err(SyncError::protocol("X-Tearleads-Blob-Sha256 mismatch"));
    }
    if hex_lower(&sha256_bytes(&raw_resp.body)) != desc.sha256 {
        return Err(SyncError::Crypto(format!(
            "downloaded blob {blob_id} sha256 mismatch"
        )));
    }
    Ok((desc, raw_resp.body))
}
