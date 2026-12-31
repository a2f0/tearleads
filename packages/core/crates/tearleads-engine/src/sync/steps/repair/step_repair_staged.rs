//! Staged carried-rekey upload, promotion, and best-effort abandonment phases
//! for [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].

#[path = "step_repair_staged_retry.rs"]
mod retry;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use crate::sync::MAX_WORKFLOW_HTTP_STEPS;
use crate::sync::SyncError;
use crate::sync::mutations::ContainerRotationPlan;
use crate::sync::mutations::ack_verify::parse_and_verify_container_rotation_ack;
use crate::sync::mutations::carried_rekey_stages::{
    CarriedRekeyStageConflict, MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS,
    parse_carried_rekey_stage_conflict, parse_carried_rekey_stage_status,
    should_skip_stage_abandon,
};
use crate::sync::mutations::carried_rekey_stages_policy::carried_rekey_stage_stale_error;
use crate::sync::mutations::wire_types::ContainerMutationPlanHead;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair::{
    RekeyContext, RepairDocumentAncestorsStep, RepairPhase,
};
use crate::sync::steps::repair::step_repair_carried::commit_rotation_ack;
use crate::sync::steps::repair::step_repair_parse::{
    StageChunkBodyWire, VerifiedContainerProjectionRef,
};
use crate::sync::steps::repair::step_repair_people::{NeededBy, OnFailure};
use crate::sync::steps::repair::step_repair_targets::{
    FetchStaleLevelState, RepairStepError, classify_rekey_error,
};
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, decode_step_json_response, require_incoming_response,
};

use self::retry::{
    RESERVED_CALLER_WRITE_STEPS, StagedConflictRetry, build_stage_abandon_request,
    build_stage_chunk_request, build_staged_promote_request, estimated_staged_retry_steps,
};
pub(in crate::sync) use self::retry::{
    StageRetryState, build_stage_create_request, build_staged_chunks_for_plans,
    estimated_carried_rekey_steps,
};

/// Metadata retained for an open carried-rekey stage awaiting promotion.
pub(in crate::sync) struct StagedRepairUpload {
    pub(in crate::sync) stage_id: String,
    pub(in crate::sync) chunk_count: usize,
}

/// Continuation executed once a best-effort `DELETE` stage abandonment settles.
pub(in crate::sync) enum AfterStageAbandon {
    Fail(Box<RepairStepError>),
    Resume(Box<RepairPhase>),
}

/// Sub-phases of a staged carried-rekey upload during ancestor repair.
pub(in crate::sync) enum StagedRepairPhase {
    Create(Box<StagedRepairCreate>),
    ChunkUpload(Box<StagedRepairChunkUpload>),
    Abandon {
        on_failure: OnFailure,
        after: AfterStageAbandon,
    },
}

impl StagedRepairPhase {
    pub(in crate::sync) fn on_failure(&self) -> OnFailure {
        match self {
            Self::Create(create) => create.ctx.level.needed_by.on_failure(OnFailure::KeepKeys),
            Self::ChunkUpload(upload) => upload.ctx.level.needed_by.on_failure(OnFailure::KeepKeys),
            Self::Abandon { on_failure, .. } => on_failure.clone(),
        }
    }
}

/// State held while waiting for `POST /containers/carried-rekey-stages`.
pub(in crate::sync) struct StagedRepairCreate {
    pub(in crate::sync) ctx: Box<RekeyContext>,
    pub(in crate::sync) carried_plans: Vec<ContainerRotationPlan>,
    pub(in crate::sync) chunks: Vec<Value>,
}

/// State held while uploading bounded `PUT .../chunks` batches into an open stage.
pub(in crate::sync) struct StagedRepairChunkUpload {
    pub(in crate::sync) ctx: Box<RekeyContext>,
    pub(in crate::sync) carried_plans: Vec<ContainerRotationPlan>,
    pub(in crate::sync) stage_id: String,
    pub(in crate::sync) chunks: Vec<Value>,
    pub(in crate::sync) next_chunk: usize,
}

impl RepairDocumentAncestorsStep {
    pub(in crate::sync) fn step_carried_stage<P: StepPorts>(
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

    pub(in crate::sync) fn has_budget_for_staged_retry(
        &self,
        needed_by: &NeededBy,
        carried_count: usize,
        chunk_count: usize,
    ) -> bool {
        let retry_steps = estimated_staged_retry_steps(carried_count, chunk_count);
        if self.keys_can_wait && matches!(needed_by, NeededBy::People(_)) {
            return retry_steps <= self.spent.left_for_recites();
        }
        self.spent
            .requests_sent()
            .saturating_add(retry_steps)
            .saturating_add(RESERVED_CALLER_WRITE_STEPS)
            <= MAX_WORKFLOW_HTTP_STEPS
    }

    fn retry_or_fail_staged_conflict<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        ctx: RekeyContext,
        retry: &StagedConflictRetry<'_>,
        on_failure: OnFailure,
        fallback_error: RepairStepError,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let mut level = ctx.level;
        if level.stage_retry.retries < MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS
            && self.has_budget_for_staged_retry(
                &level.needed_by,
                retry.carried_plans.len(),
                retry.chunk_count,
            )
        {
            level.stage_retry.retries = level.stage_retry.retries.saturating_add(1);
            level
                .stage_retry
                .record_stale(retry.carried_plans, retry.stale_ids);
            let next_phase = RepairPhase::FetchStaleLevelContainer(FetchStaleLevelState {
                sub: Box::new(FetchVerifiedProjectionStep::container(level.id.clone())),
                target: ctx.target,
                level,
            });
            return self.abandon_stage_then(
                deps,
                retry.stage_id,
                on_failure,
                AfterStageAbandon::Resume(Box::new(next_phase)),
            );
        }
        self.abandon_stage_then(
            deps,
            retry.stage_id,
            on_failure,
            AfterStageAbandon::Fail(Box::new(fallback_error)),
        )
    }

    fn retryable_promote_stale_ids(err: &SyncError) -> Option<Vec<String>> {
        match parse_carried_rekey_stage_conflict(err) {
            Ok(Some(CarriedRekeyStageConflict::Stale {
                stale_container_ids,
            })) => Some(stale_container_ids),
            Ok(Some(CarriedRekeyStageConflict::Incomplete { .. })) => Some(Vec::new()),
            _ => None,
        }
    }

    pub(in crate::sync) fn abandon_stage_then<P: StepPorts>(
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

    pub(in crate::sync) fn handle_carried_stage_create<P: StepPorts>(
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
                    VerifiedContainerProjectionRef::from_verified(&create.ctx.target.projection),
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
        let req = match build_stage_chunk_request(deps, &stage_id, StageChunkBodyWire(first_chunk))
        {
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

    pub(in crate::sync) fn handle_carried_stage_chunk_upload<P: StepPorts>(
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
                    VerifiedContainerProjectionRef::from_verified(&upload.ctx.target.projection),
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
            let err = classify_rekey_error(
                deps.exec,
                VerifiedContainerProjectionRef::from_verified(&upload.ctx.target.projection),
                &upload.ctx.level.id,
                carried_rekey_stage_stale_error(
                    "carried-rekey stage became stale during chunk upload",
                    &status.stale_container_ids,
                ),
            );
            let retry = StagedConflictRetry {
                stage_id: &upload.stage_id,
                chunk_count: upload.chunks.len(),
                carried_plans: &upload.carried_plans,
                stale_ids: &status.stale_container_ids,
            };
            return self.retry_or_fail_staged_conflict(deps, *upload.ctx, &retry, on_failure, err);
        }
        if let Some(chunk) = upload.chunks.get(upload.next_chunk) {
            let req = match build_stage_chunk_request(
                deps,
                &upload.stage_id,
                StageChunkBodyWire(chunk),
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
        let chunk_count = upload.chunks.len();
        self.phase = RepairPhase::AwaitCarriedRekeyPost {
            ctx: upload.ctx,
            carried_plans: upload.carried_plans,
            stage: Some(StagedRepairUpload {
                stage_id: upload.stage_id,
                chunk_count,
            }),
        };
        Ok(Some(promote_req))
    }

    pub(in crate::sync) fn handle_carried_rekey_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        carried_plans: &[ContainerRotationPlan],
        stage: Option<StagedRepairUpload>,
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
                if let Some(ref staged) = stage
                    && let Some(stale_ids) = Self::retryable_promote_stale_ids(&err)
                {
                    let on_failure = ctx.level.needed_by.on_failure(OnFailure::KeepKeys);
                    let target_ref =
                        VerifiedContainerProjectionRef::from_verified(&ctx.target.projection);
                    let fallback = classify_rekey_error(deps.exec, target_ref, &ctx.level.id, err);
                    let retry = StagedConflictRetry {
                        stage_id: &staged.stage_id,
                        chunk_count: staged.chunk_count,
                        carried_plans,
                        stale_ids: &stale_ids,
                    };
                    return self
                        .retry_or_fail_staged_conflict(deps, *ctx, &retry, on_failure, fallback);
                }
                let stage_id = stage.map(|staged| staged.stage_id);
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
