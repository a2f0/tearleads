//! Post-rekey phase dispatch, and reading the recipients of a rekey, for
//! [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};

use crate::sync::SyncError;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::ContainerRotationAck;
use crate::sync::mutations::wire_types::classify_container_mutation_http_error;
use crate::sync::mutations::workflows_move_recite::projection_path_intersects;
use crate::sync::proj::projections_citations::MAX_WRITER_PROJECTION_BATCH_ITEMS;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::{
    OutdatedRecipients, RecipientRefreshStep,
};
use crate::sync::steps::repair::step_repair::{
    AfterRecite, CarriedReads, RekeyContext, RepairDocumentAncestorsStep, RepairPhase,
    TargetRepairState,
};
use crate::sync::steps::repair::step_repair_carried::{
    build_descendant_batch_request, collect_carried_signer_reads, decode_descendant_batch_page,
    people_of_descendants,
};
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::steps::repair::step_repair_people::{Level, PeopleForAKey};
use crate::sync::steps::repair::step_repair_targets::{
    ContainerFetchPhase, RepairStepError, classify_rekey_error,
};
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response,
};

/// Unboxed state carried while [`RepairPhase::RefreshRecipients`] reads outdated
/// recipients for `level` before submitting its primary rekey.
pub(in crate::sync) struct RefreshRecipientsState {
    pub(in crate::sync) target: Box<TargetRepairState>,
    pub(in crate::sync) level: Level,
    pub(in crate::sync) stale_proj: Value,
    pub(in crate::sync) people: PeopleForAKey,
}

impl RepairDocumentAncestorsStep {
    pub(in crate::sync) fn step_post_rekey_phase<P: StepPorts>(
        &mut self,
        phase: RepairPhase,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<SyncStepProgress<Value>>, RepairStepError> {
        match phase {
            RepairPhase::AwaitRekeyPost(ctx) => {
                let raw = require_incoming_response(incoming, "rekey_post")?;
                Ok(self
                    .handle_rekey_post(deps, ctx, raw)?
                    .map(SyncStepProgress::NeedHttp))
            }
            RepairPhase::AwaitCarriedDescendantProjections {
                ctx,
                unique_ids,
                fetched_count,
                served_by_id,
            } => {
                let raw = require_incoming_response(incoming, "carried_descendant_projs")?;
                Ok(self
                    .handle_carried_descendants_batch(
                        deps,
                        ctx,
                        unique_ids,
                        fetched_count,
                        served_by_id,
                        raw,
                    )?
                    .map(SyncStepProgress::NeedHttp))
            }
            RepairPhase::RefreshCarriedRecipients {
                ctx,
                unique_ids,
                served_by_id,
                reads,
            } => Ok(self
                .step_refresh_carried_recipients(
                    deps,
                    ctx,
                    unique_ids,
                    served_by_id,
                    reads,
                    incoming,
                )?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::RefreshCitedPolicies { ctx, refresh } => Ok(self
                .step_refresh_cited_policies(deps, ctx, refresh, incoming)?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::CarriedStage(staged) => Ok(self
                .step_carried_stage(deps, staged, incoming)?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::AwaitCarriedRekeyPost {
                ctx,
                carried_plans,
                stage,
            } => {
                let raw = require_incoming_response(incoming, "carried_rekey_post")?;
                Ok(self
                    .handle_carried_rekey_post(deps, ctx, &carried_plans, stage, raw)?
                    .map(SyncStepProgress::NeedHttp))
            }
            RepairPhase::RefreshTarget { target, sub } => Ok(self
                .step_refresh_target(deps, target, sub, incoming, warmed_users)?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::ReciteDescendants { mut sub, then } => match sub.step(deps, incoming)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = RepairPhase::ReciteDescendants { sub, then };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(recited_ids) => match then {
                    AfterRecite::Fail(err) => Err(err),
                    AfterRecite::Continue => {
                        if self.document_id.is_none()
                            && let Some(proj) = self.result.as_ref()
                            && projection_path_intersects(
                                crate::sync::mutations::ContainerProjectionWire::from_wire(proj),
                                |cid| recited_ids.contains(cid),
                            )
                            && let Some(cid) = proj.get("containerId").and_then(Value::as_str)
                        {
                            self.phase = RepairPhase::RefreshDocumentProjection(Box::new(
                                FetchVerifiedProjectionStep::container(cid.to_owned()),
                            ));
                            return Ok(None);
                        }
                        self.phase = RepairPhase::NextTarget;
                        Ok(None)
                    }
                },
            },
            RepairPhase::RefreshDocumentProjection(sub) => Ok(Some(
                self.step_refresh_doc_projection(deps, sub, incoming, warmed_users)?,
            )),
            _ => unreachable!(),
        }
    }

    fn step_refresh_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshTarget { target, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(refreshed) => {
                self.rollback.settle();
                target.projection = refreshed;
                target.refetched = true;
                self.phase = RepairPhase::InspectTarget(target);
                Ok(None)
            }
        }
    }

    fn step_refresh_doc_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshDocumentProjection(sub);
                Ok(SyncStepProgress::NeedHttp(req))
            }
            SyncStepProgress::Done(refreshed) => {
                self.require_own_name(VerifiedDocumentHeadRef::from_verified(&refreshed))?;
                if self.document_id.is_some() {
                    self.did_refetch_document = true;
                }
                Ok(SyncStepProgress::Done(refreshed))
            }
        }
    }

    pub(in crate::sync) fn step_refresh_recipients<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: RefreshRecipientsState,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match state.people.step(deps, &state.level, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::RefreshRecipients(state);
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(())) => {
                self.submit_primary_rekey(deps, state.target, state.level, state.stale_proj)
            }
            Err(err) if self.rollback.excuses(&err) => {
                self.phase = RepairPhase::PlanRekey {
                    target: state.target,
                    level: state.level,
                    stale_proj: state.stale_proj,
                };
                Ok(None)
            }
            Err(err) => Err(err.into()),
        }
    }

    pub(in crate::sync) fn handle_carried_descendants_batch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        fetched_count: usize,
        mut served_by_id: BTreeMap<String, Value>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let page_end = (fetched_count + MAX_WRITER_PROJECTION_BATCH_ITEMS).min(unique_ids.len());
        let current_page = unique_ids.get(fetched_count..page_end).unwrap_or_default();
        decode_descendant_batch_page(current_page, raw, &mut served_by_id)?;
        if page_end < unique_ids.len() {
            let next_end = (page_end + MAX_WRITER_PROJECTION_BATCH_ITEMS).min(unique_ids.len());
            let next_page = unique_ids.get(page_end..next_end).unwrap_or_default();
            let req = build_descendant_batch_request(deps, next_page)?;
            self.phase = RepairPhase::AwaitCarriedDescendantProjections {
                ctx,
                unique_ids,
                fetched_count: page_end,
                served_by_id,
            };
            return Ok(Some(req));
        }
        let reads = collect_carried_signer_reads(
            deps,
            &ctx.primary_plan.head.organization_id,
            &served_by_id,
        )?;
        self.step_refresh_carried_recipients(deps, ctx, unique_ids, served_by_id, reads, None)
    }

    fn step_refresh_carried_recipients<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        unique_ids: Vec<String>,
        served_by_id: BTreeMap<String, Value>,
        mut reads: CarriedReads,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        let progress = loop {
            let signers = match &mut reads {
                CarriedReads::People(people) => {
                    break people.step(deps, &ctx.level, incoming.take());
                }
                CarriedReads::Signers(signers) => signers,
            };
            let warmed = match signers.step(deps, incoming.take()) {
                Ok(SyncStepProgress::Done(warmed)) => warmed,
                Ok(SyncStepProgress::NeedHttp(req)) => break Ok(SyncStepProgress::NeedHttp(req)),
                Err(err) => break Err(err),
            };
            match people_of_descendants(
                deps,
                &ctx.primary_plan,
                &served_by_id,
                warmed.held,
                warmed.staged,
            ) {
                Ok(people) => {
                    let people = self.people_for_key(deps, (&ctx.target, &ctx.level), people)?;
                    reads = CarriedReads::People(people);
                }
                Err(err) => break Err(err),
            }
        };
        match progress {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::RefreshCarriedRecipients {
                    ctx,
                    unique_ids,
                    served_by_id,
                    reads,
                };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(())) => {
                self.submit_carried_rekey(deps, ctx, unique_ids, &served_by_id)
            }
            Err(err) if self.rollback.excuses(&err) => {
                Ok(Some(self.query_descendants(deps, ctx, unique_ids)?))
            }
            Err(err) => Err(err.into()),
        }
    }

    /// Reads the policies that the server says are newer than the cited ones, and
    /// otherwise reports its refusal of the rekey.
    pub(in crate::sync) fn handle_rekey_refusal<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        err: SyncError,
    ) -> Result<(), RepairStepError> {
        let cited = OutdatedRecipients::named_by(
            deps.storage,
            Some(&ctx.primary_plan.head.organization_id),
            &err,
            deps.exec,
            &mut self.policy_reads,
        )?;
        if cited.is_empty() {
            let classified = classify_container_mutation_http_error(err);
            return Err(classify_rekey_error(
                deps.exec,
                VerifiedContainerProjectionRef::from_verified(&ctx.target.projection),
                &ctx.level.id,
                classified,
            ));
        }
        self.rollback.query_sent();
        self.phase = RepairPhase::RefreshCitedPolicies {
            ctx,
            refresh: RecipientRefreshStep::new(cited),
        };
        Ok(())
    }

    fn step_refresh_cited_policies<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        ctx: Box<RekeyContext>,
        mut refresh: RecipientRefreshStep,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match refresh.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::RefreshCitedPolicies { ctx, refresh };
                return Ok(Some(req));
            }
            Ok(SyncStepProgress::Done(())) => {}
            // The rekey is planned from a fresh copy next, which reads the group again.
            Err(err) if self.rollback.excuses(&err) => {}
            Err(err) => return Err(err),
        }
        self.phase = ContainerFetchPhase::stale_level(ctx.target, ctx.level);
        Ok(None)
    }

    /// Keeps that the folder has a new key, which leaves those below it outdated.
    pub(in crate::sync) fn record_repaired(&mut self, cid: &str) {
        let _ = self.tried.insert(cid.to_owned());
        if !self.repaired_containers.iter().any(|c| c == cid) {
            self.repaired_containers.push(cid.to_owned());
        }
    }

    /// Records every container mutated by `ack` (primary + carried rekeys) so
    /// their locally pinned descendants are recited once repair completes.
    pub(in crate::sync) fn record_repaired_ack(&mut self, ack: &ContainerRotationAck) {
        self.record_repaired(&ack.primary.head.container_id);
        for item in std::iter::once(&ack.primary).chain(ack.carried_rekeys.iter()) {
            let pair = (
                item.head.organization_id.clone(),
                item.head.container_id.clone(),
            );
            if !self.repaired_changes.contains(&pair) {
                self.repaired_changes.push(pair);
            }
        }
    }
}
