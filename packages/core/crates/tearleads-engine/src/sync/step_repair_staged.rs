//! Staged carried-rekey upload, promotion, and best-effort abandonment phases
//! for [`super::step_repair::RepairDocumentAncestorsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use super::MAX_WORKFLOW_HTTP_STEPS;
use super::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use super::mutations::carried_rekey_stages::{
    CarriedRekeyStageConflict, CarriedRekeyStageTarget, MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS,
    build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
    parse_carried_rekey_stage_conflict, parse_carried_rekey_stage_status,
    should_skip_stage_abandon,
};
use super::mutations::wire_types::{ContainerMutationPlanHead, carried_rekey_stage_stale_error};
use super::mutations::{
    ContainerRotationPlan, MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
};
use super::projections_citations::MAX_WRITER_PROJECTION_BATCH_ITEMS;
use super::step_http::{
    StepPorts, StepRuntimeDeps, decode_step_json_response, require_incoming_response,
};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::{RekeyContext, RepairDocumentAncestorsStep, RepairPhase};
use super::step_repair_carried::commit_rotation_ack;
use super::step_repair_people::{NeededBy, OnFailure};
use super::step_repair_targets::{RepairStepError, classify_rekey_error};
use super::{SyncError, validate_path_segment};

/// Conservative HTTP request estimate to query, upload (if staged), and submit
/// `descendant_count` carried descendant rekeys.
pub(super) const fn estimated_carried_rekey_steps(descendant_count: usize) -> usize {
    let query_pages = descendant_count.div_ceil(MAX_WRITER_PROJECTION_BATCH_ITEMS);
    let stage_steps = if descendant_count > MAX_ROTATION_CONTAINER_REKEYS {
        1_usize.saturating_add(descendant_count.div_ceil(MAX_STAGED_CARRIED_REKEYS_CHUNK))
    } else {
        0
    };
    query_pages.saturating_add(stage_steps).saturating_add(1)
}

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

    pub(super) fn has_budget_for_staged_retry(
        &self,
        needed_by: &NeededBy,
        carried_count: usize,
    ) -> bool {
        // abandon + fetch level + initial 409 rekey + carried work + refresh target
        let retry_steps = estimated_carried_rekey_steps(carried_count).saturating_add(4);
        if self.keys_can_wait && matches!(needed_by, NeededBy::People(_)) {
            return retry_steps <= self.spent.left_for_recites();
        }
        self.spent.requests_sent().saturating_add(retry_steps) <= MAX_WORKFLOW_HTTP_STEPS
    }

    pub(super) fn retry_or_fail_staged_conflict<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        ctx: RekeyContext,
        stage_id: &str,
        carried_count: usize,
        on_failure: OnFailure,
        fallback_error: RepairStepError,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let mut level = ctx.level;
        if level.stage_stale_retries < MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS
            && self.has_budget_for_staged_retry(&level.needed_by, carried_count)
        {
            level.stage_stale_retries = level.stage_stale_retries.saturating_add(1);
            let next_phase = RepairPhase::FetchStaleLevelContainer {
                sub: Box::new(FetchVerifiedProjectionStep::container(level.id.clone())),
                target: ctx.target,
                level,
            };
            return self.abandon_stage_then(
                deps,
                stage_id,
                on_failure,
                AfterStageAbandon::Resume(Box::new(next_phase)),
            );
        }
        self.abandon_stage_then(
            deps,
            stage_id,
            on_failure,
            AfterStageAbandon::Fail(Box::new(fallback_error)),
        )
    }

    pub(super) fn is_retryable_stage_promote_conflict(err: &SyncError) -> bool {
        matches!(
            parse_carried_rekey_stage_conflict(err),
            Ok(Some(
                CarriedRekeyStageConflict::Stale { .. }
                    | CarriedRekeyStageConflict::Incomplete { .. }
            ))
        )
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
                let skip_abandon = should_skip_stage_abandon(&err);
                let classified = classify_rekey_error(
                    deps.exec,
                    &upload.ctx.target.projection,
                    &upload.ctx.level.id,
                    err,
                );
                if skip_abandon {
                    return Err(classified);
                }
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
            let carried_count = upload.carried_plans.len();
            let err = classify_rekey_error(
                deps.exec,
                &upload.ctx.target.projection,
                &upload.ctx.level.id,
                carried_rekey_stage_stale_error(
                    "carried-rekey stage became stale during chunk upload",
                    &status.stale_container_ids,
                ),
            );
            return self.retry_or_fail_staged_conflict(
                deps,
                *upload.ctx,
                &upload.stage_id,
                carried_count,
                on_failure,
                err,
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

    pub(super) fn handle_carried_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        carried_plans: &[ContainerRotationPlan],
        stage_id: Option<String>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let carried_heads: Vec<ContainerMutationPlanHead> =
                    carried_plans.iter().map(|p| p.head.clone()).collect();
                let ack = parse_and_verify_container_rotation_ack(
                    &ctx.primary_plan.head,
                    &carried_heads,
                    &resp,
                )?;
                commit_rotation_ack(deps, &ctx.primary_plan, carried_plans, &ack)?;
                self.record_repaired_ack(&ack);
                self.phase = RepairPhase::RefreshTarget {
                    sub: Box::new(FetchVerifiedProjectionStep::container(
                        ctx.target.container_id.clone(),
                    )),
                    target: ctx.target,
                };
                Ok(None)
            }
            Err(err) => {
                if let Some(ref sid) = stage_id
                    && Self::is_retryable_stage_promote_conflict(&err)
                {
                    let on_failure = ctx.level.needed_by.on_failure(OnFailure::KeepKeys);
                    let fallback =
                        classify_rekey_error(deps.exec, &ctx.target.projection, &ctx.level.id, err);
                    return self.retry_or_fail_staged_conflict(
                        deps,
                        *ctx,
                        sid,
                        carried_plans.len(),
                        on_failure,
                        fallback,
                    );
                }
                let on_failure = ctx.level.needed_by.on_failure(OnFailure::ReadAgain);
                match self.handle_rekey_refusal(deps, ctx, err) {
                    Ok(()) => {
                        if let Some(stage_id) = stage_id {
                            let next = std::mem::replace(&mut self.phase, RepairPhase::NextTarget);
                            let next_on_failure = next.on_failure();
                            self.abandon_stage_then(
                                deps,
                                &stage_id,
                                next_on_failure,
                                AfterStageAbandon::Resume(Box::new(next)),
                            )
                        } else {
                            Ok(None)
                        }
                    }
                    Err(repair_err) => {
                        if let Some(stage_id) = stage_id
                            && !should_skip_stage_abandon(repair_err.as_sync_error())
                        {
                            self.abandon_stage_then(
                                deps,
                                &stage_id,
                                on_failure,
                                AfterStageAbandon::Fail(Box::new(repair_err)),
                            )
                        } else {
                            Err(repair_err)
                        }
                    }
                }
            }
        }
    }
}
