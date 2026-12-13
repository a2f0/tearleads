//! Bounded single-GET and HTTP `Range` (`206 Partial Content`) download state
//! and ciphertext verification for [`super::step_attach_hydrate::HydrateAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpRequest, HttpResponse};
use tearleads_core::hash::sha256_bytes;

use super::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    DocumentAttachmentSlotIntent,
};
use super::error::find_header;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::{SyncError, hex_lower};

/// Default chunk size (`8 MiB`) for HTTP `Range` downloads from signed URLs so
/// every worker/WASM response stays comfortably under the JSON bridge cap.
pub(super) const HYDRATE_RANGE_CHUNK_BYTES: u64 = 8 * 1024 * 1024;

/// Hard upper bound (`256 MiB`) matching OPFS `MAX_BLOB_BYTES` and
/// `MAX_ENGINE_WASM_PAYLOAD_BYTES` (opted into by WASM hosts via
/// [`super::step_attach::AttachmentSyncStepMachine::with_max_download_bytes`]).
pub const MAX_HYDRATE_BLOB_BYTES: u64 = 256 * 1024 * 1024;

/// Configurable download bounds for [`super::step_attach::AttachmentSyncStepMachine`].
/// Native/CLI hosts leave both optional byte limits `None` (unbounded unless a
/// slot specifies `max_encrypted_bytes`).
#[derive(Debug, Clone, Copy)]
pub(super) struct HydrateDownloadLimits {
    pub(super) range_chunk_bytes: u64,
    pub(super) max_download_bytes: Option<u64>,
    pub(super) unranged_byte_cap: Option<u64>,
}

impl Default for HydrateDownloadLimits {
    fn default() -> Self {
        Self {
            range_chunk_bytes: HYDRATE_RANGE_CHUNK_BYTES,
            max_download_bytes: None,
            unranged_byte_cap: None,
        }
    }
}

pub(super) enum BlobDownloadMode {
    SingleGet,
    Ranged {
        url: String,
        assembled: Vec<u8>,
        next_offset: u64,
        expected_end: u64,
    },
}

pub(super) enum BlobDownloadStep {
    NeedNextChunk {
        req: HttpRequest,
        mode: BlobDownloadMode,
    },
    Done(Vec<u8>),
}

pub(super) fn start_blob_download<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    limits: HydrateDownloadLimits,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
) -> Result<(HttpRequest, BlobDownloadMode), SyncError> {
    if let Some(limit) = slot.max_encrypted_bytes
        && desc.byte_length > limit
    {
        return Err(SyncError::Protocol(format!(
            "blob {} size {} exceeds max expected encrypted bytes {limit}",
            binding.blob_id, desc.byte_length
        )));
    }
    if let Some(limit) = limits.max_download_bytes
        && desc.byte_length > limit
    {
        return Err(SyncError::BlobExceedsHydrationLimit {
            blob_id: binding.blob_id.clone(),
            byte_length: desc.byte_length,
            limit_bytes: limit,
        });
    }
    match &desc.source {
        BlobDownloadSourceWire::SignedUrl { url, .. } => {
            if desc.byte_length > limits.range_chunk_bytes {
                let end = limits
                    .range_chunk_bytes
                    .saturating_sub(1)
                    .min(desc.byte_length.saturating_sub(1));
                let range = format!("bytes=0-{end}");
                let req = deps
                    .env
                    .build_get_raw_bytes_range(url, false, Some(&range))?;
                return Ok((
                    req,
                    BlobDownloadMode::Ranged {
                        url: url.clone(),
                        assembled: Vec::new(),
                        next_offset: 0,
                        expected_end: end,
                    },
                ));
            }
            let req = deps.env.build_get_raw_bytes(url, false)?;
            Ok((req, BlobDownloadMode::SingleGet))
        }
        BlobDownloadSourceWire::Api => {
            if let Some(cap) = limits.unranged_byte_cap
                && desc.byte_length > cap
            {
                return Err(SyncError::BlobExceedsHydrationLimit {
                    blob_id: binding.blob_id.clone(),
                    byte_length: desc.byte_length,
                    limit_bytes: cap,
                });
            }
            let req = deps
                .env
                .build_get_raw_bytes(&format!("/blobs/{}/bytes", binding.blob_id), true)?;
            Ok((req, BlobDownloadMode::SingleGet))
        }
    }
}

pub(super) fn advance_blob_download<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    limits: HydrateDownloadLimits,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
    mode: BlobDownloadMode,
    resp: HttpResponse,
) -> Result<BlobDownloadStep, SyncError> {
    match mode {
        BlobDownloadMode::SingleGet => {
            validate_downloaded_ciphertext(slot, binding, desc, &resp.body, &resp.headers)?;
            Ok(BlobDownloadStep::Done(resp.body))
        }
        BlobDownloadMode::Ranged {
            url,
            mut assembled,
            next_offset,
            expected_end,
        } => {
            if resp.status == 200 && next_offset == 0 {
                validate_downloaded_ciphertext(slot, binding, desc, &resp.body, &resp.headers)?;
                return Ok(BlobDownloadStep::Done(resp.body));
            }
            if resp.status != 206 {
                return Err(SyncError::Protocol(format!(
                    "expected HTTP 206 for ranged download of blob {}, got {}",
                    binding.blob_id, resp.status
                )));
            }
            let expected_len =
                usize::try_from(expected_end.saturating_sub(next_offset).saturating_add(1))
                    .map_err(|_| SyncError::Protocol("ranged chunk length overflow".to_owned()))?;
            if let Some(hdr) = find_header(&resp.headers, "content-range") {
                let expected_cr =
                    format!("bytes {next_offset}-{expected_end}/{}", desc.byte_length);
                if hdr.trim() != expected_cr {
                    return Err(SyncError::Protocol(format!(
                        "blob {} Content-Range mismatch: expected {expected_cr}, got {}",
                        binding.blob_id,
                        hdr.trim()
                    )));
                }
            }
            if resp.body.len() != expected_len {
                return Err(SyncError::Protocol(format!(
                    "blob {} ranged chunk length mismatch: expected {expected_len}, got {}",
                    binding.blob_id,
                    resp.body.len()
                )));
            }
            if assembled.is_empty()
                && let Ok(cap) = usize::try_from(desc.byte_length)
            {
                assembled.reserve_exact(cap);
            }
            assembled.extend_from_slice(&resp.body);
            let new_offset = expected_end.saturating_add(1);
            if new_offset >= desc.byte_length {
                validate_downloaded_ciphertext(slot, binding, desc, &assembled, &[])?;
                return Ok(BlobDownloadStep::Done(assembled));
            }
            let next_end = new_offset
                .saturating_add(limits.range_chunk_bytes)
                .saturating_sub(1)
                .min(desc.byte_length.saturating_sub(1));
            let range = format!("bytes={new_offset}-{next_end}");
            let req = deps
                .env
                .build_get_raw_bytes_range(&url, false, Some(&range))?;
            Ok(BlobDownloadStep::NeedNextChunk {
                req,
                mode: BlobDownloadMode::Ranged {
                    url,
                    assembled,
                    next_offset: new_offset,
                    expected_end: next_end,
                },
            })
        }
    }
}

fn validate_downloaded_ciphertext(
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
    ciphertext: &[u8],
    headers: &[HttpHeader],
) -> Result<(), SyncError> {
    let actual_len = u64::try_from(ciphertext.len()).unwrap_or(u64::MAX);
    if let Some(limit) = slot.max_encrypted_bytes
        && actual_len > limit
    {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {} size {actual_len} exceeds max expected encrypted bytes {limit}",
            binding.blob_id
        )));
    }
    if actual_len != desc.byte_length {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {} byte length mismatch",
            binding.blob_id
        )));
    }
    if matches!(desc.source, BlobDownloadSourceWire::Api)
        && let Some(hdr_sha) = find_header(headers, "x-tearleads-blob-sha256")
        && hdr_sha.trim() != desc.sha256
    {
        return Err(SyncError::Protocol(
            "X-Tearleads-Blob-Sha256 mismatch".to_owned(),
        ));
    }
    let actual_ct_sha = hex_lower(&sha256_bytes(ciphertext));
    if actual_ct_sha != desc.sha256 {
        return Err(SyncError::Crypto(format!(
            "downloaded blob {} sha256 mismatch",
            binding.blob_id
        )));
    }
    if binding
        .write_header
        .get("ciphertextHash")
        .and_then(Value::as_str)
        != Some(actual_ct_sha.as_str())
    {
        return Err(SyncError::Crypto(
            "attachment writeHeader ciphertextHash does not match downloaded blob".to_owned(),
        ));
    }
    Ok(())
}
