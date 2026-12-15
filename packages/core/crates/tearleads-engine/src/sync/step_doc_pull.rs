//! Resumable multi-page document pull sub-machine (`DrainPullPagesStep`) with
//! `409 document_sync_state_stale` refresh, on-demand peer user chain warming,
//! `/kek-log` + `/dek-log` historical key recovery, and transactional
//! `judge_and_apply_pulled_document_page` materialization.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::document_sync_types::MAX_DOCUMENT_PULL_BATCH_ITEMS;
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_purge::build_current_frontier;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::step_doc_pull_apply::{
    PrimaryBatchOutcome, build_batch_pull_body, decode_batch_pull_results,
};
use super::step_doc_pull_dek::{
    DekRecoveryState, PullPageContext, begin_dek_recovery, build_pull_page_request,
};
use super::step_doc_verify::{VerifyScratchState, build_raw_pull_frontier};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep};
use super::step_projection::FetchVerifiedProjectionStep;

pub(super) enum PullPhase {
    StartFirstPull {
        stale_attempt: u32,
    },
    AwaitFirstPull {
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
    },
    AwaitBatchPull {
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
        expected_extras: StringMap<(Option<String>, u32)>,
    },
    RefreshStaleProjection {
        next_stale_attempt: u32,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    PreparePage(Box<PullPageContext>),
    WarmPagePeers {
        page: Box<PullPageContext>,
        warmup: PeerChainWarmupStep,
    },
    HydrateKeksForCurrentDek {
        state: Box<DekRecoveryState>,
        sub: Box<HydrateContainerKeksStep>,
    },
    HydrateKeksForDekLog {
        state: Box<DekRecoveryState>,
        sub: Box<HydrateContainerKeksStep>,
    },
    FetchDekLog {
        state: Box<DekRecoveryState>,
        sub: Box<KeyLogFetchStep>,
    },
    AwaitNextPage {
        base_frontier: DocumentPullFrontier,
        next_frontier: DocumentPullFrontier,
        page_count: u32,
    },
}

/// Resumable sub-machine pulling and applying all remaining pages for one document.
pub(super) struct DrainPullPagesStep {
    pub(super) app_kind: String,
    pub(super) local_id: String,
    pub(super) document_id: String,
    pub(super) doc_projection: Value,
    extra_pull_targets: Vec<(String, String, String)>,
    pub(super) verify: Option<Box<VerifyScratchState>>,
    pub(super) pulled_multiple_pages: bool,
    pub(super) phase: PullPhase,
}

impl fmt::Debug for DrainPullPagesStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DrainPullPagesStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl DrainPullPagesStep {
    #[must_use]
    fn with_verify(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
        extra_pull_targets: Vec<(String, String, String)>,
        verify: Option<Box<VerifyScratchState>>,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            doc_projection,
            extra_pull_targets,
            verify,
            pulled_multiple_pages: false,
            phase: PullPhase::StartFirstPull { stale_attempt: 0 },
        }
    }

    #[must_use]
    pub(super) fn pull_all(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        Self::with_verify(
            app_kind,
            local_id,
            document_id,
            doc_projection,
            Vec::new(),
            None,
        )
    }

    #[must_use]
    pub(super) fn pull_all_with_batch(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
        extra_pull_targets: Vec<(String, String, String)>,
    ) -> Self {
        Self::with_verify(
            app_kind,
            local_id,
            document_id,
            doc_projection,
            extra_pull_targets,
            None,
        )
    }

    #[must_use]
    pub(super) fn verify_raw(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        Self::with_verify(
            app_kind,
            local_id,
            document_id,
            doc_projection,
            Vec::new(),
            Some(Box::default()),
        )
    }

    pub(super) fn take_verify_scratch(&mut self) -> Option<Box<VerifyScratchState>> {
        self.verify.take()
    }

    #[must_use]
    pub(super) fn from_initial_response(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
        base_frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
        initial_response: DocumentSyncResponseWire,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            doc_projection,
            extra_pull_targets: Vec::new(),
            verify: None,
            pulled_multiple_pages: false,
            phase: PullPhase::PreparePage(Box::new(PullPageContext {
                base_frontier,
                sent_cursor,
                response: initial_response,
                is_first_page: true,
                page_count: 0,
            })),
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
            match std::mem::replace(
                &mut self.phase,
                PullPhase::StartFirstPull { stale_attempt: 0 },
            ) {
                PullPhase::StartFirstPull { stale_attempt } => {
                    if let Some(req) = self.start_first_pull(deps, stale_attempt)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PullPhase::AwaitFirstPull {
                    stale_attempt,
                    frontier,
                    sent_cursor,
                } => {
                    let raw = require_incoming_response(incoming.take(), "pull_first_page")?;
                    self.handle_first_pull_response(stale_attempt, frontier, sent_cursor, raw)?;
                }
                PullPhase::AwaitBatchPull {
                    stale_attempt,
                    frontier,
                    sent_cursor,
                    expected_extras,
                } => {
                    let raw = require_incoming_response(incoming.take(), "pull_batch_page")?;
                    self.handle_batch_pull_response(
                        deps,
                        stale_attempt,
                        frontier,
                        sent_cursor,
                        &expected_extras,
                        raw,
                    )?;
                }
                PullPhase::RefreshStaleProjection {
                    next_stale_attempt,
                    mut sub,
                } => match sub.step(deps, incoming.take(), warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PullPhase::RefreshStaleProjection {
                            next_stale_attempt,
                            sub,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(refreshed) => {
                        self.doc_projection = refreshed;
                        self.phase = PullPhase::StartFirstPull {
                            stale_attempt: next_stale_attempt,
                        };
                    }
                },
                page_phase => {
                    if let Some(done) =
                        self.step_page_phase(deps, page_phase, incoming.take(), warmed_users)?
                    {
                        return Ok(done);
                    }
                }
            }
        }
    }

    fn step_page_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        phase: PullPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match phase {
            PullPhase::PreparePage(page) => self.prepare_page(deps, page, warmed_users),
            PullPhase::WarmPagePeers { page, mut warmup } => {
                match warmup.step(deps, incoming, warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PullPhase::WarmPagePeers { page, warmup };
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(()) => {
                        let need = begin_dek_recovery(
                            deps,
                            &self.document_id,
                            &self.doc_projection,
                            *page,
                        )?;
                        self.dispatch_dek_need(deps, need)
                    }
                }
            }
            PullPhase::HydrateKeksForCurrentDek { state, sub } => {
                self.step_hydrate_current_keks(deps, state, sub, incoming)
            }
            PullPhase::HydrateKeksForDekLog { state, sub } => Ok(self
                .step_hydrate_log_keks(deps, state, sub, incoming)?
                .map(SyncStepProgress::NeedHttp)),
            PullPhase::FetchDekLog { state, sub } => {
                self.step_fetch_dek_log(deps, state, sub, incoming)
            }
            PullPhase::AwaitNextPage {
                base_frontier,
                next_frontier,
                page_count,
            } => {
                let raw = require_incoming_response(incoming, "pull_next_page")?;
                self.handle_next_page_response(base_frontier, &next_frontier, page_count, raw)?;
                Ok(None)
            }
            other => {
                self.phase = other;
                Ok(None)
            }
        }
    }

    fn start_first_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let (frontier, sent_cursor) = if self.verify.is_some() {
            (
                build_raw_pull_frontier(&self.document_id, &self.doc_projection)?,
                None,
            )
        } else {
            let doc_peer_id =
                deps.exec
                    .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
            build_current_frontier(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                &self.doc_projection,
                doc_peer_id,
            )?
        };
        if stale_attempt == 0 && self.verify.is_none() {
            if let Some(cached) = deps.exec.take_prefetched_doc_pull(
                &self.document_id,
                sent_cursor.as_deref(),
                frontier.content_key_epoch,
            ) {
                self.phase = PullPhase::PreparePage(Box::new(PullPageContext {
                    base_frontier: frontier,
                    sent_cursor,
                    response: cached,
                    is_first_page: true,
                    page_count: 0,
                }));
                return Ok(None);
            }
            let extra_targets = std::mem::take(&mut self.extra_pull_targets);
            if !extra_targets.is_empty() {
                let mut batch_frontiers = vec![frontier.clone()];
                let mut expected_extras = StringMap::new();
                for (ak, lid, did) in extra_targets {
                    if batch_frontiers.len() >= MAX_DOCUMENT_PULL_BATCH_ITEMS {
                        break;
                    }
                    if did == self.document_id
                        || expected_extras.contains_key(&did)
                        || deps.exec.has_prefetched_doc_pull(&did)
                    {
                        continue;
                    }
                    let Some(extra_proj) = deps.exec.get_prefetched_doc_projection(&did).cloned()
                    else {
                        continue;
                    };
                    if list_queued_history_updates(deps.storage, &ak, &lid)
                        .map_or(true, |q| !q.is_empty())
                    {
                        continue;
                    }
                    let Ok(extra_peer_id) = deps.exec.peer_id_for_document(deps.storage, &ak, &lid)
                    else {
                        continue;
                    };
                    let Ok((extra_frontier, extra_cursor)) = build_current_frontier(
                        deps.storage,
                        &ak,
                        &lid,
                        &did,
                        &extra_proj,
                        extra_peer_id,
                    ) else {
                        continue;
                    };
                    let _ = expected_extras
                        .insert(did, (extra_cursor, extra_frontier.content_key_epoch));
                    batch_frontiers.push(extra_frontier);
                }
                if !expected_extras.is_empty() {
                    let body = build_batch_pull_body(&batch_frontiers)?;
                    let req = deps.env.build_json_request(
                        HttpMethod::Post,
                        "/documents/pulls/query",
                        Some(&body),
                        true,
                    )?;
                    self.phase = PullPhase::AwaitBatchPull {
                        stale_attempt,
                        frontier,
                        sent_cursor,
                        expected_extras,
                    };
                    return Ok(Some(req));
                }
            }
        }
        let req = build_pull_page_request(deps, &frontier)?;
        self.phase = PullPhase::AwaitFirstPull {
            stale_attempt,
            frontier,
            sent_cursor,
        };
        Ok(Some(req))
    }

    fn handle_batch_pull_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
        expected_extras: &StringMap<(Option<String>, u32)>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp_val = decode_step_json_response(raw)?;
        let (primary_outcome, cached_extras) = decode_batch_pull_results(
            &resp_val,
            &frontier.document_id,
            frontier.content_key_epoch,
            expected_extras,
        )?;
        for (did, cursor, epoch, resp) in cached_extras {
            deps.exec
                .insert_prefetched_doc_pull(did, cursor, epoch, resp);
        }
        match primary_outcome {
            PrimaryBatchOutcome::Sync(response) => {
                self.phase = PullPhase::PreparePage(Box::new(PullPageContext {
                    base_frontier: frontier,
                    sent_cursor,
                    response,
                    is_first_page: true,
                    page_count: 0,
                }));
                Ok(())
            }
            PrimaryBatchOutcome::Deferred => {
                self.phase = PullPhase::StartFirstPull { stale_attempt };
                Ok(())
            }
            PrimaryBatchOutcome::Stale if stale_attempt < MAX_STATE_STALE_RETRIES => {
                self.phase = PullPhase::RefreshStaleProjection {
                    next_stale_attempt: stale_attempt.saturating_add(1),
                    sub: Box::new(FetchVerifiedProjectionStep::document(
                        self.document_id.clone(),
                    )),
                };
                Ok(())
            }
            PrimaryBatchOutcome::Stale => Err(SyncError::HttpStatus {
                status: 409,
                code: Some("document_sync_state_stale".to_owned()),
                message: "document sync state stale".to_owned(),
                retry_after_ms: None,
                body: None,
            }),
        }
    }
}
