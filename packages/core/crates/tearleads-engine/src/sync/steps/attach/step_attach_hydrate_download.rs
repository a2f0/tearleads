//! Bounded single-GET and HTTP `Range` (`206 Partial Content`) download state
//! and ciphertext verification for [`crate::sync::steps::attach::step_attach_hydrate::HydrateAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, HttpResponse};
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_core::hash::sha256_bytes;

use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    DocumentAttachmentSlotIntent, HeldSlots, HydrateAttachmentsInput,
    decrypt_verified_binding_bytes, rejected_binding_key, store_downloaded_file,
};
use crate::sync::documents::document_sync_wire::DocumentWriteAuthorizationEvidence;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::error::find_header;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::vouched_users::VouchedUsers;
use crate::sync::{SyncError, hex_lower};

/// Default chunk size (`8 MiB`) for HTTP `Range` downloads from signed URLs so
/// every worker/WASM response stays comfortably under the JSON bridge cap.
pub(in crate::sync) const HYDRATE_RANGE_CHUNK_BYTES: u64 = 8 * 1024 * 1024;

/// Hard upper bound (`256 MiB`) matching OPFS `MAX_BLOB_BYTES` and
/// `MAX_ENGINE_WASM_PAYLOAD_BYTES` (opted into by WASM hosts via
/// [`crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine::with_max_download_bytes`]).
pub const MAX_HYDRATE_BLOB_BYTES: u64 = 256 * 1024 * 1024;

/// Configurable download bounds for [`crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine`].
/// Native/CLI hosts leave both optional byte limits `None` (unbounded unless a
/// slot specifies `max_encrypted_bytes`).
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct HydrateDownloadLimits {
    pub(in crate::sync) range_chunk_bytes: u64,
    pub(in crate::sync) max_download_bytes: Option<u64>,
    pub(in crate::sync) unranged_byte_cap: Option<u64>,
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

pub(in crate::sync) enum BlobDownloadMode {
    SingleGet,
    Ranged {
        url: String,
        assembled: Vec<u8>,
        next_offset: u64,
        expected_end: u64,
    },
}

pub(in crate::sync) enum BlobDownloadStep {
    NeedNextChunk {
        req: HttpRequest,
        mode: BlobDownloadMode,
    },
    Done(Vec<u8>),
}

/// Metadata for a first-time attachment download persisted during hydration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HydratedAttachmentDownload {
    /// Attachment slot ID.
    pub slot_id: String,
    /// Original attachment file name from the document CRDT.
    pub file_name: String,
    /// Local encrypted blob storage key (`blob-<blobId>`).
    pub storage_key: String,
    /// Server blob ID.
    pub blob_id: String,
}

pub(in crate::sync) fn start_blob_download<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    limits: HydrateDownloadLimits,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
) -> Result<(HttpRequest, BlobDownloadMode), SyncError> {
    start_blob_download_at(
        deps,
        limits,
        slot,
        binding,
        desc,
        &format!("/blobs/{}/bytes", binding.blob_id),
    )
}

pub(in crate::sync) fn start_blob_download_at<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    limits: HydrateDownloadLimits,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
    api_bytes_path: &str,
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
        return Err(SyncError::blob_exceeds_hydration_limit(
            binding.blob_id.clone(),
            desc.byte_length,
            limit,
        ));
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
                return Err(SyncError::blob_exceeds_hydration_limit(
                    binding.blob_id.clone(),
                    desc.byte_length,
                    cap,
                ));
            }
            let req = deps.env.build_get_raw_bytes(api_bytes_path, true)?;
            Ok((req, BlobDownloadMode::SingleGet))
        }
    }
}

pub(in crate::sync) fn advance_blob_download<P: StepPorts>(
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
                    .map_err(|_| SyncError::protocol("ranged chunk length overflow"))?;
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
        return Err(SyncError::protocol("X-Tearleads-Blob-Sha256 mismatch"));
    }
    let actual_ct_sha = hex_lower(&sha256_bytes(ciphertext));
    if actual_ct_sha != desc.sha256 {
        return Err(SyncError::Protocol(format!(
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
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::HashMismatch,
                "attachment writeHeader ciphertextHash does not match downloaded blob",
            ),
        ));
    }
    Ok(())
}

pub(in crate::sync) struct HydrateSlotTarget<'a> {
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) slots: &'a [DocumentAttachmentSlotIntent],
    pub(in crate::sync) held: &'a HeldSlots,
    pub(in crate::sync) slot_names: &'a tearleads_core::canonical::StringMap<String>,
}

pub(in crate::sync) fn persist_hydrated_attachment_slot<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    target: &HydrateSlotTarget<'_>,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    ciphertext: &[u8],
) -> Result<Option<HydratedAttachmentDownload>, SyncError> {
    let doc_auth = crate::sync::runner::executor_authz::build_attachment_document_authorization(
        doc_projection.as_projection(),
        &binding.document_manifest_hash,
        deps.exec.group_policies(),
    )?;
    let signers = deps
        .exec
        .signers_for_org(Some(target.organization_id))
        .into_owned();
    let keks = deps.exec.known_container_keks().clone();
    let input = HydrateAttachmentsInput {
        local_id: target.local_id,
        document_id: target.document_id,
        organization_id: target.organization_id,
        slots: target.slots,
        held_slots: &target.held.by_slot_id,
        document_authorization: &doc_auth,
        signer_public_keys: &signers,
        container_keks_by_epoch_id: &keks,
        rejected_served_bindings: deps.exec.rejected_served_bindings_mut(),
        now_iso: deps.env.now_iso,
    };
    let plaintext = decrypt_verified_binding_bytes(deps.crypto, binding, &input, ciphertext)?;
    let content_sha256 = hex_lower(&sha256_bytes(&plaintext));
    if content_sha256 != slot.content_sha256 && target.held.has_row(&slot.slot_id) {
        deps.exec
            .rejected_served_bindings_mut()
            .insert(rejected_binding_key(
                &slot.slot_id,
                &binding.binding_id,
                &slot.content_sha256,
            ));
        return Ok(None);
    }
    let storage_key = format!("blob-{}", binding.blob_id);
    let held_key = target.held.file_key(&slot.slot_id);
    let blob_store = deps
        .blob_store
        .as_deref_mut()
        .ok_or_else(|| SyncError::protocol("attachment sync missing blob store"))?;
    store_downloaded_file(
        deps.storage,
        blob_store,
        held_key,
        &AttachmentBlobProjectionRecord {
            local_id: target.local_id.to_owned(),
            slot_id: slot.slot_id.clone(),
            blob_id: Some(binding.blob_id.clone()),
            storage_key: storage_key.clone(),
            mime_type: slot.mime_type.clone(),
            byte_length: i64::try_from(plaintext.len()).unwrap_or(i64::MAX),
            content_sha256,
            updated_at: deps.env.now_iso.to_owned(),
            detached_at: None,
        },
        &plaintext,
    )?;
    crate::sync::provenance::blob_records::record_verified_wire_binding(
        deps.storage,
        binding,
        target.document_id,
        Some(target.local_id),
    )?;
    if target.held.by_slot_id.contains_key(&slot.slot_id) {
        return Ok(None);
    }
    let file_name = target
        .slot_names
        .get(&slot.slot_id)
        .cloned()
        .unwrap_or_else(|| slot.slot_id.clone());
    Ok(Some(HydratedAttachmentDownload {
        slot_id: slot.slot_id.clone(),
        file_name,
        storage_key,
        blob_id: binding.blob_id.clone(),
    }))
}

/// Verifies an attachment binding's vouched signers, document write
/// authorization, and signed write header, committing vouched pins on success.
#[inline(never)]
pub(in crate::sync) fn verify_attachment_binding_with_held_people<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    slot_id: &str,
    organization_id: &str,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    binding: &BlobAttachmentSummaryWire,
    mut held: HeldPeople,
) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
    let projection = doc_projection.as_projection();
    let vouched = VouchedUsers::compared_for_document(
        doc_projection,
        organization_id,
        &held,
        deps.exec.group_policies(),
    )?;
    let doc_auth = crate::sync::runner::executor_authz::build_attachment_document_authorization(
        projection,
        &binding.document_manifest_hash,
        deps.exec.group_policies(),
    )?;
    let signers = held.effective_signers_for_org(deps.exec, Some(organization_id));
    let _verified = binding.verify_binding_and_write_header(
        document_id,
        slot_id,
        organization_id,
        &doc_auth,
        &signers,
    )?;
    drop(signers);
    held.store_vouched(deps, &vouched)?;
    Ok(doc_auth)
}

pub(in crate::sync) fn verify_attachment_binding_and_request_download<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    organization_id: &str,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    held: HeldPeople,
) -> Result<HttpRequest, SyncError> {
    let _doc_auth = verify_attachment_binding_with_held_people(
        deps,
        document_id,
        &slot.slot_id,
        organization_id,
        doc_projection,
        binding,
        held,
    )?;
    crate::sync::validate_path_segment(&binding.blob_id, "blobId")?;
    deps.env.build_json_request(
        HttpMethod::Get,
        &format!("/blobs/{}/download", binding.blob_id),
        None,
        true,
    )
}
