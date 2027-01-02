//! Pending attachment initialization, multipart part encryption/upload request
//! builders, and signed bind request builders for
//! [`crate::sync::steps::attach::step_attach_upload::UploadPendingAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, give_up_pending_attachment, pending_attachment_matches,
};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::SliceBlobSource;
use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::encode_version_vector;

use crate::sync::attachments::{
    AttachmentAccessMaterial, BindEnvelopeInput, BlobEncryptionPlan, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, PartUpload, PreparedBindEnvelope, STAGES_PATH, StagePartCache,
    VerifiedDocumentBindVersion, bind_path, build_signed_bind_envelope,
    ensure_persisted_upload_identity, insert_document_version, open_stage_body, part_number,
    part_put_headers, prepare_blob_encryption, stage_path,
};
use crate::sync::documents::document_pull::read_sendable_processed_cursor;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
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
    pub(in crate::sync) parts: StagePartCache,
    pub(in crate::sync) stage: Option<MultipartStageStatusWire>,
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
        parts: StagePartCache::default(),
        stage: None,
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
        let path = stage_path(&sid)?;
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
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
    let source = SliceBlobSource(&active.raw_plain);
    let first_parts = active
        .parts
        .encrypt_first_parts(deps.crypto, &active.plan, &source)?;
    let body = open_stage_body(&active.plan, &first_parts)?;
    let req = deps
        .env
        .build_json_request(HttpMethod::Post, STAGES_PATH, Some(&body), true)?;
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
    let stage = active
        .stage
        .as_ref()
        .ok_or_else(|| SyncError::protocol("missing active stage"))?;
    while active.next_part_idx < active.plan.layout.part_count {
        let index = active.next_part_idx;
        let part_num = part_number(index);
        if stage.has_part(part_num, active.plan.layout.part_byte_length(index)?) {
            active.next_part_idx = index.saturating_add(1);
            continue;
        }
        let source = SliceBlobSource(&active.raw_plain);
        let (part_bytes, md5) =
            active
                .parts
                .take_part(deps.crypto, &active.plan, &source, index)?;
        let part = PartUpload {
            stage,
            part_number: part_num,
            byte_length: part_bytes.len(),
            content_md5: &md5,
        };
        if let Some(grant) = part.early_grant(deps.env.now_ms) {
            let req = build_part_put_request(deps, grant, part_bytes)?;
            return Ok(NextPartAction::PutPart { req });
        }
        let (path, body) = part.grant_request()?;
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
    let headers = part_put_headers(grant, &part_bytes)?;
    deps.env
        .build_put_raw_absolute(&grant.signed_url, &headers, part_bytes)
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
    let prepared = build_signed_bind_envelope(
        deps.rng,
        &BindEnvelopeInput {
            signer: &deps.exec.author().into(),
            access: &active.access,
            plan: &active.plan,
            content_key: &active.content_key,
            binding_id: &binding_id,
            event_id: &event_id,
            document_id: crate::sync::ids::DocumentId::new(document_id),
            slot_id: &active.pending.slot_id,
            expected_binding_id: active.kind.expected_binding_id(),
            stage_id: &stage_id,
            signed_at: deps.env.now_iso,
        },
    )?;
    let path = bind_path(&active.plan.blob_id)?;
    let mut request = prepared.base_body.clone();
    insert_document_version(
        &mut request,
        &active.initial_ver.document_version_vector,
        active.initial_ver.processed_through_update_id.as_deref(),
    );
    let body = Value::Object(request);
    let req = deps
        .env
        .build_json_request(HttpMethod::Post, &path, Some(&body), true)?;
    Ok((req, prepared))
}
