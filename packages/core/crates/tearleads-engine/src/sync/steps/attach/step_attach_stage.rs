//! Pending attachment initialization, multipart part encryption/upload request
//! builders, and signed bind request builders for
//! [`crate::sync::steps::attach::step_attach_upload::UploadPendingAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, give_up_pending_attachment, pending_attachment_matches,
};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::SliceBlobSource;
use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::encode_version_vector;

use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, BlobEncryptionPlan,
    MAX_MULTIPART_BLOB_PART_BYTES, MAX_MULTIPART_FIRST_PARTS, MultipartFirstPartRequest,
    MultipartPartUploadGrantWire, MultipartStageStatusWire, PreparedBindEnvelope,
    VerifiedDocumentBindVersion, build_signed_bind_envelope, ensure_persisted_upload_identity,
    is_part_grant_fresh, prepare_blob_encryption,
};
use crate::sync::documents::document_pull::read_sendable_processed_cursor;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::keys::crypto_blobs::md5_base64;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{SyncError, hex_lower, validate_path_segment};

pub(in crate::sync) struct ActiveAttachmentUpload {
    pub(in crate::sync) pending: PendingAttachmentRecord,
    pub(in crate::sync) kind: UploadKind,
    pub(in crate::sync) raw_plain: Zeroizing<Vec<u8>>,
    pub(in crate::sync) plaintext_sha256: String,
    pub(in crate::sync) content_key: Zeroizing<[u8; 32]>,
    pub(in crate::sync) plan: BlobEncryptionPlan,
    pub(in crate::sync) initial_ver: VerifiedDocumentBindVersion,
    pub(in crate::sync) prepared_first_parts: Vec<(u32, Vec<u8>, String)>,
    pub(in crate::sync) last_encrypted_chunk: Option<(u32, Vec<u8>)>,
    pub(in crate::sync) stage: Option<MultipartStageStatusWire>,
    pub(in crate::sync) uploaded_by_num: Vec<(u32, usize)>,
    pub(in crate::sync) next_part_idx: usize,
    pub(in crate::sync) binding_id: Option<String>,
    pub(in crate::sync) access: AttachmentAccessMaterial,
    pub(in crate::sync) staged_org_id: String,
    pub(in crate::sync) access_refreshes: u32,
}

pub(in crate::sync) enum PreparedStageStart {
    SkipSlot,
    ResumeStage {
        active: Box<ActiveAttachmentUpload>,
        resume_stage_id: String,
        req: HttpRequest,
    },
    InitiateStage {
        active: Box<ActiveAttachmentUpload>,
        req: HttpRequest,
    },
}

/// Reads the file of a waiting upload. A damaged file is given up: it must not go
/// up under the entry of the intact one.
fn read_waiting_file<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    pending: &PendingAttachmentRecord,
) -> Result<Option<Zeroizing<Vec<u8>>>, SyncError> {
    let blob_store = deps
        .blob_store
        .as_deref_mut()
        .ok_or_else(|| SyncError::protocol("attachment sync missing blob store"))?;
    let raw_plain = Zeroizing::new(
        blob_store
            .read_blob(&pending.storage_key)
            .map_err(|e| SyncError::Crypto(format!("failed to read local attachment blob: {e}")))?
            .ok_or_else(|| SyncError::protocol("local pending attachment blob missing"))?,
    );
    if hex_lower(&sha256_bytes(&raw_plain)) != pending.content_sha256 {
        let _ = give_up_pending_attachment(deps.storage, pending)?;
        return Ok(None);
    }
    Ok(Some(raw_plain))
}

pub(in crate::sync) enum SlotBindVersionCheck {
    Ready(VerifiedDocumentBindVersion),
    MissingSlot,
    DigestChanged,
}

pub(in crate::sync) fn resolve_slot_bind_version<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    slot_id: &str,
    expected_sha256: &str,
) -> Result<SlotBindVersionCheck, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, &app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, &app_kind, local_id, doc_peer_id)?;
    let Some(entry) = list_document_attachments(&recon.doc)
        .into_iter()
        .find(|s| s.slot_id == slot_id)
    else {
        return Ok(SlotBindVersionCheck::MissingSlot);
    };
    if entry.content_sha256 != expected_sha256 {
        return Ok(SlotBindVersionCheck::DigestChanged);
    }
    let initial_vv = encode_version_vector(&recon.doc);
    let initial_cursor = read_sendable_processed_cursor(
        deps.storage,
        &app_kind,
        local_id,
        document_id,
        &initial_vv,
    )?;
    Ok(SlotBindVersionCheck::Ready(VerifiedDocumentBindVersion {
        document_version_vector: initial_vv,
        processed_through_update_id: initial_cursor,
    }))
}

pub(in crate::sync) fn build_list_attachments_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    deps.env.build_json_request(
        HttpMethod::Get,
        &format!("/documents/{document_id}/attachments"),
        None,
        true,
    )
}

pub(in crate::sync) fn attachment_event_signer(
    author: &ContainerMutationAuthor,
) -> AttachmentEventSigner<'_> {
    AttachmentEventSigner {
        signer_user_id: &author.signer_user_id,
        signer_device_id: &author.signer_device_id,
        signer_public_key: &author.signer_public_key,
        signer_secret_key: &author.signer_secret_key,
    }
}

pub(in crate::sync) enum UploadKind {
    Pending(Option<String>),
    Repair(String),
}

pub(in crate::sync) fn build_active_upload(
    pending: PendingAttachmentRecord,
    kind: UploadKind,
    raw_plain: Zeroizing<Vec<u8>>,
    content_key: Zeroizing<[u8; 32]>,
    plan: BlobEncryptionPlan,
    initial_ver: VerifiedDocumentBindVersion,
    access: &AttachmentAccessMaterial,
) -> Box<ActiveAttachmentUpload> {
    let plaintext_sha256 = pending.content_sha256.clone();
    let staged_org_id = access.organization_id.clone();
    Box::new(ActiveAttachmentUpload {
        pending,
        kind,
        raw_plain,
        plaintext_sha256,
        content_key,
        plan,
        initial_ver,
        prepared_first_parts: Vec::new(),
        last_encrypted_chunk: None,
        stage: None,
        uploaded_by_num: Vec::new(),
        next_part_idx: 0,
        binding_id: None,
        access: access.clone(),
        staged_org_id,
        access_refreshes: 0,
    })
}

pub(in crate::sync) fn prepare_pending_upload_start<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    access: &AttachmentAccessMaterial,
    expected_binding_id: Option<String>,
    mut pending: PendingAttachmentRecord,
) -> Result<PreparedStageStart, SyncError> {
    let initial_ver = match resolve_slot_bind_version(
        deps,
        local_id,
        document_id,
        &pending.slot_id,
        &pending.content_sha256,
    )? {
        SlotBindVersionCheck::Ready(ver) => ver,
        SlotBindVersionCheck::MissingSlot => return Ok(PreparedStageStart::SkipSlot),
        SlotBindVersionCheck::DigestChanged => {
            let _ = give_up_pending_attachment(deps.storage, &pending)?;
            return Ok(PreparedStageStart::SkipSlot);
        }
    };
    let Some(raw_plain) = read_waiting_file(deps, &pending)? else {
        return Ok(PreparedStageStart::SkipSlot);
    };
    let plaintext_sha256 = pending.content_sha256.clone();
    let Some(identity) =
        ensure_persisted_upload_identity(deps.storage, deps.rng, &mut pending, &plaintext_sha256)?
    else {
        return Ok(PreparedStageStart::SkipSlot);
    };
    let source = SliceBlobSource(&raw_plain);
    let plan = prepare_blob_encryption(
        deps.crypto,
        &access.organization_id,
        &identity.blob_id,
        identity.content_key_epoch,
        &identity.content_key,
        &identity.nonce_seed,
        &source,
    )?;
    let resume_stage_id = pending
        .upload
        .as_ref()
        .and_then(|u| u.multipart.as_ref())
        .map(|m| m.stage_id.clone());
    let active = build_active_upload(
        pending,
        UploadKind::Pending(expected_binding_id),
        raw_plain,
        identity.content_key,
        plan,
        initial_ver,
        access,
    );
    if let Some(sid) = resume_stage_id {
        validate_path_segment(&sid, "stageId")?;
        let req = deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/blobs/stages/multipart/{sid}"),
            None,
            true,
        )?;
        return Ok(PreparedStageStart::ResumeStage {
            active,
            resume_stage_id: sid,
            req,
        });
    }
    if !pending_attachment_matches(
        deps.storage,
        &active.pending.local_id,
        &active.pending.slot_id,
        &active.pending.storage_key,
        Some(&active.plan.blob_id),
    )? {
        return Ok(PreparedStageStart::SkipSlot);
    }
    build_initiate_stage_request(deps, active)
}

pub(in crate::sync) fn build_initiate_stage_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    mut active: Box<ActiveAttachmentUpload>,
) -> Result<PreparedStageStart, SyncError> {
    let first_count = active.plan.layout.part_count.min(MAX_MULTIPART_FIRST_PARTS);
    if first_count == 0 {
        return Err(SyncError::Protocol(format!(
            "multipart stage initiation requires 1..={MAX_MULTIPART_FIRST_PARTS} firstParts"
        )));
    }
    let mut first_reqs = Vec::with_capacity(first_count);
    {
        let source = SliceBlobSource(&active.raw_plain);
        for idx in 0..first_count {
            let part_num = u32::try_from(idx + 1).unwrap_or(1);
            let bytes = active.plan.encrypt_transport_part_cached(
                deps.crypto,
                &source,
                idx,
                &mut active.last_encrypted_chunk,
            )?;
            let md5 = md5_base64(&bytes);
            first_reqs.push(MultipartFirstPartRequest {
                part_number: part_num,
                byte_length: bytes.len(),
                content_md5: md5.clone(),
            });
            active.prepared_first_parts.push((part_num, bytes, md5));
        }
    }
    let parts_json: Vec<Value> = first_reqs
        .iter()
        .map(|p| {
            crate::json_obj! {
                "partNumber": p.part_number,
                "byteLength": p.byte_length,
                "contentMd5": &p.content_md5,
            }
        })
        .collect();
    let req_body = crate::json_obj! {
        "organizationId": &active.plan.organization_id,
        "byteLength": active.plan.encrypted_byte_length,
        "sha256": &active.plan.encrypted_sha256,
        "firstParts": parts_json,
    };
    let req = deps.env.build_json_request(
        HttpMethod::Post,
        "/blobs/stages/multipart",
        Some(&req_body),
        true,
    )?;
    Ok(PreparedStageStart::InitiateStage { active, req })
}

pub(in crate::sync) enum NextPartAction {
    AllUploaded,
    PutPart {
        req: HttpRequest,
    },
    RequestGrant {
        part_num: u32,
        part_bytes: Vec<u8>,
        md5: String,
        req: HttpRequest,
    },
}

pub(in crate::sync) fn prepare_next_part_action<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    active: &mut ActiveAttachmentUpload,
) -> Result<NextPartAction, SyncError> {
    let part_count = active.plan.layout.part_count;
    while active.next_part_idx < part_count {
        let part_idx = active.next_part_idx;
        let part_num = u32::try_from(part_idx + 1).unwrap_or(1);
        let expected_len = active.plan.layout.part_byte_length(part_idx)?;
        if active
            .uploaded_by_num
            .iter()
            .any(|&(n, len)| n == part_num && len == expected_len)
        {
            active.next_part_idx = part_idx.saturating_add(1);
            continue;
        }
        let (part_bytes, md5) = if let Some(pos) = active
            .prepared_first_parts
            .iter()
            .position(|(n, _, _)| *n == part_num)
        {
            let (_, bytes, md5) = active.prepared_first_parts.swap_remove(pos);
            (bytes, md5)
        } else {
            let source = SliceBlobSource(&active.raw_plain);
            let bytes = active.plan.encrypt_transport_part_cached(
                deps.crypto,
                &source,
                part_idx,
                &mut active.last_encrypted_chunk,
            )?;
            let md5 = md5_base64(&bytes);
            (bytes, md5)
        };
        let stage = active
            .stage
            .as_ref()
            .ok_or_else(|| SyncError::protocol("missing active stage"))?;
        if let Some(pre_grant) = stage
            .initial_part_grants
            .iter()
            .find(|g| g.part_number == part_num)
            && pre_grant.byte_length == part_bytes.len()
            && pre_grant.content_md5 == md5
            && is_part_grant_fresh(pre_grant, deps.env.now_ms)
        {
            let req = build_part_put_request(deps, pre_grant, part_bytes)?;
            return Ok(NextPartAction::PutPart { req });
        }
        validate_path_segment(&stage.stage_id, "stageId")?;
        if part_num == 0
            || part_bytes.is_empty()
            || part_bytes.len() > MAX_MULTIPART_BLOB_PART_BYTES
        {
            return Err(SyncError::protocol("invalid multipart part parameters"));
        }
        let path = format!(
            "/blobs/stages/multipart/{}/parts/{part_num}/upload",
            stage.stage_id
        );
        let body = crate::json_obj! {
            "uploadId": &stage.upload_id,
            "byteLength": part_bytes.len(),
            "contentMd5": &md5,
        };
        let req = deps
            .env
            .build_json_request(HttpMethod::Post, &path, Some(&body), true)?;
        return Ok(NextPartAction::RequestGrant {
            part_num,
            part_bytes,
            md5,
            req,
        });
    }
    Ok(NextPartAction::AllUploaded)
}

pub(in crate::sync) fn build_part_put_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    grant: &MultipartPartUploadGrantWire,
    part_bytes: Vec<u8>,
) -> Result<HttpRequest, SyncError> {
    if part_bytes.len() != grant.byte_length {
        return Err(SyncError::protocol("multipart part byte length mismatch"));
    }
    deps.env.build_put_raw_absolute(
        &grant.signed_url,
        &[HttpHeader {
            name: "Content-MD5".to_owned(),
            value: grant.content_md5.clone(),
        }],
        part_bytes,
    )
}

pub(in crate::sync) fn build_signed_bind_http_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    active: &mut ActiveAttachmentUpload,
) -> Result<(HttpRequest, PreparedBindEnvelope), SyncError> {
    if active.access.organization_id != active.staged_org_id {
        return Err(SyncError::crypto(
            "attachment organization changed across projection refresh",
        ));
    }
    let binding_id = if let Some(id) = active.binding_id.clone() {
        id
    } else {
        let id = random_uuid_v4(deps.rng)?;
        active.binding_id = Some(id.clone());
        id
    };
    let stage_id = active
        .stage
        .as_ref()
        .map(|s| s.stage_id.clone())
        .ok_or_else(|| SyncError::protocol("missing stage_id before bind"))?;
    let event_id = random_uuid_v4(deps.rng)?;
    let signer = attachment_event_signer(deps.exec.author());
    let prepared = build_signed_bind_envelope(
        deps.rng,
        &signer,
        &active.access,
        &active.plan,
        &active.content_key,
        &binding_id,
        &event_id,
        document_id,
        &active.pending.slot_id,
        active.kind.expected_binding_id(),
        &stage_id,
        deps.env.now_iso,
    )?;
    let mut req_map = prepared.base_body.clone();
    req_map.insert(
        "documentVersionVector".to_owned(),
        Value::String(active.initial_ver.document_version_vector.clone()),
    );
    if let Some(ref cursor) = active.initial_ver.processed_through_update_id {
        req_map.insert(
            "processedThroughUpdateId".to_owned(),
            Value::String(cursor.clone()),
        );
    }
    validate_path_segment(&active.plan.blob_id, "blobId")?;
    let body_val = Value::Object(req_map);
    let req = deps.env.build_json_request(
        HttpMethod::Post,
        &format!("/blobs/{}/attachment-bindings", active.plan.blob_id),
        Some(&body_val),
        true,
    )?;
    Ok((req, prepared))
}
