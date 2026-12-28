//! Staged carried-rekey upload, promotion, and best-effort abandonment phases
//! for [`super::step_repair::RepairDocumentAncestorsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::error::HttpStatusError;
use super::mutations::carried_rekey_stages::{
    CarriedRekeyStageTarget, MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS,
    build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
    parse_carried_rekey_stage_status,
};
use super::mutations::{CODE_CARRIED_REKEY_STAGE_STALE, ContainerRotationPlan};
use super::step_http::{
    StepPorts, StepRuntimeDeps, decode_step_json_response, require_incoming_response,
};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::{RekeyContext, RepairDocumentAncestorsStep, RepairPhase};
use super::step_repair_people::OnFailure;
use super::step_repair_targets::{RepairStepError, classify_rekey_error};
use super::{SyncError, validate_path_segment};

/// Continuation executed once a best-effort `DELETE` stage abandonment settles.
pub(super) enum AfterStageAbandon {
    Fail(Box<RepairStepError>),
    Resume(Box<RepairPhase>),
}

/// Sub-phases of a staged carried-rekey upload during ancestor repair.
pub(super) enum StagedRepairPhase {
    Create(Box<StagedRepairCreate>),
    ChunkUpload(Box<StagedRepairChunkUpload>),
    Abandon {
        on_failure: OnFailure,
        after: AfterStageAbandon,
    },
}

impl StagedRepairPhase {
    pub(super) fn on_failure(&self) -> OnFailure {
        match self {
            Self::Create(create) => create.ctx.level.needed_by.on_failure(OnFailure::KeepKeys),
            Self::ChunkUpload(upload) => upload.ctx.level.needed_by.on_failure(OnFailure::KeepKeys),
            Self::Abandon { on_failure, .. } => on_failure.clone(),
        }
    }
}

/// State held while waiting for `POST /containers/carried-rekey-stages`.
pub(super) struct StagedRepairCreate {
    pub(super) ctx: Box<RekeyContext>,
    pub(super) carried_plans: Vec<ContainerRotationPlan>,
    pub(super) chunks: Vec<Value>,
}

/// State held while uploading bounded `PUT .../chunks` batches into an open stage.
pub(super) struct StagedRepairChunkUpload {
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

fn stale_stage_conflict_error() -> SyncError {
    SyncError::HttpStatus(Box::new(HttpStatusError {
        status: 409,
        code: Some(CODE_CARRIED_REKEY_STAGE_STALE.to_owned()),
        message: "carried-rekey stage became stale during chunk upload".to_owned(),
        retry_after_ms: None,
        body: None,
    }))
}

impl RepairDocumentAncestorsStep {
    pub(super) fn step_carried_stage<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        staged: StagedRepairPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match staged {
            StagedRepairPhase::Create(create) => {
                let raw = require_incoming_response(incoming, "carried_stage_create")?;
                self.handle_carried_stage_create(deps, *create, raw)
            }
            StagedRepairPhase::ChunkUpload(upload) => {
                let raw = require_incoming_response(incoming, "carried_stage_chunk_upload")?;
                self.handle_carried_stage_chunk_upload(deps, upload, raw)
            }
            StagedRepairPhase::Abandon { after, .. } => {
                let _ = require_incoming_response(incoming, "carried_stage_abandon");
                match after {
                    AfterStageAbandon::Fail(err) => Err(*err),
                    AfterStageAbandon::Resume(next) => {
                        self.phase = *next;
                        Ok(None)
                    }
                }
            }
        }
    }

    pub(super) fn abandon_stage_then<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        stage_id: &str,
        on_failure: OnFailure,
        after: AfterStageAbandon,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match build_stage_abandon_request(deps, stage_id) {
            Ok(req) => {
                self.phase =
                    RepairPhase::CarriedStage(StagedRepairPhase::Abandon { on_failure, after });
                Ok(Some(req))
            }
            Err(_) => match after {
                AfterStageAbandon::Fail(err) => Err(*err),
                AfterStageAbandon::Resume(next) => {
                    self.phase = *next;
                    Ok(None)
                }
            },
        }
    }

    pub(super) fn handle_carried_stage_create<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        create: StagedRepairCreate,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let resp = match decode_step_json_response(raw) {
            Ok(resp) => resp,
            Err(err) => {
                return Err(classify_rekey_error(
                    deps.exec,
                    &create.ctx.target.projection,
                    &create.ctx.level.id,
                    err,
                ));
            }
        };
        let status = parse_carried_rekey_stage_status(&resp)?;
        let on_failure = create.ctx.level.needed_by.on_failure(OnFailure::KeepKeys);
        let stage_id = status.stage_id;
        let first_chunk = create
            .chunks
            .first()
            .ok_or_else(|| SyncError::protocol("carried-rekey stage has no chunks to upload"))?;
        let req = match build_stage_chunk_request(deps, &stage_id, first_chunk) {
            Ok(req) => req,
            Err(err) => {
                return self.abandon_stage_then(
                    deps,
                    &stage_id,
                    on_failure,
                    AfterStageAbandon::Fail(Box::new(err.into())),
                );
            }
        };
        self.phase = RepairPhase::CarriedStage(StagedRepairPhase::ChunkUpload(Box::new(
            StagedRepairChunkUpload {
                ctx: create.ctx,
                carried_plans: create.carried_plans,
                stage_id,
                chunks: create.chunks,
                next_chunk: 1,
            },
        )));
        Ok(Some(req))
    }

    pub(super) fn handle_carried_stage_chunk_upload<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut upload: Box<StagedRepairChunkUpload>,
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
                return self.abandon_stage_then(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    AfterStageAbandon::Fail(Box::new(classified)),
                );
            }
        };
        let status = match parse_carried_rekey_stage_status(&resp) {
            Ok(status) => status,
            Err(err) => {
                return self.abandon_stage_then(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    AfterStageAbandon::Fail(Box::new(err.into())),
                );
            }
        };
        if !status.stale_container_ids.is_empty() {
            let mut level = upload.ctx.level;
            if level.stage_stale_retries < MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS {
                level.stage_stale_retries = level.stage_stale_retries.saturating_add(1);
                let next_phase = RepairPhase::FetchStaleLevelContainer {
                    sub: Box::new(FetchVerifiedProjectionStep::container(level.id.clone())),
                    target: upload.ctx.target,
                    level,
                };
                return self.abandon_stage_then(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    AfterStageAbandon::Resume(Box::new(next_phase)),
                );
            }
            let err = classify_rekey_error(
                deps.exec,
                &upload.ctx.target.projection,
                &level.id,
                stale_stage_conflict_error(),
            );
            return self.abandon_stage_then(
                deps,
                &upload.stage_id,
                on_failure,
                AfterStageAbandon::Fail(Box::new(err)),
            );
        }
        if let Some(chunk) = upload.chunks.get(upload.next_chunk) {
            let req = match build_stage_chunk_request(deps, &upload.stage_id, chunk) {
                Ok(req) => req,
                Err(err) => {
                    return self.abandon_stage_then(
                        deps,
                        &upload.stage_id,
                        on_failure,
                        AfterStageAbandon::Fail(Box::new(err.into())),
                    );
                }
            };
            upload.next_chunk += 1;
            self.phase = RepairPhase::CarriedStage(StagedRepairPhase::ChunkUpload(upload));
            return Ok(Some(req));
        }
        let promote_req = match build_staged_promote_request(
            deps,
            &upload.ctx.endpoint,
            &upload.ctx.primary_plan,
            &upload.stage_id,
        ) {
            Ok(req) => req,
            Err(err) => {
                return self.abandon_stage_then(
                    deps,
                    &upload.stage_id,
                    on_failure,
                    AfterStageAbandon::Fail(Box::new(err.into())),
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
