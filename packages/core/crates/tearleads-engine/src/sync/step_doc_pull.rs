//! Resumable multi-page document pull sub-machine (`DrainPullPagesStep`) with
//! `409 document_sync_state_stale` refresh, on-demand peer user chain warming,
//! `/kek-log` + `/dek-log` historical key recovery, and transactional
//! `judge_and_apply_pulled_document_page` materialization.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};

use super::SyncError;
use super::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncResponseWire, parse_document_sync_response,
};
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_purge::build_current_frontier;
use super::executor_peer_collect::collect_missing_update_signer_users;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::step_doc_pull_dek::{
    DekRecoveryNeed, DekRecoveryState, MAX_PULL_PAGES_PER_SYNC, PullPageContext,
    apply_pulled_page_and_next_frontier, begin_dek_recovery, build_pull_page_request,
    continue_dek_after_current_kek_logs, finalize_dek_log_recovery,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use super::step_projection::FetchVerifiedProjectionStep;

enum PullPhase {
    StartFirstPull {
        stale_attempt: u32,
    },
    AwaitFirstPull {
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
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
    app_kind: String,
    local_id: String,
    document_id: String,
    doc_projection: Value,
    phase: PullPhase,
}

impl fmt::Debug for DrainPullPagesStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DrainPullPagesStep")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl DrainPullPagesStep {
    #[must_use]
    pub(super) fn pull_all(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            doc_projection,
            phase: PullPhase::StartFirstPull { stale_attempt: 0 },
        }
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
                    let req = self.start_first_pull(deps, stale_attempt)?;
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                PullPhase::AwaitFirstPull {
                    stale_attempt,
                    frontier,
                    sent_cursor,
                } => {
                    let raw = require_incoming_response(incoming.take(), "pull_first_page")?;
                    self.handle_first_pull_response(stale_attempt, frontier, sent_cursor, raw)?;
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
                PullPhase::PreparePage(page) => {
                    if let Some(done) = self.prepare_page(deps, page, warmed_users)? {
                        return Ok(done);
                    }
                }
                PullPhase::WarmPagePeers { page, mut warmup } => {
                    match warmup.step(deps, incoming.take(), warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = PullPhase::WarmPagePeers { page, warmup };
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(()) => {
                            let need = begin_dek_recovery(
                                deps,
                                &self.document_id,
                                &self.doc_projection,
                                *page,
                            )?;
                            if let Some(done) = self.dispatch_dek_need(deps, need)? {
                                return Ok(done);
                            }
                        }
                    }
                }
                PullPhase::HydrateKeksForCurrentDek { state, sub } => {
                    if let Some(done) =
                        self.step_hydrate_current_keks(deps, state, sub, incoming.take())?
                    {
                        return Ok(done);
                    }
                }
                PullPhase::HydrateKeksForDekLog { state, sub } => {
                    if let Some(req) =
                        self.step_hydrate_log_keks(deps, state, sub, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PullPhase::FetchDekLog { state, sub } => {
                    if let Some(done) =
                        self.step_fetch_dek_log(deps, state, sub, incoming.take())?
                    {
                        return Ok(done);
                    }
                }
                PullPhase::AwaitNextPage {
                    base_frontier,
                    next_frontier,
                    page_count,
                } => {
                    let raw = require_incoming_response(incoming.take(), "pull_next_page")?;
                    self.handle_next_page_response(base_frontier, &next_frontier, page_count, raw)?;
                }
            }
        }
    }

    fn start_first_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
    ) -> Result<tearleads_client::ports::HttpRequest, SyncError> {
        let doc_peer_id =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let (frontier, sent_cursor) = build_current_frontier(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            &self.doc_projection,
            doc_peer_id,
        )?;
        let req = build_pull_page_request(deps, &frontier)?;
        self.phase = PullPhase::AwaitFirstPull {
            stale_attempt,
            frontier,
            sent_cursor,
        };
        Ok(req)
    }

    fn handle_next_page_response(
        &mut self,
        base_frontier: DocumentPullFrontier,
        next_frontier: &DocumentPullFrontier,
        page_count: u32,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp_val = decode_step_json_response(raw)?;
        let response = parse_document_sync_response(
            &resp_val,
            &next_frontier.document_id,
            next_frontier.content_key_epoch,
        )?;
        self.phase = PullPhase::PreparePage(Box::new(PullPageContext {
            base_frontier,
            sent_cursor: None,
            response,
            is_first_page: false,
            page_count,
        }));
        Ok(())
    }

    fn handle_first_pull_response(
        &mut self,
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        match decode_step_json_response(raw) {
            Ok(resp_val) => {
                let response = parse_document_sync_response(
                    &resp_val,
                    &frontier.document_id,
                    frontier.content_key_epoch,
                )?;
                self.phase = PullPhase::PreparePage(Box::new(PullPageContext {
                    base_frontier: frontier,
                    sent_cursor,
                    response,
                    is_first_page: true,
                    page_count: 0,
                }));
                Ok(())
            }
            Err(SyncError::HttpStatus {
                status: 409,
                code: Some(ref code),
                ..
            }) if code == "document_sync_state_stale"
                && stale_attempt < MAX_STATE_STALE_RETRIES =>
            {
                self.phase = PullPhase::RefreshStaleProjection {
                    next_stale_attempt: stale_attempt.saturating_add(1),
                    sub: Box::new(FetchVerifiedProjectionStep::document(
                        self.document_id.clone(),
                    )),
                };
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    fn prepare_page<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        page: Box<PullPageContext>,
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        if page.page_count >= MAX_PULL_PAGES_PER_SYNC {
            return Err(SyncError::Protocol(format!(
                "document pull exceeded {MAX_PULL_PAGES_PER_SYNC} pages for {}",
                self.document_id
            )));
        }
        let missing = collect_missing_update_signer_users(
            &page.response.updates,
            &page.response.content_key_bundles,
            deps.exec.signer_public_keys(),
        );
        let warmup = PeerChainWarmupStep::new(missing, warmed_users);
        if !warmup.is_empty() {
            self.phase = PullPhase::WarmPagePeers { page, warmup };
            return Ok(None);
        }
        let need = begin_dek_recovery(deps, &self.document_id, &self.doc_projection, *page)?;
        self.dispatch_dek_need(deps, need)
    }

    fn step_hydrate_current_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DekRecoveryState>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match sub.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = PullPhase::HydrateKeksForCurrentDek { state, sub };
                return Ok(Some(SyncStepProgress::NeedHttp(req)));
            }
            Ok(SyncStepProgress::Done(())) => {}
            Err(err) => state.kek_log_err = Some(err),
        }
        state.hydrated_kek_logs = true;
        let need = continue_dek_after_current_kek_logs(
            deps,
            &self.document_id,
            &self.doc_projection,
            *state,
        )?;
        self.dispatch_dek_need(deps, need)
    }

    fn step_hydrate_log_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DekRecoveryState>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<tearleads_client::ports::HttpRequest>, SyncError> {
        match sub.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = PullPhase::HydrateKeksForDekLog { state, sub };
                return Ok(Some(req));
            }
            Ok(SyncStepProgress::Done(())) => {}
            Err(err) => state.kek_log_err = Some(err),
        }
        state.hydrated_kek_logs = true;
        let fetch = KeyLogFetchStep::new(
            KeyLogKind::DocumentDek,
            self.document_id.clone(),
            None,
            Some(state.current_epoch),
        )?;
        self.phase = PullPhase::FetchDekLog {
            state,
            sub: Box::new(fetch),
        };
        Ok(None)
    }

    fn step_fetch_dek_log<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<DekRecoveryState>,
        mut sub: Box<KeyLogFetchStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = PullPhase::FetchDekLog { state, sub };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            SyncStepProgress::Done(log_epochs) => {
                let (page, recovered_deks) = finalize_dek_log_recovery(
                    deps,
                    &self.document_id,
                    &self.doc_projection,
                    *state,
                    &log_epochs,
                )?;
                self.apply_and_step(deps, page, &recovered_deks)
            }
        }
    }

    fn dispatch_dek_need<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        need: DekRecoveryNeed,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match need {
            DekRecoveryNeed::NeedCurrentKekLogs(state) => {
                self.phase = PullPhase::HydrateKeksForCurrentDek {
                    state,
                    sub: Box::new(HydrateContainerKeksStep::new(
                        self.doc_projection.clone(),
                        true,
                        true,
                    )),
                };
                Ok(None)
            }
            DekRecoveryNeed::NeedHistoricalKekLogs(state) => {
                self.phase = PullPhase::HydrateKeksForDekLog {
                    state,
                    sub: Box::new(HydrateContainerKeksStep::new(
                        self.doc_projection.clone(),
                        true,
                        true,
                    )),
                };
                Ok(None)
            }
            DekRecoveryNeed::NeedDekLog(state) => {
                let fetch = KeyLogFetchStep::new(
                    KeyLogKind::DocumentDek,
                    self.document_id.clone(),
                    None,
                    Some(state.current_epoch),
                )?;
                self.phase = PullPhase::FetchDekLog {
                    state,
                    sub: Box::new(fetch),
                };
                Ok(None)
            }
            DekRecoveryNeed::Ready { page, deks } => self.apply_and_step(deps, *page, &deks),
        }
    }

    #[inline(never)]
    fn apply_and_step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        page: PullPageContext,
        recovered_deks: &super::projections_logs::RecoveredDocumentDeks,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        if let Some((base_frontier, next_frontier, page_count)) =
            apply_pulled_page_and_next_frontier(
                deps,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                &self.doc_projection,
                page,
                recovered_deks,
            )?
        {
            let req = build_pull_page_request(deps, &next_frontier)?;
            self.phase = PullPhase::AwaitNextPage {
                base_frontier,
                next_frontier,
                page_count,
            };
            return Ok(Some(SyncStepProgress::NeedHttp(req)));
        }
        Ok(Some(SyncStepProgress::Done(std::mem::take(
            &mut self.doc_projection,
        ))))
    }
}
