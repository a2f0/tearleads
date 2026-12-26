//! Holder-side self-healing for missing object-store blob bytes
//! (`bytesMissing: true`) and oversized signed-URL `404` missing-blob reports.

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, RngPort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, list_pending_attachments,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::document_runtime::clear_document_attachment_repair_requested;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, get_document, set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::SliceBlobSource;

use super::attachments::{
    AttachmentAccessMaterial, BlobAttachmentSummaryWire, DocumentAttachmentSlotIntent, HeldSlots,
    intact_file_length, parse_document_attachments_list, prepare_blob_encryption,
    repair_attempted_binding_key,
};
use super::document_write::random_uuid_v4;
use super::executor_keys::build_attachment_access_material;
use super::step_attach::{AttachPhase, AttachmentSyncStepMachine, FolderKeys};
use super::step_attach_hydrate_download::HydratedAttachmentDownload;
use super::step_attach_refused::AttachWriteAccess;
use super::step_attach_stage::{
    ActiveAttachmentUpload, PreparedStageStart, SlotBindVersionCheck, UploadKind,
    build_active_upload, build_initiate_stage_request, resolve_slot_bind_version,
};
use super::step_attach_upload::{UploadPendingAttachmentsStep, outgoing_attachments};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_repair::RepairDocumentAncestorsStep;
use super::step_repair_targets::needs_repair;
use super::{SyncError, hex_lower};

impl UploadKind {
    pub(super) const fn is_repair(&self) -> bool {
        matches!(self, Self::Repair(_))
    }

    pub(super) fn expected_binding_id(&self) -> Option<&str> {
        match self {
            Self::Pending(expected) => expected.as_deref(),
            Self::Repair(broken) => Some(broken.as_str()),
        }
    }

    pub(super) fn broken_binding_id(&self) -> Option<&str> {
        match self {
            Self::Pending(_) => None,
            Self::Repair(broken) => Some(broken.as_str()),
        }
    }
}

/// One verified locally-held attachment slot whose server binding's R2 bytes
/// were verified absent (`bytesMissing: true`) and can be self-healed by a
/// writable holder.
#[derive(Debug, Clone)]
pub(super) struct RepairAttachmentTask {
    pub(super) slot_id: String,
    pub(super) broken_binding_id: String,
    pub(super) storage_key: String,
    pub(super) name: String,
    pub(super) mime_type: Option<String>,
    pub(super) byte_length: i64,
    pub(super) content_sha256: String,
}

/// Identifies active bindings marked `bytes_missing` for which this device
/// holds intact verified local plaintext matching `slot.content_sha256`.
pub(super) fn collect_repairable_missing_blobs<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    slots: &[DocumentAttachmentSlotIntent],
    bindings: &[BlobAttachmentSummaryWire],
    held: &HeldSlots,
    slot_names: &StringMap<String>,
) -> Result<Vec<RepairAttachmentTask>, SyncError> {
    let pending_slots: StringSet = list_pending_attachments(deps.storage, local_id)?
        .into_iter()
        .map(|row| row.slot_id)
        .collect();
    let Some(blob_store) = deps.blob_store.as_deref_mut() else {
        return Ok(Vec::new());
    };
    let mut tasks = Vec::new();
    for slot in slots {
        if pending_slots.contains(&slot.slot_id) {
            continue;
        }
        let Some(binding) = bindings
            .iter()
            .find(|b| b.slot_id == slot.slot_id && b.bytes_missing)
        else {
            continue;
        };
        let key =
            repair_attempted_binding_key(&slot.slot_id, &binding.binding_id, &slot.content_sha256);
        if deps.exec.rejected_served_bindings_mut().contains(&key) {
            continue;
        }
        let Some((storage_key, _)) = held.by_slot_id.get(&slot.slot_id) else {
            continue;
        };
        if storage_key.is_empty() {
            continue;
        }
        let Some(byte_len) = intact_file_length(blob_store, storage_key, &slot.content_sha256)
        else {
            continue;
        };
        let byte_length = i64::try_from(byte_len).unwrap_or(i64::MAX);
        tasks.push(RepairAttachmentTask {
            slot_id: slot.slot_id.clone(),
            broken_binding_id: binding.binding_id.clone(),
            storage_key: storage_key.clone(),
            name: slot_names
                .get(&slot.slot_id)
                .cloned()
                .unwrap_or_else(|| slot.slot_id.clone()),
            mime_type: slot.mime_type.clone(),
            byte_length,
            content_sha256: slot.content_sha256.clone(),
        });
    }
    Ok(tasks)
}

/// Marks one `(slot_id, broken_binding_id, content_sha256)` tuple as settled
/// in this session so terminal outcomes cannot trigger a repair loop.
pub(super) fn mark_repair_key_attempted<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    slot_id: &str,
    broken_binding_id: &str,
    content_sha256: &str,
) {
    let key = repair_attempted_binding_key(slot_id, broken_binding_id, content_sha256);
    let _ = deps.exec.rejected_served_bindings_mut().insert(key);
}

/// Marks each `(slot_id, broken_binding_id, content_sha256)` tuple as settled
/// in this session on terminal repair outcomes (e.g. proven access loss).
pub(super) fn mark_repair_tasks_attempted<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    tasks: &[RepairAttachmentTask],
) {
    for task in tasks {
        mark_repair_key_attempted(
            deps,
            &task.slot_id,
            &task.broken_binding_id,
            &task.content_sha256,
        );
    }
}

/// Prepares an in-memory multipart repair upload for `task` without touching
/// `document_pending_attachments`. Skips cleanly when another holder already
/// replaced the broken binding or when the local document/bytes no longer match.
pub(super) fn prepare_repair_upload_start<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    access: &AttachmentAccessMaterial,
    existing_bindings: &StringMap<String>,
    existing_missing: &StringMap<bool>,
    task: RepairAttachmentTask,
) -> Result<PreparedStageStart, SyncError> {
    let still_broken = existing_bindings
        .get(&task.slot_id)
        .is_some_and(|id| id == &task.broken_binding_id)
        && existing_missing
            .get(&task.slot_id)
            .copied()
            .unwrap_or(false);
    if !still_broken {
        mark_repair_key_attempted(
            deps,
            &task.slot_id,
            &task.broken_binding_id,
            &task.content_sha256,
        );
        return Ok(PreparedStageStart::SkipSlot);
    }
    let SlotBindVersionCheck::Ready(initial_ver) = resolve_slot_bind_version(
        deps,
        local_id,
        document_id,
        &task.slot_id,
        &task.content_sha256,
    )?
    else {
        mark_repair_key_attempted(
            deps,
            &task.slot_id,
            &task.broken_binding_id,
            &task.content_sha256,
        );
        return Ok(PreparedStageStart::SkipSlot);
    };
    let blob_store = deps
        .blob_store
        .as_deref_mut()
        .ok_or_else(|| SyncError::protocol("attachment sync missing blob store"))?;
    let Some(raw_plain) = blob_store
        .read_blob(&task.storage_key)
        .map_err(|e| SyncError::Crypto(format!("failed to read local attachment blob: {e}")))?
    else {
        mark_repair_key_attempted(
            deps,
            &task.slot_id,
            &task.broken_binding_id,
            &task.content_sha256,
        );
        return Ok(PreparedStageStart::SkipSlot);
    };
    let raw_plain = Zeroizing::new(raw_plain);
    if hex_lower(&sha256_bytes(&raw_plain)) != task.content_sha256 {
        mark_repair_key_attempted(
            deps,
            &task.slot_id,
            &task.broken_binding_id,
            &task.content_sha256,
        );
        return Ok(PreparedStageStart::SkipSlot);
    }
    let blob_id = random_uuid_v4(deps.rng)?;
    let mut content_key = Zeroizing::new([0_u8; 32]);
    let mut nonce_seed = [0_u8; 12];
    deps.rng.fill_bytes(&mut *content_key)?;
    deps.rng.fill_bytes(&mut nonce_seed)?;
    let source = SliceBlobSource(&raw_plain);
    let plan = prepare_blob_encryption(
        deps.crypto,
        &access.organization_id,
        &blob_id,
        1,
        &content_key,
        &nonce_seed,
        &source,
    )?;
    let pending = PendingAttachmentRecord {
        local_id: local_id.to_owned(),
        slot_id: task.slot_id,
        name: task.name,
        mime_type: task.mime_type,
        storage_key: task.storage_key,
        byte_length: task.byte_length,
        content_sha256: task.content_sha256,
        created_at: deps.env.now_iso.to_owned(),
        requeued: true,
        upload: None,
    };
    let active = build_active_upload(
        pending,
        UploadKind::Repair(task.broken_binding_id),
        raw_plain,
        content_key,
        plan,
        initial_ver,
        access,
    );
    build_initiate_stage_request(deps, active)
}

/// Updates the holder's local `document_attachment_blob_projection` row with the
/// newly bound `blob_id` while preserving the holder's intact local file.
pub(super) fn persist_repaired_attachment_projection<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    active: &ActiveAttachmentUpload,
) -> Result<(), SyncError> {
    let record = AttachmentBlobProjectionRecord {
        local_id: active.pending.local_id.clone(),
        slot_id: active.pending.slot_id.clone(),
        blob_id: Some(active.plan.blob_id.clone()),
        storage_key: active.pending.storage_key.clone(),
        mime_type: active.pending.mime_type.clone(),
        byte_length: i64::try_from(active.plan.plaintext_byte_length).unwrap_or(i64::MAX),
        content_sha256: active.plaintext_sha256.clone(),
        detached_at: None,
        updated_at: deps.env.now_iso.to_owned(),
    };
    upsert_attachment_blob_projection(deps.storage, &record)?;
    Ok(())
}

impl AttachmentSyncStepMachine {
    pub(super) fn settle_hydrate_missing_failure<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        missing_blob_message: Option<String>,
    ) -> Result<(), SyncError> {
        let app_kind = deps.exec.default_app_kind().to_owned();
        if self.outgoing != OutgoingWrites::Send {
            self.pending_missing_blob_message = missing_blob_message;
            return Ok(());
        }
        if list_pending_attachments(deps.storage, &self.local_id)?.is_empty()
            && !has_queued_history_updates(deps.storage, &app_kind, &self.local_id)?
            && get_document(deps.storage, &app_kind, &self.local_id)?
                .is_some_and(|note| note.sync_failure.is_write_access_denied())
        {
            let next_failure = missing_blob_message.map_or(DocumentSyncFailure::None, |message| {
                DocumentSyncFailure::Failed {
                    code: Some(BLOB_BYTES_MISSING_REFUSAL_CODE.to_owned()),
                    message,
                    attempted_at: deps.env.now_iso.to_owned(),
                }
            });
            let _ = set_document_sync_failure(
                deps.storage,
                &app_kind,
                &self.local_id,
                &next_failure,
                deps.env.now_iso,
            )?;
        }
        Ok(())
    }

    pub(super) fn finish_hydrate_missing<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        downloads: Vec<HydratedAttachmentDownload>,
        missing_blob_message: Option<String>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        self.completed_downloads.extend(downloads);
        self.settle_hydrate_missing_failure(deps, missing_blob_message)?;
        deps.exec.stats_mut().incr_attachment_sync();
        Ok(Some(SyncStepProgress::Done(())))
    }

    pub(super) fn enter_repair_upload<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
    ) -> Result<bool, SyncError> {
        if outgoing_attachments(deps, &self.local_id, &self.document_id, &doc_projection)?
            != OutgoingWrites::Send
        {
            self.pending_repairs.clear();
            self.check_repair = false;
            return Ok(false);
        }
        self.outgoing = OutgoingWrites::Send;
        if let Some(msg) = self.pending_missing_blob_message.take() {
            self.settle_hydrate_missing_failure(deps, Some(msg))?;
        }
        if folders == FolderKeys::AsServed && needs_repair(deps, &doc_projection)? {
            self.phase = AttachPhase::RepairAncestors(Box::new(RepairDocumentAncestorsStep::new(
                self.document_id.clone(),
                doc_projection,
            )));
            return Ok(true);
        }
        let access = build_attachment_access_material(&doc_projection, &self.document_id)?;
        let tasks = std::mem::take(&mut self.pending_repairs);
        self.phase =
            AttachPhase::UploadPending(Box::new(UploadPendingAttachmentsStep::for_repair(
                self.local_id.clone(),
                self.document_id.clone(),
                doc_projection,
                access,
                tasks,
            )));
        Ok(true)
    }

    pub(super) fn clear_durable_repair_request<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let app_kind = deps.exec.default_app_kind().to_owned();
        clear_document_attachment_repair_requested(deps.storage, &app_kind, &self.local_id)?;
        Ok(())
    }

    pub(super) fn finish_repair_access_lost<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        mark_repair_tasks_attempted(deps, &self.pending_repairs);
        self.pending_repairs.clear();
        self.check_repair = false;
        self.clear_durable_repair_request(deps)?;
        deps.exec.stats_mut().incr_attachment_sync();
        self.phase = AttachPhase::Done;
        Ok(())
    }

    pub(super) fn settle_repair_write_access<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        access: AttachWriteAccess,
        refusal: Option<Box<SyncError>>,
        doc_projection: Value,
        folders: FolderKeys,
    ) -> Result<(), SyncError> {
        match (access, refusal) {
            (AttachWriteAccess::Held, None) => {
                if !self.enter_repair_upload(deps, doc_projection, folders)? {
                    deps.exec.stats_mut().incr_attachment_sync();
                    self.phase = AttachPhase::Done;
                }
            }
            (AttachWriteAccess::Lost, _) => self.finish_repair_access_lost(deps)?,
            (AttachWriteAccess::Held | AttachWriteAccess::Unproven(_), Some(refusal)) => {
                // Write access is still held (e.g. expired R2 signed part-PUT
                // URL returned 403) or unproven: keep the repair retryable.
                self.pending_repairs.clear();
                return Err(*refusal);
            }
            (AttachWriteAccess::Unproven(err), None) => {
                self.pending_repairs.clear();
                if err.is_transient_failure() {
                    return Err(err);
                }
                self.check_repair = false;
                deps.exec.stats_mut().incr_attachment_sync();
                self.phase = AttachPhase::Done;
            }
        }
        Ok(())
    }
}

/// True when a repair `POST /blobs/{id}/attachment-bindings` hit an uncoded
/// HTTP `409` that may be a concurrent slot race and should be verified by
/// re-listing `GET /documents/{id}/attachments`.
pub(super) fn is_possible_repair_slot_conflict(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus(http) if http.status == 409 && http.code.is_none())
}

/// Verifies after an uncoded `409` on repair bind whether the broken binding
/// was already replaced or healed. Returns `Ok(true)` if resolved (race lost),
/// or `Ok(false)` if the same broken binding is still active and missing bytes.
pub(super) fn settle_verify_repair_conflict<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    active: &ActiveAttachmentUpload,
    existing_bindings: &mut StringMap<String>,
    existing_binding_missing: &mut StringMap<bool>,
    raw: Option<Result<HttpResponse, PortError>>,
) -> Result<bool, SyncError> {
    let raw = require_incoming_response(raw, "verify_repair_conflict")?;
    let resp = decode_step_json_response(raw)?;
    let listed = parse_document_attachments_list(&resp)?;
    *existing_bindings = StringMap::from_pairs(
        listed
            .iter()
            .map(|b| (b.slot_id.clone(), b.binding_id.clone())),
    );
    *existing_binding_missing =
        StringMap::from_pairs(listed.into_iter().map(|b| (b.slot_id, b.bytes_missing)));
    let still_broken = active.kind.broken_binding_id().is_some_and(|broken| {
        existing_bindings
            .get(&active.pending.slot_id)
            .is_some_and(|id| id == broken)
            && existing_binding_missing
                .get(&active.pending.slot_id)
                .copied()
                .unwrap_or(false)
    });
    if !still_broken {
        if let Some(broken) = active.kind.broken_binding_id() {
            mark_repair_key_attempted(
                deps,
                &active.pending.slot_id,
                broken,
                &active.plaintext_sha256,
            );
        }
        return Ok(true);
    }
    Ok(false)
}
