//! The requests that stage a file, bind it and detach it, and the checks of the
//! answers. The blocking upload and the step machine share them.

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpHeader, HttpResponse};

use super::envelope::BlobEncryptionPlan;
use super::parts::MAX_MULTIPART_BLOB_PART_BYTES;
use super::upload_stage::is_part_grant_fresh;
use super::wire_parse::{parse_multipart_stage, parse_part_grant};
use super::wire_types::{
    BlobAttachmentSummaryWire, MAX_MULTIPART_FIRST_PARTS, MultipartFirstPartRequest,
    MultipartPartUploadGrantWire, MultipartStageStatusWire,
};
use crate::sync::transport::error::find_header;
use crate::sync::{SyncError, validate_path_segment};

pub(crate) const STAGES_PATH: &str = "/blobs/stages/multipart";

pub(crate) fn stage_path(stage_id: &str) -> Result<String, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    Ok(format!("{STAGES_PATH}/{stage_id}"))
}

/// The body that opens a stage for the encrypted bytes of `plan`.
pub(crate) fn open_stage_body(
    plan: &BlobEncryptionPlan,
    first_parts: &[MultipartFirstPartRequest],
) -> Result<Value, SyncError> {
    if first_parts.is_empty() || first_parts.len() > MAX_MULTIPART_FIRST_PARTS {
        return Err(SyncError::Protocol(format!(
            "multipart stage initiation requires 1..={MAX_MULTIPART_FIRST_PARTS} firstParts"
        )));
    }
    let first_parts = first_parts.iter().map(|part| {
        crate::json_obj! {
            "partNumber": part.part_number,
            "byteLength": part.byte_length,
            "contentMd5": &part.content_md5,
        }
    });
    Ok(crate::json_obj! {
        "organizationId": &plan.organization_id,
        "byteLength": plan.encrypted_byte_length,
        "sha256": &plan.encrypted_sha256,
        "firstParts": first_parts.collect::<Vec<Value>>(),
    })
}

fn is_stage_of(stage: &MultipartStageStatusWire, plan: &BlobEncryptionPlan) -> bool {
    stage.organization_id == plan.organization_id
        && stage.byte_length == plan.encrypted_byte_length
        && stage.sha256 == plan.encrypted_sha256
}

/// Reads the answer to [`open_stage_body`].
pub(crate) fn read_opened_stage(
    resp: &Value,
    plan: &BlobEncryptionPlan,
) -> Result<MultipartStageStatusWire, SyncError> {
    let stage = parse_multipart_stage(resp, false)?;
    if !is_stage_of(&stage, plan) {
        return Err(SyncError::protocol(
            "multipart blob stage initiation response disagrees with request",
        ));
    }
    Ok(stage)
}

/// Reads the state of a stage that was opened for `plan` earlier.
pub(crate) fn read_resumed_stage(
    resp: &Value,
    stage_id: &str,
    plan: &BlobEncryptionPlan,
) -> Result<MultipartStageStatusWire, SyncError> {
    let stage = parse_multipart_stage(resp, true)?;
    if stage.stage_id != stage_id || !is_stage_of(&stage, plan) {
        return Err(SyncError::protocol(
            "multipart blob resume stage response disagrees with persisted metadata",
        ));
    }
    Ok(stage)
}

/// An encrypted part that `stage` still misses.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PartUpload<'a> {
    pub(crate) stage: &'a MultipartStageStatusWire,
    pub(crate) part_number: u32,
    pub(crate) byte_length: usize,
    pub(crate) content_md5: &'a str,
}

impl<'a> PartUpload<'a> {
    fn is_granted_by(&self, grant: &MultipartPartUploadGrantWire) -> bool {
        grant.part_number == self.part_number
            && grant.byte_length == self.byte_length
            && grant.content_md5 == self.content_md5
    }

    /// The grant for this part that came with the stage, unless it is about to expire.
    pub(crate) fn early_grant(&self, now_ms: u64) -> Option<&'a MultipartPartUploadGrantWire> {
        let mut grants = self.stage.initial_part_grants.iter();
        grants.find(|grant| self.is_granted_by(grant) && is_part_grant_fresh(grant, now_ms))
    }

    /// The path and the body of the request for a grant.
    pub(crate) fn grant_request(&self) -> Result<(String, Value), SyncError> {
        let stage_path = stage_path(&self.stage.stage_id)?;
        let (number, length) = (self.part_number, self.byte_length);
        if number == 0 || length == 0 || length > MAX_MULTIPART_BLOB_PART_BYTES {
            return Err(SyncError::protocol("invalid multipart part parameters"));
        }
        let body = crate::json_obj! {
            "uploadId": &self.stage.upload_id,
            "byteLength": length,
            "contentMd5": self.content_md5,
        };
        Ok((format!("{stage_path}/parts/{number}/upload"), body))
    }

    /// Reads the answer to [`Self::grant_request`].
    pub(crate) fn read_grant(
        &self,
        resp: &Value,
    ) -> Result<MultipartPartUploadGrantWire, SyncError> {
        let names = |field: &str, id: &str| resp.get(field).and_then(Value::as_str) == Some(id);
        if !names("stageId", &self.stage.stage_id) || !names("uploadId", &self.stage.upload_id) {
            return Err(SyncError::protocol(
                "part upload grant stage/upload mismatch",
            ));
        }
        let grant = parse_part_grant(resp)?;
        if !self.is_granted_by(&grant) {
            return Err(SyncError::protocol("part upload grant metadata mismatch"));
        }
        Ok(grant)
    }
}

/// The headers of the `PUT` that sends a part to the object store. The signed URL
/// must not see the bearer token.
pub(crate) fn part_put_headers(
    grant: &MultipartPartUploadGrantWire,
    part: &[u8],
) -> Result<[HttpHeader; 1], SyncError> {
    if part.len() != grant.byte_length {
        return Err(SyncError::protocol("multipart part byte length mismatch"));
    }
    Ok([HttpHeader {
        name: "Content-MD5".to_owned(),
        value: grant.content_md5.clone(),
    }])
}

/// The object store names an `ETag` for each part that it has stored.
pub(crate) fn assert_part_stored(resp: &HttpResponse) -> Result<(), SyncError> {
    match find_header(&resp.headers, "etag") {
        Some(etag) if !etag.trim().is_empty() => Ok(()),
        _ => Err(SyncError::protocol("signed part PUT response missing ETag")),
    }
}

pub(crate) fn bind_path(blob_id: &str) -> Result<String, SyncError> {
    validate_path_segment(blob_id, "blobId")?;
    Ok(format!("/blobs/{blob_id}/attachment-bindings"))
}

pub(crate) fn detach_path(binding: &BlobAttachmentSummaryWire) -> Result<String, SyncError> {
    let bindings = bind_path(&binding.blob_id)?;
    validate_path_segment(&binding.binding_id, "bindingId")?;
    Ok(format!("{bindings}/{}/detach", binding.binding_id))
}

/// Names the version of the document that a bind or detach request relies on.
pub(crate) fn insert_document_version(
    request: &mut Map<String, Value>,
    version_vector: &str,
    processed_through: Option<&str>,
) {
    let _ = request.insert("documentVersionVector".to_owned(), version_vector.into());
    if let Some(update_id) = processed_through {
        let _ = request.insert("processedThroughUpdateId".to_owned(), update_id.into());
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]
#[path = "requests_wire_tests.rs"]
mod tests;
