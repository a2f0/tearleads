//! Staged carried-rekey upload, promotion, and best-effort abandonment phases
//! for [`super::step_repair::RepairDocumentAncestorsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::mutations::ContainerRotationPlan;
use super::mutations::carried_rekey_stages::{
    CarriedRekeyStageTarget, build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
    parse_carried_rekey_stage_status,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, decode_step_json_response, require_incoming_response,
};
use super::step_repair::{RekeyContext, RepairDocumentAncestorsStep, RepairPhase};
use super::step_repair_people::OnFailure;
use super::step_repair_targets::{RepairStepError, classify_rekey_error};
use super::{SyncError, validate_path_segment};

/// Sub-phases of a staged carried-rekey upload during ancestor repair.
pub(super) enum StagedRepairPhase {
    Create(Box<StagedRepairUpload>),
    ChunkUpload(Box<StagedRepairUpload>),
    Abandon {
        on_failure: OnFailure,
        pending_error: Box<RepairStepError>,
    },
}

impl StagedRepairPhase {
    pub(super) fn on_failure(&self) -> OnFailure {
        match self {
            Self::Create(upload) | Self::ChunkUpload(upload) => {
                upload.ctx.level.needed_by.on_failure(OnFailure::KeepKeys)
            }
            Self::Abandon { on_failure, .. } => on_failure.clone(),
        }
    }
}

/// State carried while creating and uploading chunks into a carried-rekey stage.
pub(super) struct StagedRepairUpload {
    pub(super) ctx: Box<RekeyContext>,
    pub(super) carried_plans: Vec<ContainerRotationPlan>,
    pub(super) stage_id: String,
    pub(super) chunks: Vec<Value>,
    pub(super) next_chunk: usize,
}

pub(super) fn build_stage_create_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
) -> Result<HttpRequest, SyncError> {
    let body = build_create_carried_rekey_stage_body(
        &primary_plan.head.organization_id,
        CarriedRekeyStageTarget::ContainerRotation {
            target_container_id: &primary_plan.head.container_id,
        },
        unique_ids,
    );
    deps.env.build_json_request(
        HttpMethod::Post,
        "/containers/carried-rekey-stages",
        Some(&body),
        true,
    )
}

pub(super) fn build_stage_chunk_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    stage_id: &str,
    chunk_body: &Value,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    let path = format!("/containers/carried-rekey-stages/{stage_id}/chunks");
    deps.env
        .build_json_request(HttpMethod::Put, &path, Some(chunk_body), true)
}

pub(super) fn build_staged_promote_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    endpoint: &str,
    primary_plan: &ContainerRotationPlan,
    stage_id: &str,
) -> Result<HttpRequest, SyncError> {
    let mut body = primary_plan.request.clone();
    if let Some(obj) = body.as_object_mut() {
        let _ = obj.remove("containerRekeys");
        let _ = obj.insert(
            "carriedRekeyStageId".to_owned(),
            Value::String(stage_id.to_owned()),
        );
    }
    deps.env
        .build_json_request(HttpMethod::Post, endpoint, Some(&body), true)
}

pub(super) fn build_stage_abandon_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    stage_id: &str,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    let path = format!("/containers/carried-rekey-stages/{stage_id}");
    deps.env
        .build_json_request(HttpMethod::Delete, &path, None, true)
}

pub(super) fn build_staged_chunks_for_plans(
    unique_ids: &[String],
    carried_plans: &[ContainerRotationPlan],
) -> Result<Vec<Value>, SyncError> {
    let entries: Vec<(String, Value)> = unique_ids
        .iter()
        .zip(carried_plans.iter())
        .map(|(cid, plan)| (cid.clone(), plan.request.clone()))
        .collect();
    let chunks = chunk_staged_carried_rekeys(&entries);
    if chunks.is_empty() {
        return Err(SyncError::protocol(
            "staged carried-rekey repair produced no upload chunks",
        ));
    }
    Ok(chunks)
}

impl RepairDocumentAncestorsStep {
    pub(super) fn step_carried_stage<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        staged: StagedRepairPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match staged {
            StagedRepairPhase::Create(upload) => {
                let raw = require_incoming_response(incoming, "carried_stage_create")?;
                self.handle_carried_stage_create(deps, upload, raw)
            }
            StagedRepairPhase::ChunkUpload(upload) => {
                let raw = require_incoming_response(incoming, "carried_stage_chunk_upload")?;
                self.handle_carried_stage_chunk_upload(deps, upload, raw)
            }
            StagedRepairPhase::Abandon { pending_error, .. } => {
                let _ = require_incoming_response(incoming, "carried_stage_abandon");
                Err(*pending_error)
            }
        }
    }

    pub(super) fn abandon_stage_with_error<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        stage_id: &str,
        on_failure: OnFailure,
        pending_error: RepairStepError,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match build_stage_abandon_request(deps, stage_id) {
            Ok(req) => {
                self.phase = RepairPhase::CarriedStage(StagedRepairPhase::Abandon {
                    on_failure,
                    pending_error: Box::new(pending_error),
                });
                Ok(Some(req))
            }
            Err(_) => Err(pending_error),
        }
    }

    pub(super) fn handle_carried_stage_create<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut upload: Box<StagedRepairUpload>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let resp = match decode_step_json_response(raw) {
            Ok(resp) => resp,
            Err(err) => {
                return Err(classify_rekey_error(
                    deps.exec,
                    &upload.ctx.target.projection,
                    &upload.ctx.level.id,
                    err,
                ));
            }
        };
        let status = parse_carried_rekey_stage_status(&resp)?;
        let on_failure = upload.ctx.level.needed_by.on_failure(OnFailure::KeepKeys);
        upload.stage_id = status.stage_id;
        let first_chunk = upload
            .chunks
            .first()
            .ok_or_else(|| SyncError::protocol("carried-rekey stage has no chunks to upload"))?;
        let req = match build_stage_chunk_request(deps, &upload.stage_id, first_chunk) {
            Ok(req) => req,
            Err(err) => {
                return self.abandon_stage_with_error(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    err.into(),
                );
            }
        };
        upload.next_chunk = 1;
        self.phase = RepairPhase::CarriedStage(StagedRepairPhase::ChunkUpload(upload));
        Ok(Some(req))
    }

    pub(super) fn handle_carried_stage_chunk_upload<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut upload: Box<StagedRepairUpload>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let on_failure = upload.ctx.level.needed_by.on_failure(OnFailure::KeepKeys);
        let resp = match decode_step_json_response(raw) {
            Ok(resp) => resp,
            Err(err) => {
                let classified = classify_rekey_error(
                    deps.exec,
                    &upload.ctx.target.projection,
                    &upload.ctx.level.id,
                    err,
                );
                return self.abandon_stage_with_error(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    classified,
                );
            }
        };
        let status = match parse_carried_rekey_stage_status(&resp) {
            Ok(status) => status,
            Err(err) => {
                return self.abandon_stage_with_error(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    err.into(),
                );
            }
        };
        if let Some(chunk) = upload.chunks.get(upload.next_chunk) {
            let req = match build_stage_chunk_request(deps, &upload.stage_id, chunk) {
                Ok(req) => req,
                Err(err) => {
                    return self.abandon_stage_with_error(
                        deps,
                        &upload.stage_id,
                        on_failure,
                        err.into(),
                    );
                }
            };
            upload.next_chunk += 1;
            self.phase = RepairPhase::CarriedStage(StagedRepairPhase::ChunkUpload(upload));
            return Ok(Some(req));
        }
        if !status.stale_container_ids.is_empty() {
            let err = SyncError::protocol(
                "carried-rekey stage became stale during chunk upload; refresh target and retry",
            );
            return self.abandon_stage_with_error(deps, &upload.stage_id, on_failure, err.into());
        }
        let promote_req = match build_staged_promote_request(
            deps,
            &upload.ctx.endpoint,
            &upload.ctx.primary_plan,
            &upload.stage_id,
        ) {
            Ok(req) => req,
            Err(err) => {
                return self.abandon_stage_with_error(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    err.into(),
                );
            }
        };
        self.phase = RepairPhase::AwaitCarriedRekeyPost {
            ctx: upload.ctx,
            carried_plans: upload.carried_plans,
            stage_id: Some(upload.stage_id),
        };
        Ok(Some(promote_req))
    }
}
