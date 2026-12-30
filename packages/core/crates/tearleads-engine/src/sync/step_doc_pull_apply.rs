//! Page preparation, DEK/KEK log recovery dispatch, transactional page apply,
//! and batch pull codec helpers for [`super::step_doc_pull::DrainPullPagesStep`].

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_core::canonical::{StringMap, StringSet};

use super::document_loro_isolation::{
    LoroWindowPolicy, max_pull_pages_for, scope_needs_isolated_pull,
};
use super::document_sync_types::MAX_DOCUMENT_PULL_BATCH_ITEMS;
use super::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncResponseWire, parse_document_sync_response,
};
use super::executor::projection_org_id;
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_purge::build_current_frontier;
use super::executor_peer_collect::collect_missing_update_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::held_people::HeldPeople;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_pull::{DrainPullPagesStep, PullPhase};
use super::step_doc_pull_dek::{
    CommittedFrontierState, DekRecoveryNeed, DekRecoveryState, PullPageContext, PulledDocScope,
    PulledPageStepOutcome, apply_pulled_page_and_next_frontier, begin_dek_recovery,
    continue_dek_after_current_kek_logs, finalize_dek_log_recovery,
};
use super::step_doc_verify::verify_pulled_page_and_next_frontier;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use super::step_projection::FetchVerifiedProjectionStep;
use super::{SyncError, validate_path_segment};

impl DrainPullPagesStep {
    pub(super) fn handle_next_page_response(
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

    pub(super) fn handle_first_pull_response(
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

    pub(super) fn prepare_page<P: StepPorts>(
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
        let org_id = projection_org_id(&self.doc_projection);
        let verify_held = self.verify.as_deref().map(|v| &v.held);
        let missing_for = |exec: &super::executor::DefaultSyncLaneExecutor| {
            let signers = match verify_held {
                Some(held) => held.effective_signers_for_org(exec, org_id),
                None => exec.signers_for_org(org_id),
            };
            collect_missing_update_signer_users(
                &page.response.updates,
                &page.response.content_key_bundles,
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
            self.phase = PullPhase::WarmPagePeers { page, warmup };
            return Ok(None);
        }
        let need = begin_dek_recovery(
            deps,
            &self.document_id,
            &self.doc_projection,
            *page,
            verify_held,
        )?;
        self.dispatch_dek_need(deps, need, warmed_users)
    }

    pub(super) fn step_hydrate_current_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DekRecoveryState>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &StringSet,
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
        self.dispatch_dek_need(deps, need, warmed_users)
    }

    pub(super) fn step_hydrate_log_keks<P: StepPorts>(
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

    pub(super) fn step_fetch_dek_log<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<DekRecoveryState>,
        mut sub: Box<KeyLogFetchStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &StringSet,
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
                self.apply_and_step(deps, page, &recovered_deks, warmed_users)
            }
        }
    }

    pub(super) fn dispatch_dek_need<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        need: DekRecoveryNeed,
        warmed_users: &StringSet,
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
            DekRecoveryNeed::Ready { page, deks } => {
                self.apply_and_step(deps, *page, &deks, warmed_users)
            }
        }
    }

    #[inline(never)]
    fn apply_and_step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        page: PullPageContext,
        recovered_deks: &RecoveredDocumentDeks,
        warmed_users: &StringSet,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let doc = PulledDocScope {
            app_kind: &self.app_kind,
            local_id: &self.local_id,
            document_id: &self.document_id,
            doc_projection: &self.doc_projection,
        };
        let next = if let Some(ref mut verify) = self.verify {
            verify_pulled_page_and_next_frontier(verify, deps, &doc, page, recovered_deks)?
        } else {
            match apply_pulled_page_and_next_frontier(
                deps,
                &doc,
                page,
                recovered_deks,
                warmed_users,
            )? {
                PulledPageStepOutcome::Done => None,
                PulledPageStepOutcome::NextPage(next) => Some(*next),
                PulledPageStepOutcome::NeedWarmClaimAuthors {
                    mut page,
                    missing_users,
                } => {
                    page.warmed_claim_authors = true;
                    let org_id = projection_org_id(&self.doc_projection);
                    let warmup = PeerChainWarmupStep::new_in(org_id, missing_users, warmed_users)
                        .holding()
                        .best_effort();
                    self.phase = PullPhase::WarmPagePeers { page, warmup };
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
        Ok(Some(SyncStepProgress::Done(std::mem::take(
            &mut self.doc_projection,
        ))))
    }
}

pub(super) enum PrimaryBatchOutcome {
    Sync(Box<DocumentSyncResponseWire>),
    Deferred,
    Stale,
}

#[inline(never)]
pub(super) fn build_batch_pull_body(
    frontiers: &[DocumentPullFrontier],
) -> Result<Value, SyncError> {
    let mut items = Vec::with_capacity(frontiers.len());
    for item in frontiers {
        let mut obj = Map::new();
        obj.insert(
            "documentId".to_owned(),
            Value::String(item.document_id.clone()),
        );
        item.write_fields_into(&mut obj)?;
        items.push(Value::Object(obj));
    }
    Ok(crate::json_obj! { "items": items })
}

pub(super) type CachedExtraPull = (String, Option<String>, u32, DocumentSyncResponseWire);

#[inline(never)]
pub(super) fn decode_batch_pull_results(
    resp: &Value,
    primary_doc_id: &str,
    primary_epoch: u32,
    expected_extras: &StringMap<(Option<String>, u32)>,
) -> Result<(PrimaryBatchOutcome, Vec<CachedExtraPull>), SyncError> {
    let raw_results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_DOCUMENT_PULL_BATCH_ITEMS)
        .ok_or_else(|| SyncError::protocol("document pulls response missing results"))?;
    let mut primary = PrimaryBatchOutcome::Deferred;
    let mut extras = Vec::new();
    for entry in raw_results {
        let Some(doc_id) = entry
            .get("documentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if doc_id == primary_doc_id {
            if let Some(sync_val) = entry.get("sync") {
                primary = PrimaryBatchOutcome::Sync(Box::new(parse_document_sync_response(
                    sync_val,
                    primary_doc_id,
                    primary_epoch,
                )?));
            } else if let Some(fail_val) = entry.get("failure") {
                let status = fail_val.get("status").and_then(Value::as_u64);
                let code = fail_val
                    .get("body")
                    .and_then(|b| b.get("code"))
                    .and_then(Value::as_str);
                if status == Some(409) && code == Some("document_sync_state_stale") {
                    primary = PrimaryBatchOutcome::Stale;
                }
            }
        } else if let Some((cursor, epoch)) = expected_extras.get(doc_id)
            && let Some(sync_val) = entry.get("sync")
            && let Ok(parsed) = parse_document_sync_response(sync_val, doc_id, *epoch)
        {
            extras.push((doc_id.to_owned(), cursor.clone(), *epoch, parsed));
        }
    }
    Ok((primary, extras))
}

#[allow(clippy::type_complexity)]
pub(super) fn build_batch_pull_http_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_document_id: &str,
    frontier: &DocumentPullFrontier,
    extra_targets: Vec<(String, String, String)>,
) -> Result<Option<(HttpRequest, StringMap<(Option<String>, u32)>)>, SyncError> {
    let mut batch_frontiers = vec![frontier.clone()];
    let mut expected_extras = StringMap::new();
    for (ak, lid, did) in extra_targets {
        if batch_frontiers.len() >= MAX_DOCUMENT_PULL_BATCH_ITEMS {
            break;
        }
        if did == primary_document_id
            || expected_extras.contains_key(&did)
            || deps.exec.has_prefetched_doc_pull(&did)
        {
            continue;
        }
        let Some(extra_proj) = deps.exec.get_prefetched_doc_projection(&did).cloned() else {
            continue;
        };
        if has_queued_history_updates(deps.storage, &ak, &lid).unwrap_or(true) {
            continue;
        }
        if deps.exec.loro_window_policy() != LoroWindowPolicy::Disabled {
            let own_lifetime_id = deps.exec.ensure_loro_lifetime_id(deps.env.now_ms);
            if scope_needs_isolated_pull(deps.storage, &ak, &lid, &did, &own_lifetime_id)
                .unwrap_or(true)
            {
                continue;
            }
        }
        let Ok(extra_peer_id) = deps.exec.peer_id_for_document(deps.storage, &ak, &lid) else {
            continue;
        };
        let Ok((extra_frontier, extra_cursor)) =
            build_current_frontier(deps.storage, &ak, &lid, &did, &extra_proj, extra_peer_id)
        else {
            continue;
        };
        let _ = expected_extras.insert(did, (extra_cursor, extra_frontier.content_key_epoch));
        batch_frontiers.push(extra_frontier);
    }
    if expected_extras.is_empty() {
        return Ok(None);
    }
    let body = build_batch_pull_body(&batch_frontiers)?;
    let req = deps.env.build_json_request(
        HttpMethod::Post,
        "/documents/pulls/query",
        Some(&body),
        true,
    )?;
    Ok(Some((req, expected_extras)))
}

pub(super) use super::executor_doc_pull::apply_recovery_frontier_override;

pub(super) fn build_pull_page_request<P: StepPorts>(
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
