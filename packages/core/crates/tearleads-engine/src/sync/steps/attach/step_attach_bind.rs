//! Part-grant validation, part-PUT `ETag` verification, stage activation, and
//! atomic bind settlement helpers for [`crate::sync::steps::attach::step_attach_upload::UploadPendingAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::attachments::update_pending_attachment_upload_if_matching;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::attachments::{
    MAX_ACCESS_STATE_REFRESHES, MultipartStageStatusWire, PreparedBindEnvelope,
    assert_bind_ack_matches, create_fresh_upload_identity, is_attachment_access_state_stale,
    is_attachment_document_changed, parse_blob_attachment_bind_ack,
    parse_document_attachments_list, parse_part_grant, persist_bound_attachment, persist_stage_id,
    verify_self_authored_adopted_binding,
};
use crate::sync::steps::attach::step_attach_repair::{
    mark_repair_key_attempted, persist_repaired_attachment_projection_in_tx,
};
use crate::sync::steps::attach::step_attach_stage::{
    ActiveAttachmentUpload, build_part_put_request,
};
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, decode_step_json_response, decode_step_raw_response,
    require_incoming_response,
};
use crate::sync::transport::error::find_header;
use crate::sync::transport::remote_reset::run_sync_savepoint;

pub(in crate::sync) enum StageActivation {
    SkipDeleted,
    ReadyToBind,
    DriveParts,
}

pub(in crate::sync) enum BindPostOutcome {
    Bound,
    VerifyRepairConflict(Box<SyncError>),
    RefreshAccess,
    DocumentChanged,
}

pub(in crate::sync) fn activate_stage_for_upload<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    active: &mut ActiveAttachmentUpload,
    stage: MultipartStageStatusWire,
) -> Result<StageActivation, SyncError> {
    if !active.kind.is_repair()
        && !persist_stage_id(
            deps.storage,
            &mut active.pending,
            &active.plan.blob_id,
            active.plan.layout.transport_part_size,
            &stage.stage_id,
        )?
    {
        return Ok(StageActivation::SkipDeleted);
    }
    let completed = stage.completed;
    active.uploaded_by_num = stage
        .uploaded_parts
        .iter()
        .map(|p| (p.part_number, p.byte_length))
        .collect();
    active.stage = Some(stage);
    active.next_part_idx = 0;
    Ok(if completed {
        StageActivation::ReadyToBind
    } else {
        StageActivation::DriveParts
    })
}

pub(in crate::sync) fn verify_grant_and_build_put<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    active: &ActiveAttachmentUpload,
    raw: Result<HttpResponse, PortError>,
    part_num: u32,
    part_bytes: Vec<u8>,
    md5: &str,
) -> Result<HttpRequest, SyncError> {
    let resp = decode_step_json_response(raw)?;
    let stage = active
        .stage
        .as_ref()
        .ok_or_else(|| SyncError::protocol("missing active stage for part grant"))?;
    if resp.get("stageId").and_then(Value::as_str) != Some(stage.stage_id.as_str())
        || resp.get("uploadId").and_then(Value::as_str) != Some(stage.upload_id.as_str())
    {
        return Err(SyncError::protocol(
            "part upload grant stage/upload mismatch",
        ));
    }
    let grant = parse_part_grant(&resp)?;
    if grant.part_number != part_num
        || grant.byte_length != part_bytes.len()
        || grant.content_md5 != md5
    {
        return Err(SyncError::protocol("part upload grant metadata mismatch"));
    }
    build_part_put_request(deps, &grant, part_bytes)
}

pub(in crate::sync) fn verify_part_put_etag(
    raw: Result<HttpResponse, PortError>,
) -> Result<(), SyncError> {
    let resp = decode_step_raw_response(raw)?;
    let _etag = find_header(&resp.headers, "etag")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("signed part PUT response missing ETag"))?;
    Ok(())
}

pub(in crate::sync) fn settle_bind_post_response<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    active: &mut ActiveAttachmentUpload,
    prepared: &PreparedBindEnvelope,
    raw: Result<HttpResponse, PortError>,
) -> Result<BindPostOutcome, SyncError> {
    match decode_step_json_response(raw) {
        Ok(resp) => {
            let ack = parse_blob_attachment_bind_ack(&resp)?;
            assert_bind_ack_matches(&ack, prepared)?;
            let now_iso = deps.env.now_iso;
            let broken = active.kind.broken_binding_id().map(str::to_owned);
            let prov_rec =
                crate::sync::provenance::blob_records::extract_blob_bind_record_from_prepared(
                    prepared,
                    &ack,
                    Some(&active.pending.local_id),
                );
            run_sync_savepoint(deps.storage, "attach_bind_settle", |tx| {
                if broken.is_some() {
                    persist_repaired_attachment_projection_in_tx(tx, now_iso, active)?;
                } else {
                    let _ = persist_bound_attachment(
                        tx,
                        &active.pending,
                        &active.plan.blob_id,
                        active.plan.plaintext_byte_length,
                        &active.plaintext_sha256,
                        now_iso,
                    )?;
                }
                if let Some(rec) = prov_rec.as_ref() {
                    tearleads_client::repos::blob_attribution::record_blob_verified_attribution(
                        tx,
                        std::slice::from_ref(rec),
                    )?;
                }
                Ok(())
            })?;
            if let Some(broken) = broken.as_deref() {
                mark_repair_key_attempted(
                    deps,
                    &active.pending.slot_id,
                    broken,
                    &active.plaintext_sha256,
                );
            }
            Ok(BindPostOutcome::Bound)
        }
        Err(err) if active.kind.is_repair() && is_possible_repair_slot_conflict(&err) => {
            Ok(BindPostOutcome::VerifyRepairConflict(Box::new(err)))
        }
        Err(ref err) if is_attachment_access_state_stale(err) => {
            if active.access_refreshes >= MAX_ACCESS_STATE_REFRESHES {
                return Err(SyncError::http_status(
                    409,
                    Some("attachment_access_state_stale".to_owned()),
                    "attachment access state stale retries exhausted".to_owned(),
                    None,
                    None,
                ));
            }
            active.access_refreshes = active.access_refreshes.saturating_add(1);
            Ok(BindPostOutcome::RefreshAccess)
        }
        Err(ref err) if is_attachment_document_changed(err) => Ok(BindPostOutcome::DocumentChanged),
        Err(err) => Err(err),
    }
}

/// Settles `GET /documents/{id}/attachments` after a replaceable 404 stage:
/// adopts a verified self-authored binding if present, or rotates the pending
/// upload identity so the next pass re-stages cleanly. Returns `true` if a
/// subsequent document-sync retry pass should run.
pub(in crate::sync) fn settle_adopt_bindings_response<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    active: &mut ActiveAttachmentUpload,
    raw: Result<HttpResponse, PortError>,
) -> Result<bool, SyncError> {
    let resp = decode_step_json_response(raw)?;
    let bindings = parse_document_attachments_list(&resp)?;
    if let Some(found) = bindings
        .iter()
        .find(|b| b.slot_id == active.pending.slot_id && b.blob_id == active.plan.blob_id)
    {
        verify_self_authored_adopted_binding(
            found,
            document_id,
            &active.pending.slot_id,
            &active.plan,
            &deps.exec.author().signer_public_key,
        )?;
        let now_iso = deps.env.now_iso;
        run_sync_savepoint(deps.storage, "attach_adopt_settle", |tx| {
            let _ = persist_bound_attachment(
                tx,
                &active.pending,
                &active.plan.blob_id,
                active.plan.plaintext_byte_length,
                &active.plaintext_sha256,
                now_iso,
            )?;
            crate::sync::provenance::blob_records::record_verified_wire_binding(
                tx,
                found,
                document_id,
                Some(&active.pending.local_id),
            )?;
            Ok(())
        })?;
        return Ok(false);
    }
    let fresh = create_fresh_upload_identity(deps.rng, &active.plan.plaintext_sha256)?;
    let updated = update_pending_attachment_upload_if_matching(
        deps.storage,
        &active.pending.local_id,
        &active.pending.slot_id,
        &active.pending.storage_key,
        Some(&active.plan.blob_id),
        &fresh,
    )?;
    if updated {
        active.pending.upload = Some(fresh);
        return Ok(true);
    }
    Ok(false)
}

/// True when a repair `POST /blobs/{id}/attachment-bindings` hit an uncoded
/// HTTP `409` that may be a concurrent slot race and should be verified by
/// re-listing `GET /documents/{id}/attachments`.
pub(in crate::sync) fn is_possible_repair_slot_conflict(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus(http) if http.status == 409 && http.code.is_none())
}

/// Verifies after an uncoded `409` on repair bind whether the broken binding
/// was already replaced or healed. Returns `Ok(true)` if resolved (race lost),
/// or `Ok(false)` if the same broken binding is still active and missing bytes.
pub(in crate::sync) fn settle_verify_repair_conflict<P: StepPorts>(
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
