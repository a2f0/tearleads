//! HTTP transport helpers for attachment staging, bind/detach, listing, and download.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::hash::sha256_bytes;

use super::super::error::find_header;
use super::super::http::SyncHttpClient;
use super::super::{SyncError, hex_lower, validate_path_segment};
use super::envelope::BlobEncryptionPlan;
use super::requests_wire::{
    PartUpload, STAGES_PATH, assert_part_stored, bind_path, detach_path, open_stage_body,
    part_put_headers, read_opened_stage, read_resumed_stage, stage_path,
};
use super::wire_parse::{parse_document_attachments_list, parse_download_descriptor};
use super::wire_types::{
    BlobAttachmentBindAck, BlobAttachmentSummaryWire, BlobDownloadDescriptorWire,
    BlobDownloadSourceWire, MultipartFirstPartRequest, MultipartPartUploadGrantWire,
    MultipartStageStatusWire,
};

use crate::sync::transport::fields_parse::{opt_string, req_epoch, req_str};

/// Calls `POST /blobs/stages/multipart`.
pub(super) fn open_stage<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    plan: &BlobEncryptionPlan,
    first_parts: &[MultipartFirstPartRequest],
) -> Result<MultipartStageStatusWire, SyncError> {
    let body = open_stage_body(plan, first_parts)?;
    read_opened_stage(&client.post_json(STAGES_PATH, Some(&body), true)?, plan)
}

/// Calls `GET /blobs/stages/multipart/{stageId}`.
pub(super) fn resume_stage<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
    plan: &BlobEncryptionPlan,
) -> Result<MultipartStageStatusWire, SyncError> {
    let resp = client.get_json(&stage_path(stage_id)?, true)?;
    read_resumed_stage(&resp, stage_id, plan)
}

/// Calls `POST /blobs/stages/multipart/{stageId}/parts/{partNumber}/upload`.
pub(super) fn request_part_grant<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    part: &PartUpload<'_>,
) -> Result<MultipartPartUploadGrantWire, SyncError> {
    let (path, body) = part.grant_request()?;
    part.read_grant(&client.post_json(&path, Some(&body), true)?)
}

/// Sends an encrypted part to the object store, without the bearer token.
pub(super) fn put_part<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    grant: &MultipartPartUploadGrantWire,
    part: Vec<u8>,
) -> Result<(), SyncError> {
    let headers = part_put_headers(grant, &part)?;
    assert_part_stored(&client.put_raw_absolute(&grant.signed_url, &headers, part)?)
}

/// Calls `POST /blobs/{blobId}/attachment-bindings` and parses the hash-only ack.
pub(super) fn post_blob_attachment_bind<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_id: &str,
    request_body: &Value,
) -> Result<BlobAttachmentBindAck, SyncError> {
    let path = bind_path(blob_id)?;
    let resp = client.post_json_verified(storage, &path, Some(request_body), true)?;
    parse_blob_attachment_bind_ack(&resp)
}

pub(crate) fn parse_blob_attachment_bind_ack(
    resp: &Value,
) -> Result<BlobAttachmentBindAck, SyncError> {
    let text = |field| req_str(resp, field, "bind ack").map(str::to_owned);
    Ok(BlobAttachmentBindAck {
        binding_id: text("bindingId")?,
        blob_id: text("blobId")?,
        document_id: text("documentId")?,
        slot_id: text("slotId")?,
        previous_binding_id: opt_string(resp, "previousBindingId"),
        document_manifest_hash: text("documentManifestHash")?,
        blob_access_manifest_hash: text("blobAccessManifestHash")?,
        blob_key_target_hash: text("blobKeyTargetHash")?,
        content_key_epoch: req_epoch(resp, "contentKeyEpoch", "bind ack")?,
        event_hash: text("eventHash")?,
        write_header_hash: text("writeHeaderHash")?,
        document_sync: resp.get("documentSync").cloned(),
    })
}

/// Calls `POST /blobs/{blobId}/attachment-bindings/{bindingId}/detach`.
pub(super) fn post_blob_attachment_detach<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    binding: &BlobAttachmentSummaryWire,
    document_id: &str,
    request_body: &Value,
) -> Result<(), SyncError> {
    let path = detach_path(binding)?;
    let resp = client.post_json_verified(storage, &path, Some(request_body), true)?;
    verify_blob_attachment_detach_ack(&resp, binding, document_id)
}

/// The answer to a detach has to name the `binding` of `document_id` that was detached.
pub(crate) fn verify_blob_attachment_detach_ack(
    resp: &Value,
    binding: &BlobAttachmentSummaryWire,
    document_id: &str,
) -> Result<(), SyncError> {
    for (field, expected) in [
        ("bindingId", binding.binding_id.as_str()),
        ("blobId", &binding.blob_id),
        ("documentId", document_id),
        ("slotId", &binding.slot_id),
    ] {
        if resp.get(field).and_then(Value::as_str) != Some(expected) {
            return Err(SyncError::protocol(
                "attachment detach response did not match request",
            ));
        }
    }
    Ok(())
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
