//! Resumable verified writer-projection fetcher (`FetchVerifiedProjectionStep`)
//! supporting both `DocumentWriterProjection` and `ContainerWriterProjection`
//! with held-citation decode & verify eviction retry, on-demand peer user chain
//! warming, and staged group principal policy warming.

use std::fmt;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_client::repos::tombstone_holds::ContainerDocumentTombstoneHold;

use super::super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::parse::step_projection_parse::{MutableProjectionWire, ProjectionQueryResponseWire};
use super::step_policy_warmup::GroupPolicyWarmupStep;
use super::step_projection_codec::{
    build_projection_query_body, decode_projection_query_result,
    verify_and_filter_staged_batch_with_signatures,
};
pub(in crate::sync) use super::step_projection_signers::record_projection_incident;
use super::step_projection_signers::{
    accept_and_commit_projection, cache_accepted_projections, read_missing_signers,
};
use crate::sync::placements::held_placements::list_holds_known_to;
use crate::sync::proj::projections_citations::UsedHeldCitations;
use crate::sync::projections::{deletion::DeletedFolder, extract_cited_held_citations};
use crate::sync::runner::{
    executor_peer_warmup::PeerChainWarmupStep, executor_principals::StagedGroupPolicyWarmup,
    executor_trust::used_citations_non_empty,
};
use crate::sync::transport::verified_read::RollbackCheck;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::sync::{SyncError, crawl::places::roles_parse::projection_kind};

/// Target of [`FetchVerifiedProjectionStep`].
#[derive(Debug, Clone)]
pub(in crate::sync) enum ProjectionTarget {
    Document(String),
    DocumentBatch {
        primary_id: String,
        extra_ids: Vec<String>,
    },
    Container(String),
    /// The proof that this folder was deleted.
    DeletedContainer(DeletedFolder),
    ContainerBatch {
        primary_id: String,
        extra_ids: Vec<String>,
    },
    ContainerMetadata {
        container_id: String,
        document_id: String,
        extra_containers: Vec<(String, String)>,
    },
}

struct PendingProjection {
    projection: Value,
    extras: Vec<(String, Value)>,
    used_citations: UsedHeldCitations,
}

enum ProjectionStepPhase {
    StartQuery,
    /// The answer came with others.
    Answered {
        projection: Value,
        used: UsedHeldCitations,
    },
    AwaitQuery {
        body: Map<String, Value>,
        has_citations: bool,
        is_decode_retry: bool,
    },
    WarmProjectionPeers {
        pending: PendingProjection,
        warmup: PeerChainWarmupStep,
    },
    WarmGroupPolicies {
        pending: PendingProjection,
        sub: Box<GroupPolicyWarmupStep>,
    },
}

/// Resumable verified projection fetcher (document or container).
pub(crate) struct FetchVerifiedProjectionStep {
    target: ProjectionTarget,
    attempt: u8,
    phase: ProjectionStepPhase,
    pub(in crate::sync) rollback: RollbackCheck,
    pub(in crate::sync) verified_extra_ids: StringSet,
    known_holds: Vec<ContainerDocumentTombstoneHold>,
}

impl fmt::Debug for FetchVerifiedProjectionStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FetchVerifiedProjectionStep")
            .field("target", &self.target)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

pub(in crate::sync) fn is_checkpoint_conflict(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Keying(KeyingRefusal {
            kind: tearleads_core::keying::KeyingRefusalKind::Verification(
                KeyingVerificationCode::Rollback | KeyingVerificationCode::Equivocation
            ),
            ..
        })
    )
}

impl FetchVerifiedProjectionStep {
    const fn new(target: ProjectionTarget) -> Self {
        Self {
            target,
            attempt: 0,
            phase: ProjectionStepPhase::StartQuery,
            rollback: RollbackCheck::new(),
            verified_extra_ids: StringSet::new(),
            known_holds: Vec::new(),
        }
    }

    #[must_use]
    pub(crate) fn document(document_id: impl Into<String>) -> Self {
        Self::new(ProjectionTarget::Document(document_id.into()))
    }

    #[must_use]
    pub(in crate::sync) fn document_batch(primary: impl Into<String>, extra: Vec<String>) -> Self {
        let primary_id = primary.into();
        Self::new(if extra.is_empty() {
            ProjectionTarget::Document(primary_id)
        } else {
            ProjectionTarget::DocumentBatch {
                primary_id,
                extra_ids: extra,
            }
        })
    }

    #[must_use]
    pub(in crate::sync) fn container(container_id: impl Into<String>) -> Self {
        Self::new(ProjectionTarget::Container(container_id.into()))
    }

    /// Verifies `projection`, the proof that `folder` was deleted, which the server sent with
    /// other folders. Asks for it again if what this device had of it is not valid.
    #[must_use]
    pub(in crate::sync) fn deletion(
        folder: DeletedFolder,
        projection: Value,
        used: UsedHeldCitations,
    ) -> Self {
        let mut step = Self::new(ProjectionTarget::DeletedContainer(folder));
        step.phase = ProjectionStepPhase::Answered { projection, used };
        step
    }

    #[must_use]
    pub(in crate::sync) fn container_batch(primary: impl Into<String>, extra: Vec<String>) -> Self {
        let primary_id = primary.into();
        Self::new(if extra.is_empty() {
            ProjectionTarget::Container(primary_id)
        } else {
            ProjectionTarget::ContainerBatch {
                primary_id,
                extra_ids: extra,
            }
        })
    }

    #[must_use]
    pub(in crate::sync) fn container_metadata_batch(
        container_id: impl Into<String>,
        document_id: impl Into<String>,
        extra_containers: Vec<(String, String)>,
    ) -> Self {
        Self::new(ProjectionTarget::ContainerMetadata {
            container_id: container_id.into(),
            document_id: document_id.into(),
            extra_containers,
        })
    }

    /// Queries again if another operation overtook the answer that `err` refuses, or without
    /// the extras if it `may_be_of_extra`.
    fn refetch_unless_final(
        &mut self,
        err: SyncError,
        may_be_of_extra: bool,
        warmed_users: &mut StringSet,
    ) -> Result<(), SyncError> {
        let is_excused = self.rollback.excuses(&err);
        let starts_over = is_excused || (may_be_of_extra && self.target.drop_extras(&err));
        if !starts_over {
            return Err(err);
        }
        self.phase = ProjectionStepPhase::StartQuery;
        // The refused answer may be a peer's device chain, so read those again too.
        warmed_users.clear();
        Ok(())
    }

    fn refetch_or_record<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: ServedProjectionRef<'_>,
        err: SyncError,
        may_be_of_extra: bool,
        warmed_users: &mut StringSet,
    ) -> Result<(), SyncError> {
        self.refetch_unless_final(err, may_be_of_extra, warmed_users)
            .inspect_err(|err| {
                record_projection_incident(
                    deps.storage,
                    &self
                        .target
                        .answered_by(projection_kind(projection.as_value())),
                    deps.env.api_origin,
                    err,
                    deps.env.now_iso,
                );
            })
    }

    pub(crate) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        self.rollback.resume(deps.exec.trust_commit_epoch());
        let progress = self.advance(deps, incoming, warmed_users);
        self.rollback.pause(deps.exec.trust_commit_epoch());
        progress
    }

    #[inline(never)]
    fn advance<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, ProjectionStepPhase::StartQuery) {
                ProjectionStepPhase::StartQuery => {
                    let req = self.start_query_request(deps)?;
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                ProjectionStepPhase::Answered { projection, used } => {
                    self.read_signers(deps, projection, Vec::new(), used, warmed_users)?;
                }
                ProjectionStepPhase::AwaitQuery {
                    body,
                    has_citations,
                    is_decode_retry,
                } => {
                    let raw = require_incoming_response(incoming.take(), "projection_query")?;
                    if let Some(req) = self.handle_query_response(
                        deps,
                        body,
                        has_citations,
                        is_decode_retry,
                        raw,
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                ProjectionStepPhase::WarmProjectionPeers {
                    pending,
                    mut warmup,
                } => match warmup.step(deps, incoming.take(), warmed_users) {
                    Err(err) => {
                        let served = ServedProjectionRef::from_wire(&pending.projection);
                        self.refetch_or_record(deps, served, err, true, warmed_users)?;
                    }
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = ProjectionStepPhase::WarmProjectionPeers { pending, warmup };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(())) => {
                        let held = warmup.take_held();
                        self.enter_policy_warmup(deps, pending, held)?;
                    }
                },
                ProjectionStepPhase::WarmGroupPolicies {
                    mut pending,
                    mut sub,
                } => match sub.step(deps, incoming.take(), warmed_users) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = ProjectionStepPhase::WarmGroupPolicies { pending, sub };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(staged)) => {
                        let held = std::mem::take(&mut sub.held);
                        let mut_wire = MutableProjectionWire::from_mut(&mut pending.projection);
                        match self.verify_and_commit(deps, mut_wire, pending.extras, staged, held) {
                            Ok(()) => return Ok(SyncStepProgress::Done(pending.projection)),
                            Err(err)
                                if self.attempt == 0
                                    && used_citations_non_empty(&pending.used_citations)
                                    && !is_checkpoint_conflict(&err) =>
                            {
                                self.ask_again(deps, &pending.used_citations, warmed_users);
                            }
                            Err(err) => {
                                let served = ServedProjectionRef::from_wire(&pending.projection);
                                self.refetch_or_record(deps, served, err, false, warmed_users)?;
                            }
                        }
                    }
                    Err(_)
                        if self.attempt == 0
                            && used_citations_non_empty(&pending.used_citations) =>
                    {
                        self.ask_again(deps, &pending.used_citations, warmed_users);
                    }
                    Err(err) => self
                        .refetch_unless_final(err, true, warmed_users)
                        .inspect_err(|err| sub.record_refusal(deps, err))?,
                },
            }
        }
    }

    fn ask_again<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        used_citations: &UsedHeldCitations,
        warmed_users: &mut StringSet,
    ) {
        deps.held_citations.evict_used(used_citations);
        warmed_users.clear(); // Whoever could not be read is asked for again as well.
        self.attempt = 1;
        self.phase = ProjectionStepPhase::StartQuery;
    }

    #[inline(never)]
    fn start_query_request<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<tearleads_client::ports::HttpRequest, SyncError> {
        self.known_holds = list_holds_known_to(deps.storage, &self.target, deps.env.now_iso)?;
        let (endpoint, body, has_citations) =
            build_projection_query_body(&self.target, deps.held_citations)?;
        let body_val = Value::Object(body.clone());
        let req = deps
            .env
            .build_json_request(HttpMethod::Post, endpoint, Some(&body_val), true)?;
        self.rollback.query_sent();
        self.phase = ProjectionStepPhase::AwaitQuery {
            body,
            has_citations,
            is_decode_retry: false,
        };
        Ok(req)
    }

    #[inline(never)]
    fn handle_query_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut body: Map<String, Value>,
        has_citations: bool,
        is_decode_retry: bool,
        raw: Result<HttpResponse, PortError>,
        warmed_users: &StringSet,
    ) -> Result<Option<tearleads_client::ports::HttpRequest>, SyncError> {
        let resp = decode_step_json_response(raw)?;
        match decode_projection_query_result(
            &self.target,
            ProjectionQueryResponseWire::from_wire(&resp),
            deps.held_citations,
        ) {
            Ok((projection, extras, used_citations)) => {
                self.read_signers(deps, projection, extras, used_citations, warmed_users)?;
                Ok(None)
            }
            Err(_) if has_citations && !is_decode_retry => {
                deps.held_citations
                    .evict_or_clear(&extract_cited_held_citations(&resp));
                let _ = body.remove("knownCitations");
                let endpoint = if body.contains_key("documentIds") {
                    "/documents/writer-projections/query"
                } else {
                    "/containers/writer-projections/query"
                };
                let body_val = Value::Object(body.clone());
                let req = deps.env.build_json_request(
                    HttpMethod::Post,
                    endpoint,
                    Some(&body_val),
                    true,
                )?;
                self.rollback.query_sent();
                self.phase = ProjectionStepPhase::AwaitQuery {
                    body,
                    has_citations: false,
                    is_decode_retry: true,
                };
                Ok(Some(req))
            }
            Err(err)
                if !matches!(err, SyncError::HttpStatus(_)) && self.target.drop_extras(&err) =>
            {
                Ok(Some(self.start_query_request(deps)?))
            }
            Err(err) => Err(err),
        }
    }

    fn read_signers<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: Value,
        extras: Vec<(String, Value)>,
        used_citations: UsedHeldCitations,
        warmed_users: &StringSet,
    ) -> Result<(), SyncError> {
        let mut warmup = read_missing_signers(
            deps,
            ServedProjectionRef::from_wire(&projection),
            &extras,
            warmed_users,
        )?;
        let pending = PendingProjection {
            projection,
            extras,
            used_citations,
        };
        if warmup.is_empty() {
            let held = warmup.take_held();
            return self.enter_policy_warmup(deps, pending, held);
        }
        self.phase = ProjectionStepPhase::WarmProjectionPeers { pending, warmup };
        Ok(())
    }

    fn enter_policy_warmup<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        pending: PendingProjection,
        held: HeldPeople,
    ) -> Result<(), SyncError> {
        let raw: Vec<&Value> = std::iter::once(&pending.projection)
            .chain(pending.extras.iter().map(|(_, e)| e))
            .collect();
        let wire = super::step_policy_warmup::parse::ServedProjectionsWire::from_wire(&raw);
        let sub = Box::new(GroupPolicyWarmupStep::for_served(deps, wire, held)?);
        self.phase = ProjectionStepPhase::WarmGroupPolicies { pending, sub };
        Ok(())
    }

    #[inline(never)]
    fn verify_and_commit<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: MutableProjectionWire<'_>,
        extras: Vec<(String, Value)>,
        mut staged: StagedGroupPolicyWarmup,
        held: HeldPeople,
    ) -> Result<(), SyncError> {
        let served = projection.as_served();
        let target = self.target.answered_by(projection_kind(served.as_value()));
        let mut merged_groups = deps.exec.group_policies().clone();
        merged_groups.extend(staged.policies.clone());
        let verified = verify_and_filter_staged_batch_with_signatures(
            deps.storage,
            &target,
            served,
            extras,
            &mut staged,
            |org| held.effective_signers_for_org(deps.exec, org),
            &merged_groups,
        )?;
        let verified_extras =
            accept_and_commit_projection(deps, &target, served, verified, staged, held)?;
        self.verified_extra_ids = verified_extras.iter().map(|(eid, _)| eid.clone()).collect();
        let known = &self.known_holds;
        cache_accepted_projections(deps, &target, projection, verified_extras, known);
        Ok(())
    }
}
