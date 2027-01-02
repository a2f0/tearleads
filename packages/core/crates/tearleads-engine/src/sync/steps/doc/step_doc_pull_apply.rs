//! Page preparation, DEK/KEK log recovery dispatch, transactional page apply,
//! and batch pull codec helpers for [`crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep`].

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringSet;

use crate::sync::documents::document_loro_isolation::max_pull_pages_for;
use crate::sync::documents::document_sync_wire::{
    DocumentPullFrontier, parse_document_sync_response,
};
use crate::sync::documents::peer_claim::{credited_ranges, read_peer_claims_in};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::proj::projections_logs::RecoveredDocumentDeks;
use crate::sync::runner::executor::projection_org_id;
use crate::sync::runner::executor_doc::MAX_STATE_STALE_RETRIES;
use crate::sync::runner::executor_peer_collect::collect_missing_update_signer_users;
use crate::sync::runner::executor_peer_warmup::{
    MAX_CLAIM_AUTHOR_WARMUPS_PER_PAGE, MAX_CLAIM_AUTHOR_WARMUPS_PER_PASS, PeerChainWarmupStep,
    warm_pinned_root_signers_from_storage,
};
use crate::sync::steps::doc::step_doc_parse::DekLogEpochsWire;
use crate::sync::steps::doc::step_doc_pull::{DrainPullPagesStep, PullPhase};
use crate::sync::steps::doc::step_doc_pull_dek::{
    CommittedFrontierState, DekRecoveryNeed, DekRecoveryState, PullPageContext, PulledDocScope,
    PulledPageStepOutcome, apply_pulled_page_and_next_frontier, begin_dek_recovery,
    continue_dek_after_current_kek_logs, finalize_dek_log_recovery,
};
use crate::sync::steps::doc::step_doc_verify::verify_pulled_page_and_next_frontier;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
};
use crate::sync::steps::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::{SyncError, validate_path_segment};

impl DrainPullPagesStep {
    pub(in crate::sync) fn handle_next_page_response(
        &mut self,
        base_frontier: DocumentPullFrontier,
        next_frontier: &DocumentPullFrontier,
        page_count: u32,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp_val = match decode_step_json_response(raw) {
            Ok(val) => val,
            Err(SyncError::HttpStatus(http))
                if http.status == 409
                    && http.code.as_deref() == Some("document_sync_state_stale") =>
            {
                self.phase = PullPhase::StartFirstPull { stale_attempt: 1 };
                return Ok(());
            }
            Err(err) => return Err(err),
        };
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
            held: HeldPeople::default(),
            warmed_claim_authors: false,
        }));
        Ok(())
    }

    pub(in crate::sync) fn handle_first_pull_response(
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
                    held: HeldPeople::default(),
                    warmed_claim_authors: false,
                }));
                Ok(())
            }
            Err(SyncError::HttpStatus(http))
                if http.status == 409
                    && http.code.as_deref() == Some("document_sync_state_stale")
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

    pub(in crate::sync) fn prepare_page<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        page: Box<PullPageContext>,
        warmed_users: &StringSet,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        if let Some(ref vv) = page.response.pull_page.committed_version_vector {
            self.committed_frontier = CommittedFrontierState::Received(vv.clone());
        }
        if self.verify.is_none() {
            let page_limit = max_pull_pages_for(page.base_frontier.max_page_updates.is_some());
            if page.page_count >= page_limit {
                return Err(SyncError::Protocol(format!(
                    "document pull exceeded {page_limit} pages for {}",
                    self.document_id
                )));
            }
        }
        let org_id = projection_org_id(crate::sync::ServedProjectionRef::from_wire(
            &self.doc_projection,
        ));
        let verify_held = self.verify.as_deref().map(|v| &v.held);
        let missing_for = |exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor| {
            let signers = match verify_held {
                Some(held) => held.effective_signers_for_org(exec, org_id),
                None => exec.signers_for_org(org_id),
            };
            collect_missing_update_signer_users(
                &page.response.updates,
                crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(
                    &page.response.content_key_bundles,
                ),
                &signers,
            )
        };
        let mut missing = missing_for(deps.exec);
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, org_id, &missing)?;
            missing = missing_for(deps.exec);
        }
        let warmup = PeerChainWarmupStep::new_in(org_id, missing, warmed_users).holding();
        if !warmup.is_empty() {
            self.phase = PullPhase::WarmPagePeers {
                page,
                warmup,
                is_claim_authors: false,
            };
            return Ok(None);
        }
        let need = begin_dek_recovery(
            deps,
            &self.document_id,
            VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
            *page,
            verify_held,
        )?;
        self.dispatch_dek_need(deps, need)
    }

    pub(in crate::sync) fn step_hydrate_current_keks<P: StepPorts>(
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
            VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
            *state,
        )?;
        self.dispatch_dek_need(deps, need)
    }

    pub(in crate::sync) fn step_hydrate_log_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DekRecoveryState>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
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

    pub(in crate::sync) fn step_fetch_dek_log<P: StepPorts>(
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
                    VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
                    *state,
                    DekLogEpochsWire::from_wire(&log_epochs),
                )?;
                self.apply_and_step(deps, page, &recovered_deks)
            }
        }
    }

    pub(in crate::sync) fn dispatch_dek_need<P: StepPorts>(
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
        recovered_deks: &RecoveredDocumentDeks,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let doc = PulledDocScope {
            app_kind: &self.app_kind,
            local_id: &self.local_id,
            document_id: &self.document_id,
            doc_head: VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
        };
        let next = if let Some(ref mut verify) = self.verify {
            verify_pulled_page_and_next_frontier(verify, deps, &doc, page, recovered_deks)?
        } else {
            match apply_pulled_page_and_next_frontier(
                deps,
                &doc,
                page,
                recovered_deks,
                &self.warmed_claim_users,
            )? {
                PulledPageStepOutcome::Done => None,
                PulledPageStepOutcome::NextPage(next) => Some(*next),
                PulledPageStepOutcome::NeedWarmClaimAuthors {
                    mut page,
                    missing_users,
                } => {
                    page.warmed_claim_authors = true;
                    let org_id = projection_org_id(crate::sync::ServedProjectionRef::from_wire(
                        &self.doc_projection,
                    ));
                    let warmup = PeerChainWarmupStep::for_claim_authors(
                        org_id,
                        missing_users,
                        &self.warmed_claim_users,
                        MAX_CLAIM_AUTHOR_WARMUPS_PER_PAGE,
                    );
                    self.phase = PullPhase::WarmPagePeers {
                        page,
                        warmup,
                        is_claim_authors: true,
                    };
                    return Ok(None);
                }
            }
        };
        if let Some((base_frontier, next_frontier, page_count)) = next {
            self.pulled_multiple_pages = true;
            let req = build_pull_page_request(deps, &next_frontier, false)?;
            self.phase = PullPhase::AwaitNextPage {
                base_frontier,
                next_frontier,
                page_count,
            };
            return Ok(Some(SyncStepProgress::NeedHttp(req)));
        }
        if let Some(ref verify) = self.verify {
            let org_id = projection_org_id(crate::sync::ServedProjectionRef::from_wire(
                &self.doc_projection,
            ));
            let signers = verify.held.effective_signers_for_org(deps.exec, org_id);
            let missing = read_peer_claims_in(
                &mut credited_ranges(&verify.credited),
                &verify.signed,
                &self.document_id,
                &signers,
            )
            .into_missing_authors();
            let warmup = PeerChainWarmupStep::for_claim_authors(
                org_id,
                missing,
                &self.warmed_claim_users,
                MAX_CLAIM_AUTHOR_WARMUPS_PER_PASS,
            );
            if !warmup.is_empty() {
                self.phase = PullPhase::WarmVerifyClaimAuthors { warmup };
                return Ok(None);
            }
        }
        Ok(Some(SyncStepProgress::Done(std::mem::take(
            &mut self.doc_projection,
        ))))
    }
}

pub(in crate::sync) use crate::sync::runner::executor_doc_pull::apply_recovery_frontier_override;

pub(in crate::sync) fn build_pull_page_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    frontier: &DocumentPullFrontier,
    include_committed_frontier: bool,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(&frontier.document_id, "documentId")?;
    let mut body = Map::new();
    frontier.write_fields_into(&mut body)?;
    if include_committed_frontier {
        body.insert("includeCommittedFrontier".to_owned(), Value::Bool(true));
    }
    body.insert("outgoingUpdates".to_owned(), Value::Array(Vec::new()));
    let path = format!("/documents/{}/sync", frontier.document_id);
    let body_val = Value::Object(body);
    deps.env
        .build_json_request(HttpMethod::Post, &path, Some(&body_val), true)
}
