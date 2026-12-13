//! Resumable verified writer-projection fetcher (`FetchVerifiedProjectionStep`)
//! supporting both `DocumentWriterProjection` and `ContainerWriterProjection`
//! with held-citation decode & verify eviction retry, on-demand peer user chain
//! warming, and staged group principal policy warming.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};

use super::SyncError;
use super::executor_peer_collect::collect_missing_projection_signer_users;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::executor_principals::{StagedGroupPolicyWarmup, commit_warmed_group_policies};
use super::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
    extract_container_projection_item, extract_document_projection_item, used_citations_non_empty,
};
use super::mutations::projection_verify::{
    verify_container_writer_projection, verify_document_writer_projection,
};
use super::projections::evict_cited_or_clear;
use super::projections_citations::UsedHeldCitations;
use super::projections_wire::{
    decode_container_writer_projections_batch, decode_document_writer_projections_batch,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_policy_warmup::GroupPolicyWarmupStep;

/// Target of [`FetchVerifiedProjectionStep`].
#[derive(Debug, Clone)]
pub(super) enum ProjectionTarget {
    Document(String),
    Container(String),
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
        used_citations: UsedHeldCitations,
        warmup: PeerChainWarmupStep,
    },
    WarmGroupPolicies {
        projection: Value,
        used_citations: UsedHeldCitations,
        sub: Box<GroupPolicyWarmupStep>,
    },
}

/// Resumable verified projection fetcher (document or container).
pub(super) struct FetchVerifiedProjectionStep {
    target: ProjectionTarget,
    attempt: u8,
    phase: ProjectionStepPhase,
}

impl fmt::Debug for FetchVerifiedProjectionStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FetchVerifiedProjectionStep")
            .field("target", &self.target)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

impl FetchVerifiedProjectionStep {
    #[must_use]
    pub(super) fn document(document_id: impl Into<String>) -> Self {
        Self {
            target: ProjectionTarget::Document(document_id.into()),
            attempt: 0,
            phase: ProjectionStepPhase::StartQuery,
        }
    }

    #[must_use]
    pub(super) fn container(container_id: impl Into<String>) -> Self {
        Self {
            target: ProjectionTarget::Container(container_id.into()),
            attempt: 0,
            phase: ProjectionStepPhase::StartQuery,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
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
                    used_citations,
                    mut warmup,
                } => match warmup.step(deps, incoming.take(), warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = ProjectionStepPhase::WarmProjectionPeers {
                            projection,
                            used_citations,
                            warmup,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        self.enter_policy_warmup(deps, projection, used_citations);
                    }
                },
                ProjectionStepPhase::WarmGroupPolicies {
                    projection,
                    used_citations,
                    mut sub,
                } => match sub.step(deps, incoming.take(), warmed_users) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = ProjectionStepPhase::WarmGroupPolicies {
                            projection,
                            used_citations,
                            sub,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(staged)) => {
                        match self.verify_and_commit(deps, &projection, staged) {
                            Ok(()) => return Ok(SyncStepProgress::Done(projection)),
                            Err(_)
                                if self.attempt == 0
                                    && used_citations_non_empty(&used_citations) =>
                            {
                                deps.held_citations.evict_used(&used_citations);
                                self.attempt = 1;
                                self.phase = ProjectionStepPhase::StartQuery;
                            }
                            Err(err) => return Err(err),
                        }
                    }
                    Err(_) if self.attempt == 0 && used_citations_non_empty(&used_citations) => {
                        deps.held_citations.evict_used(&used_citations);
                        self.attempt = 1;
                        self.phase = ProjectionStepPhase::StartQuery;
                    }
                    Err(err) => return Err(err),
                },
            }
        }
    }

    fn start_query_request<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> Result<tearleads_client::ports::HttpRequest, SyncError> {
        let (endpoint, field, id) = match &self.target {
            ProjectionTarget::Document(did) => (
                "/documents/writer-projections/query",
                "documentIds",
                did.as_str(),
            ),
            ProjectionTarget::Container(cid) => (
                "/containers/writer-projections/query",
                "containerIds",
                cid.as_str(),
            ),
        };
        if id.is_empty() {
            return Err(SyncError::Protocol(format!("{field} contains empty ID")));
        }
        let mut body = Map::new();
        body.insert(
            field.to_owned(),
            Value::Array(vec![Value::String(id.to_owned())]),
        );
        let citations = deps.held_citations.to_request_json();
        let has_citations = citations.is_some();
        if let Some(c) = citations {
            body.insert("knownCitations".to_owned(), c);
        }
        let body_val = Value::Object(body.clone());
        let req = deps
            .env
            .build_json_request(HttpMethod::Post, endpoint, Some(&body_val), true)?;
        self.phase = ProjectionStepPhase::AwaitQuery {
            body,
            has_citations,
            is_decode_retry: false,
        };
        Ok(req)
    }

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
        let decoded = match &self.target {
            ProjectionTarget::Document(did) => {
                let ids = [did.clone()];
                decode_document_writer_projections_batch(&resp, &ids, deps.held_citations).and_then(
                    |batch| {
                        let proj = extract_document_projection_item(batch.results, did)?;
                        Ok((proj, batch.used_citations))
                    },
                )
            }
            ProjectionTarget::Container(cid) => {
                let ids = [cid.clone()];
                decode_container_writer_projections_batch(&resp, &ids, deps.held_citations)
                    .and_then(|batch| {
                        let proj = extract_container_projection_item(batch.results, cid)?;
                        Ok((proj, batch.used_citations))
                    })
            }
        };
        match decoded {
            Ok((projection, used_citations)) => {
                let missing = collect_missing_projection_signer_users(
                    &projection,
                    deps.exec.signer_public_keys(),
                );
                let warmup = PeerChainWarmupStep::new(missing, warmed_users);
                if warmup.is_empty() {
                    self.enter_policy_warmup(deps, projection, used_citations);
                } else {
                    self.phase = ProjectionStepPhase::WarmProjectionPeers {
                        projection,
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
                    ProjectionTarget::Document(_) => "/documents/writer-projections/query",
                    ProjectionTarget::Container(_) => "/containers/writer-projections/query",
                };
                let body_val = Value::Object(body.clone());
                let req = deps.env.build_json_request(
                    HttpMethod::Post,
                    endpoint,
                    Some(&body_val),
                    true,
                )?;
                self.phase = ProjectionStepPhase::AwaitQuery {
                    body,
                    has_citations: false,
                    is_decode_retry: true,
                };
                Ok(Some(req))
            }
            Err(err) => Err(err),
        }
    }

    fn enter_policy_warmup<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        projection: Value,
        used_citations: UsedHeldCitations,
    ) {
        let sub = Box::new(GroupPolicyWarmupStep::for_projection(deps, &projection));
        self.phase = ProjectionStepPhase::WarmGroupPolicies {
            projection,
            used_citations,
            sub,
        };
    }

    fn verify_and_commit<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: &Value,
        staged: StagedGroupPolicyWarmup,
    ) -> Result<(), SyncError> {
        let (_, signers, _, groups, caller_keys) = deps.exec.split_trust_mut();
        let mut merged_groups = groups.clone();
        merged_groups.extend(staged.policies.clone());
        match &self.target {
            ProjectionTarget::Document(_) => {
                verify_document_writer_projection(projection, signers, &merged_groups)?;
            }
            ProjectionTarget::Container(_) => {
                verify_container_writer_projection(projection, &[], signers, &merged_groups)?;
            }
        }
        commit_warmed_group_policies(deps.storage, staged, groups, caller_keys, deps.env.now_iso)?;
        match &self.target {
            ProjectionTarget::Document(_) => {
                cache_verified_document_projection(deps.held_citations, projection);
            }
            ProjectionTarget::Container(_) => {
                cache_verified_container_projection(deps.held_citations, projection);
            }
        }
        Ok(())
    }
}
