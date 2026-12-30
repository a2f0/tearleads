//! Resumable multi-page document pull sub-machine (`DrainPullPagesStep`).

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::require_signed_name;
use crate::sync::documents::document_loro_isolation::claim_foreign_loro_windows_for_exec;
use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use crate::sync::runner::executor_doc::MAX_STATE_STALE_RETRIES;
use crate::sync::runner::executor_doc_purge::build_current_frontier;
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::steps::doc::step_doc_pull_apply::{
    PrimaryBatchOutcome, apply_recovery_frontier_override, build_batch_pull_http_request,
    build_pull_page_request, decode_batch_pull_results,
};
use crate::sync::steps::doc::step_doc_pull_dek::{
    CommittedFrontierState, DekRecoveryState, PullPageContext, begin_dek_recovery,
};
use crate::sync::steps::doc::step_doc_verify::{VerifyScratchState, build_raw_pull_frontier};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::steps::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep};
use crate::sync::trust::held_people::HeldPeople;

pub(in crate::sync) enum PullPhase {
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
pub(in crate::sync) struct DrainPullPagesStep {
    pub(in crate::sync) app_kind: String,
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) doc_projection: Value,
    extra_pull_targets: Vec<(String, String, String)>,
    recovery_start_vvs: Vec<String>,
    pub(in crate::sync) verify: Option<Box<VerifyScratchState>>,
    pub(in crate::sync) committed_frontier: CommittedFrontierState,
    pub(in crate::sync) pulled_multiple_pages: bool,
    pub(in crate::sync) refetched_projection: bool,
    pub(in crate::sync) phase: PullPhase,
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
    pub(in crate::sync) fn pull_all(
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
            extra_pull_targets: Vec::new(),
            recovery_start_vvs: Vec::new(),
            verify: None,
            committed_frontier: CommittedFrontierState::Passive,
            pulled_multiple_pages: false,
            refetched_projection: false,
            phase: PullPhase::StartFirstPull { stale_attempt: 0 },
        }
    }

    #[must_use]
    pub(in crate::sync) fn recovery_pull(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
        recovery_start_vvs: Vec<String>,
    ) -> Self {
        let mut step = Self::pull_all(app_kind, local_id, document_id, doc_projection);
        step.recovery_start_vvs = recovery_start_vvs;
        step
    }

    #[must_use]
    pub(in crate::sync) fn pull_all_with_batch(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
        extra_pull_targets: Vec<(String, String, String)>,
    ) -> Self {
        let mut step = Self::pull_all(app_kind, local_id, document_id, doc_projection);
        step.extra_pull_targets = extra_pull_targets;
        step
    }

    #[must_use]
    pub(in crate::sync) fn verify_raw(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        let mut step = Self::pull_all(app_kind, local_id, document_id, doc_projection);
        step.verify = Some(Box::default());
        step
    }

    pub(in crate::sync) fn take_verify_scratch(&mut self) -> Option<Box<VerifyScratchState>> {
        self.verify.take()
    }

    #[must_use]
    pub(in crate::sync) fn from_initial_response(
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
            recovery_start_vvs: Vec::new(),
            verify: None,
            committed_frontier: CommittedFrontierState::Passive,
            pulled_multiple_pages: false,
            refetched_projection: false,
            phase: PullPhase::PreparePage(Box::new(PullPageContext {
                base_frontier,
                sent_cursor,
                response: initial_response,
                is_first_page: true,
                page_count: 0,
                held: HeldPeople::default(),
            })),
        }
    }

    #[inline(never)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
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
                        self.refetched_projection = true;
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
        warmed_users: &mut StringSet,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match phase {
            PullPhase::PreparePage(page) => self.prepare_page(deps, page, warmed_users),
            PullPhase::WarmPagePeers {
                mut page,
                mut warmup,
            } => match warmup.step(deps, incoming, warmed_users)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = PullPhase::WarmPagePeers { page, warmup };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(()) => {
                    page.held.extend(warmup.take_held());
                    let need = begin_dek_recovery(
                        deps,
                        &self.document_id,
                        &self.doc_projection,
                        *page,
                        self.verify.as_deref().map(|v| &v.held),
                    )?;
                    self.dispatch_dek_need(deps, need)
                }
            },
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

    fn build_batch_pull_request<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
        frontier: &DocumentPullFrontier,
        sent_cursor: Option<String>,
        extra_targets: Vec<(String, String, String)>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some((req, expected_extras)) =
            build_batch_pull_http_request(deps, &self.document_id, frontier, extra_targets)?
        else {
            return Ok(None);
        };
        self.phase = PullPhase::AwaitBatchPull {
            stale_attempt,
            frontier: frontier.clone(),
            sent_cursor,
            expected_extras,
        };
        Ok(Some(req))
    }

    fn start_first_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
    ) -> Result<Option<HttpRequest>, SyncError> {
        require_signed_name(
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            &self.doc_projection,
        )?;
        let (mut frontier, mut sent_cursor) = if let Some(verify) = self.verify.as_mut() {
            if stale_attempt > 0 {
                verify.restart();
            }
            let mut raw = build_raw_pull_frontier(&self.document_id, &self.doc_projection)?;
            raw.pull_cursor.clone_from(&verify.page_cursor);
            (raw, None)
        } else {
            let _ = claim_foreign_loro_windows_for_exec(
                deps.exec,
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                DOCUMENT_VERDICT_JUDGE,
                deps.env.now_ms,
                deps.env.now_iso,
            )?;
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
        if !self.recovery_start_vvs.is_empty() {
            apply_recovery_frontier_override(
                &mut frontier,
                &mut sent_cursor,
                &self.recovery_start_vvs,
            )?;
        }
        let want_cf = self.wants_committed_frontier(deps)?;
        if stale_attempt == 0
            && !want_cf
            && self.verify.is_none()
            && self.recovery_start_vvs.is_empty()
            && frontier.max_page_updates.is_none()
        {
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
                    held: HeldPeople::default(),
                }));
                return Ok(None);
            }
            let extra_targets = std::mem::take(&mut self.extra_pull_targets);
            if !extra_targets.is_empty()
                && let Some(req) = self.build_batch_pull_request(
                    deps,
                    stale_attempt,
                    &frontier,
                    sent_cursor.clone(),
                    extra_targets,
                )?
            {
                return Ok(Some(req));
            }
        }
        let req = build_pull_page_request(deps, &frontier, want_cf)?;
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
                    response: *response,
                    is_first_page: true,
                    page_count: 0,
                    held: HeldPeople::default(),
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
            PrimaryBatchOutcome::Stale => Err(SyncError::http_status(
                409,
                Some("document_sync_state_stale".to_owned()),
                "document sync state stale".to_owned(),
                None,
                None,
            )),
        }
    }
}
