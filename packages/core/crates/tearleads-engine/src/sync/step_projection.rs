//! Resumable verified writer-projection fetcher (`FetchVerifiedProjectionStep`)
//! supporting both `DocumentWriterProjection` and `ContainerWriterProjection`
//! with held-citation decode & verify eviction retry, on-demand peer user chain
//! warming, and staged group principal policy warming.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};

use super::SyncError;
use super::executor_peer_collect::{
    collect_missing_projection_device_chain_users, collect_missing_projection_signer_users,
};
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principals::{StagedGroupPolicyWarmup, commit_warmed_group_policies};
use super::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
    used_citations_non_empty,
};
use super::projections::evict_cited_or_clear;
use super::projections_citations::UsedHeldCitations;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_policy_warmup::GroupPolicyWarmupStep;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::step_projection_checkpoints::{
    accept_extra_projections, enforce_and_advance_projection_checkpoints,
    record_projection_incident,
};
use super::step_projection_codec::{
    build_projection_query_body, decode_projection_query_result, verify_and_filter_staged_batch,
};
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
    rollback: RollbackCheck,
}

impl fmt::Debug for FetchVerifiedProjectionStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FetchVerifiedProjectionStep")
            .field("target", &self.target)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

fn is_checkpoint_conflict(err: &SyncError) -> bool {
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

    /// Queries again if another operation overtook the answer that `err` refuses.
    fn refetch_if_overtaken(
        &mut self,
        err: SyncError,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<(), SyncError> {
        if !self.rollback.excuses(&err) {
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
                    Err(err) => self.refetch_if_overtaken(err, warmed_users)?,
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
                        self.enter_policy_warmup(deps, projection, extras, used_citations)?;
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
                        match self.verify_and_commit(deps, &projection, extras, staged) {
                            Ok(()) => return Ok(SyncStepProgress::Done(projection)),
                            Err(err)
                                if self.attempt == 0
                                    && used_citations_non_empty(&used_citations)
                                    && !is_checkpoint_conflict(&err) =>
                            {
                                deps.held_citations.evict_used(&used_citations);
                                self.attempt = 1;
                                self.phase = ProjectionStepPhase::StartQuery;
                            }
                            Err(err) => {
                                self.refetch_if_overtaken(err, warmed_users).inspect_err(
                                    |err| {
                                        record_projection_incident(
                                            deps.storage,
                                            &self.target,
                                            deps.env.api_origin,
                                            err,
                                            deps.env.now_iso,
                                        );
                                    },
                                )?;
                            }
                        }
                    }
                    Err(_) if self.attempt == 0 && used_citations_non_empty(&used_citations) => {
                        deps.held_citations.evict_used(&used_citations);
                        self.attempt = 1;
                        self.phase = ProjectionStepPhase::StartQuery;
                    }
                    Err(err) => self
                        .refetch_if_overtaken(err, warmed_users)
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
                let mut missing = collect_missing_projection_signer_users(
                    &projection,
                    deps.exec.signer_public_keys(),
                );
                for (_, extra_proj) in &extras {
                    missing.extend(collect_missing_projection_signer_users(
                        extra_proj,
                        deps.exec.signer_public_keys(),
                    ));
                }
                if !missing.is_empty() {
                    warm_pinned_root_signers_from_storage(deps, &missing)?;
                    missing = collect_missing_projection_signer_users(
                        &projection,
                        deps.exec.signer_public_keys(),
                    );
                    for (_, extra_proj) in &extras {
                        missing.extend(collect_missing_projection_signer_users(
                            extra_proj,
                            deps.exec.signer_public_keys(),
                        ));
                    }
                }
                let mut device_users = collect_missing_projection_device_chain_users(
                    &projection,
                    deps.exec.signer_public_keys(),
                );
                for (_, extra_proj) in &extras {
                    device_users.extend(collect_missing_projection_device_chain_users(
                        extra_proj,
                        deps.exec.signer_public_keys(),
                    ));
                }
                let warmup = PeerChainWarmupStep::new(missing, warmed_users)
                    .with_device_chain_filter(device_users);
                if warmup.is_empty() {
                    self.enter_policy_warmup(deps, projection, extras, used_citations)?;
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
            Err(_) if matches!(self.target, ProjectionTarget::DocumentBatch { .. }) => {
                if let ProjectionTarget::DocumentBatch { primary_id, .. } =
                    std::mem::replace(&mut self.target, ProjectionTarget::Document(String::new()))
                {
                    self.target = ProjectionTarget::Document(primary_id);
                }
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
    ) -> Result<(), SyncError> {
        let served = extras.iter().map(|(_, extra)| extra);
        let served: Vec<&Value> = std::iter::once(&projection).chain(served).collect();
        let mut sub = Box::new(GroupPolicyWarmupStep::for_projections(deps, &served));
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
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: &Value,
        extras: Vec<(String, Value)>,
        mut staged: StagedGroupPolicyWarmup,
    ) -> Result<(), SyncError> {
        let (_, signers, _, groups, caller_keys) = deps.exec.split_trust_mut();
        let verified_extras = verify_and_filter_staged_batch(
            deps.storage,
            &self.target,
            projection,
            extras,
            &mut staged,
            signers,
            groups,
        )?;
        commit_warmed_group_policies(deps.storage, staged, groups, caller_keys, deps.env.now_iso)?;
        deps.exec.note_trust_commit();
        enforce_and_advance_projection_checkpoints(
            deps.storage,
            &self.target,
            projection,
            deps.env.now_iso,
        )?;
        let verified_extras =
            accept_extra_projections(deps.storage, verified_extras, deps.env.now_iso)?;
        match &self.target {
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
