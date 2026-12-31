//! Resumable multi-page document pull sub-machine (`DrainPullPagesStep`).

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::{
    parse_signed_name_status, require_signed_name,
};
use crate::sync::documents::document_loro_isolation::claim_foreign_loro_windows_for_exec;
use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use crate::sync::runner::executor_doc_purge::build_current_frontier;
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::steps::doc::step_doc_pull_apply::{
    apply_recovery_frontier_override, build_pull_page_request,
};
use crate::sync::steps::doc::step_doc_pull_dek::{
    CommittedFrontierState, DekRecoveryState, PullPageContext, begin_dek_recovery,
};
use crate::sync::steps::doc::step_doc_verify::{VerifyScratchState, build_raw_pull_frontier};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response,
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
        is_claim_authors: bool,
    },
    WarmVerifyClaimAuthors {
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
    pub(in crate::sync) warmed_claim_users: StringSet,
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
            warmed_claim_users: StringSet::new(),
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
            warmed_claim_users: StringSet::new(),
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
                warmed_claim_authors: false,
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

    fn take_vouched_claim_held<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        mut warmup: PeerChainWarmupStep,
    ) -> HeldPeople {
        let mut claim_held = warmup.take_held();
        if let Some(org_id) = crate::sync::runner::executor::projection_org_id(&self.doc_projection)
        {
            claim_held.retain_vouched_for_document(
                &self.doc_projection,
                org_id,
                deps.exec.group_policies(),
            );
            claim_held
        } else {
            HeldPeople::default()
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
                is_claim_authors,
            } => {
                let step_res = if is_claim_authors {
                    warmup.step(deps, incoming, &mut self.warmed_claim_users)?
                } else {
                    warmup.step(deps, incoming, warmed_users)?
                };
                match step_res {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PullPhase::WarmPagePeers {
                            page,
                            warmup,
                            is_claim_authors,
                        };
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(()) => {
                        let held = if is_claim_authors {
                            self.take_vouched_claim_held(deps, warmup)
                        } else {
                            warmup.take_held()
                        };
                        page.held.extend(held);
                        let need = begin_dek_recovery(
                            deps,
                            &self.document_id,
                            &self.doc_projection,
                            *page,
                            self.verify.as_deref().map(|v| &v.held),
                        )?;
                        self.dispatch_dek_need(deps, need)
                    }
                }
            }
            PullPhase::WarmVerifyClaimAuthors { mut warmup } => {
                match warmup.step(deps, incoming, &mut self.warmed_claim_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PullPhase::WarmVerifyClaimAuthors { warmup };
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(()) => {
                        let claim_held = self.take_vouched_claim_held(deps, warmup);
                        if let Some(verify) = self.verify.as_mut() {
                            verify.held.extend(claim_held);
                        }
                        Ok(Some(SyncStepProgress::Done(std::mem::take(
                            &mut self.doc_projection,
                        ))))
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
        if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
            let status =
                parse_signed_name_status(&self.doc_projection, &self.local_id, &self.document_id);
            require_signed_name(&self.app_kind, status)?;
        }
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
                    warmed_claim_authors: false,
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
}
