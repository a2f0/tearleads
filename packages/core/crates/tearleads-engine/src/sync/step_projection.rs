//! Resumable verified writer-projection fetcher (`FetchVerifiedProjectionStep`)
//! supporting both `DocumentWriterProjection` and `ContainerWriterProjection`
//! with held-citation decode & verify eviction retry, on-demand peer user chain
//! warming, and staged group principal policy warming.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError, StoragePort};

use super::SyncError;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
    used_citations_non_empty,
};
use super::held_people::HeldPeople;
use super::projections::evict_cited_or_clear;
use super::projections_citations::UsedHeldCitations;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_policy_warmup::GroupPolicyWarmupStep;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::step_projection_checkpoints::record_keying_security_incident;
use super::step_projection_codec::{
    build_projection_query_body, decode_projection_query_result,
    verify_and_filter_staged_batch_with_signatures,
};
use super::step_projection_signers::{accept_and_commit_projection, read_missing_signers};
use super::verified_read::RollbackCheck;

/// Target of [`FetchVerifiedProjectionStep`].
#[derive(Debug, Clone)]
pub(super) enum ProjectionTarget {
    Document(String),
    DocumentBatch {
        primary_id: String,
        extra_ids: Vec<String>,
    },
    Container(String),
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

enum ProjectionStepPhase {
    StartQuery,
    AwaitQuery {
        body: Map<String, Value>,
        has_citations: bool,
        is_decode_retry: bool,
    },
    WarmProjectionPeers {
        projection: Value,
        extras: Vec<(String, Value)>,
        used_citations: UsedHeldCitations,
        warmup: PeerChainWarmupStep,
    },
    WarmGroupPolicies {
        projection: Value,
        extras: Vec<(String, Value)>,
        used_citations: UsedHeldCitations,
        sub: Box<GroupPolicyWarmupStep>,
    },
}

/// Resumable verified projection fetcher (document or container).
pub(super) struct FetchVerifiedProjectionStep {
    target: ProjectionTarget,
    attempt: u8,
    phase: ProjectionStepPhase,
    pub(super) rollback: RollbackCheck,
    pub(super) verified_extra_ids: BTreeSet<String>,
}

impl fmt::Debug for FetchVerifiedProjectionStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FetchVerifiedProjectionStep")
            .field("target", &self.target)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

pub(super) fn is_checkpoint_conflict(err: &SyncError) -> bool {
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

/// Records `err`, refused while verifying `target`, as a security incident.
pub(super) fn record_projection_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    api_origin: &str,
    err: &SyncError,
    now_iso: &str,
) {
    let (operation, object_kind, object_id) = match target {
        ProjectionTarget::Container(id)
        | ProjectionTarget::ContainerBatch { primary_id: id, .. }
        | ProjectionTarget::ContainerMetadata {
            container_id: id, ..
        } => ("container.destination.verify", "container", id),
        ProjectionTarget::Document(id) | ProjectionTarget::DocumentBatch { primary_id: id, .. } => {
            ("document.sync", "document", id)
        }
    };
    record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        object_kind,
        Some(object_id),
        None,
        err,
        now_iso,
    );
}

impl FetchVerifiedProjectionStep {
    const fn new(target: ProjectionTarget) -> Self {
        Self {
            target,
            attempt: 0,
            phase: ProjectionStepPhase::StartQuery,
            rollback: RollbackCheck::new(),
            verified_extra_ids: BTreeSet::new(),
        }
    }

    #[must_use]
    pub(super) fn document(document_id: impl Into<String>) -> Self {
        Self::new(ProjectionTarget::Document(document_id.into()))
    }

    #[must_use]
    pub(super) fn document_batch(primary_id: impl Into<String>, extra_ids: Vec<String>) -> Self {
        let primary_id = primary_id.into();
        Self::new(if extra_ids.is_empty() {
            ProjectionTarget::Document(primary_id)
        } else {
            ProjectionTarget::DocumentBatch {
                primary_id,
                extra_ids,
            }
        })
    }

    #[must_use]
    pub(super) fn container(container_id: impl Into<String>) -> Self {
        Self::new(ProjectionTarget::Container(container_id.into()))
    }

    #[must_use]
    pub(super) fn container_batch(primary_id: impl Into<String>, extra_ids: Vec<String>) -> Self {
        let primary_id = primary_id.into();
        Self::new(if extra_ids.is_empty() {
            ProjectionTarget::Container(primary_id)
        } else {
            ProjectionTarget::ContainerBatch {
                primary_id,
                extra_ids,
            }
        })
    }

    #[must_use]
    pub(super) fn container_metadata_batch(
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
        warmed_users: &mut BTreeSet<String>,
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

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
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
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, ProjectionStepPhase::StartQuery) {
                ProjectionStepPhase::StartQuery => {
                    let req = self.start_query_request(deps)?;
                    return Ok(SyncStepProgress::NeedHttp(req));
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
                    projection,
                    extras,
                    used_citations,
                    mut warmup,
                } => match warmup.step(deps, incoming.take(), warmed_users) {
                    Err(err) => self.refetch_unless_final(err, true, warmed_users)?,
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = ProjectionStepPhase::WarmProjectionPeers {
                            projection,
                            extras,
                            used_citations,
                            warmup,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(())) => {
                        let held = warmup.take_held();
                        self.enter_policy_warmup(deps, projection, extras, used_citations, held)?;
                    }
                },
                ProjectionStepPhase::WarmGroupPolicies {
                    projection,
                    extras,
                    used_citations,
                    mut sub,
                } => match sub.step(deps, incoming.take(), warmed_users) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = ProjectionStepPhase::WarmGroupPolicies {
                            projection,
                            extras,
                            used_citations,
                            sub,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(staged)) => {
                        let held = std::mem::take(&mut sub.held);
                        match self.verify_and_commit(deps, &projection, extras, staged, held) {
                            Ok(()) => return Ok(SyncStepProgress::Done(projection)),
                            Err(err)
                                if self.attempt == 0
                                    && used_citations_non_empty(&used_citations)
                                    && !is_checkpoint_conflict(&err) =>
                            {
                                deps.held_citations.evict_used(&used_citations);
                                // Whoever could not be read is asked for again as well.
                                warmed_users.clear();
                                self.attempt = 1;
                                self.phase = ProjectionStepPhase::StartQuery;
                            }
                            Err(err) => {
                                self.refetch_unless_final(err, false, warmed_users)
                                    .inspect_err(|err| {
                                        record_projection_incident(
                                            deps.storage,
                                            &self.target.answered_by(&projection),
                                            deps.env.api_origin,
                                            err,
                                            deps.env.now_iso,
                                        );
                                    })?;
                            }
                        }
                    }
                    Err(_) if self.attempt == 0 && used_citations_non_empty(&used_citations) => {
                        deps.held_citations.evict_used(&used_citations);
                        // Whoever could not be read is asked for again as well.
                        warmed_users.clear();
                        self.attempt = 1;
                        self.phase = ProjectionStepPhase::StartQuery;
                    }
                    Err(err) => self
                        .refetch_unless_final(err, true, warmed_users)
                        .inspect_err(|err| sub.record_refusal(deps, err))?,
                },
            }
        }
    }

    #[inline(never)]
    fn start_query_request<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> Result<tearleads_client::ports::HttpRequest, SyncError> {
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
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<tearleads_client::ports::HttpRequest>, SyncError> {
        let resp = decode_step_json_response(raw)?;
        match decode_projection_query_result(&self.target, &resp, deps.held_citations) {
            Ok((projection, extras, used_citations)) => {
                let mut warmup = read_missing_signers(deps, &projection, &extras, warmed_users)?;
                if warmup.is_empty() {
                    let held = warmup.take_held();
                    self.enter_policy_warmup(deps, projection, extras, used_citations, held)?;
                } else {
                    self.phase = ProjectionStepPhase::WarmProjectionPeers {
                        projection,
                        extras,
                        used_citations,
                        warmup,
                    };
                }
                Ok(None)
            }
            Err(_) if has_citations && !is_decode_retry => {
                evict_cited_or_clear(&resp, deps.held_citations);
                let _ = body.remove("knownCitations");
                let endpoint = match &self.target {
                    ProjectionTarget::Document(_) | ProjectionTarget::DocumentBatch { .. } => {
                        "/documents/writer-projections/query"
                    }
                    ProjectionTarget::Container(_)
                    | ProjectionTarget::ContainerBatch { .. }
                    | ProjectionTarget::ContainerMetadata { .. } => {
                        "/containers/writer-projections/query"
                    }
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
                if !matches!(err, SyncError::HttpStatus { .. })
                    && self.target.drop_extras(&err) =>
            {
                Ok(Some(self.start_query_request(deps)?))
            }
            Err(err) => Err(err),
        }
    }

    fn enter_policy_warmup<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: Value,
        extras: Vec<(String, Value)>,
        used_citations: UsedHeldCitations,
        held: HeldPeople,
    ) -> Result<(), SyncError> {
        let served = extras.iter().map(|(_, extra)| extra);
        let served: Vec<&Value> = std::iter::once(&projection).chain(served).collect();
        let mut sub = Box::new(GroupPolicyWarmupStep::for_projections(deps, &served));
        sub.held = held;
        sub.read_founders_of(deps, &served)?;
        self.phase = ProjectionStepPhase::WarmGroupPolicies {
            projection,
            extras,
            used_citations,
            sub,
        };
        Ok(())
    }

    #[inline(never)]
    fn verify_and_commit<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: &Value,
        extras: Vec<(String, Value)>,
        mut staged: StagedGroupPolicyWarmup,
        held: HeldPeople,
    ) -> Result<(), SyncError> {
        let target = self.target.answered_by(projection);
        let mut merged_groups = deps.exec.group_policies().clone();
        merged_groups.extend(staged.policies.clone());
        let verified = verify_and_filter_staged_batch_with_signatures(
            deps.storage,
            &target,
            projection,
            extras,
            &mut staged,
            &held.signers(deps.exec.signer_public_keys()),
            &merged_groups,
        )?;
        let verified_extras =
            accept_and_commit_projection(deps, &target, projection, verified, staged, held)?;
        self.verified_extra_ids = verified_extras.iter().map(|(eid, _)| eid.clone()).collect();
        match &*target {
            ProjectionTarget::Document(_) | ProjectionTarget::DocumentBatch { .. } => {
                cache_verified_document_projection(deps.held_citations, projection);
                for (eid, eproj) in verified_extras {
                    cache_verified_document_projection(deps.held_citations, &eproj);
                    deps.exec.insert_prefetched_doc_projection(eid, eproj);
                }
            }
            ProjectionTarget::Container(_) | ProjectionTarget::ContainerBatch { .. } => {
                cache_verified_container_projection(deps.held_citations, projection);
                for (eid, eproj) in verified_extras {
                    cache_verified_container_projection(deps.held_citations, &eproj);
                    deps.exec.prime_verified_container_projection(eid, eproj);
                }
            }
            ProjectionTarget::ContainerMetadata { .. } => {
                cache_verified_document_projection(deps.held_citations, projection);
                for (eid, eproj) in verified_extras {
                    if eproj.get("documentManifest").is_some() {
                        cache_verified_document_projection(deps.held_citations, &eproj);
                        deps.exec.insert_prefetched_doc_projection(eid, eproj);
                    } else {
                        cache_verified_container_projection(deps.held_citations, &eproj);
                        deps.exec.prime_verified_container_projection(eid, eproj);
                    }
                }
            }
        }
        Ok(())
    }
}
