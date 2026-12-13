//! Push-pass entry, push-response settlement, and tail finalization for
//! [`super::step_doc::DocumentSyncStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};
use tearleads_client::repos::history::list_queued_history_updates;

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::document_push::DocumentPushOutcome;
use super::document_stale_heal::is_content_key_bundle_stale;
use super::document_stale_heal_support::{
    collect_document_container_keks, req_field, try_recover_inline_dek_history,
};
use super::document_sync_wire::DocumentSyncConflictKind;
use super::document_write::random_uuid_v4;
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_pull::apply_peer_refusal_recovery;
use super::executor_doc_purge::{
    build_current_frontier, read_bundle_epoch, record_sync_failure, sync_document_access_metadata,
};
use super::mutations::ancestor_repair::first_stale_document_container;
use super::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, HydratePushKeksState, PassEntry, ProjectionRefreshKind,
    PullFinishAction,
};
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_push::{
    PendingPushMeta, build_current_dek_push_request, build_stale_heal_push_request,
    init_stale_heal_state, settle_push_http_response,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::tail_settlement::compact_deferred_tail_cas;

const MAX_DOCUMENT_SYNC_PASSES: u32 = 16;
const MAX_PEER_REBASE_RETRIES: u32 = 3;
const MAX_CONFLICT_RETRIES: u32 = 3;

impl DocumentSyncStepMachine {
    pub(super) fn step_hydrate_push_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<HydratePushKeksState>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match state.sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::HydratePushKeks(state);
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => {
                let proj = self.current_projection()?.clone();
                let (req, meta) = build_current_dek_push_request(
                    deps,
                    &self.app_kind,
                    &self.local_id,
                    &self.document_id,
                    &proj,
                    self.budget.rekey_passes,
                    &state.base_frontier,
                    state.sent_cursor,
                    &state.queued,
                    state.after_409_repair,
                    true,
                )?;
                self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
                Ok(Some(req))
            }
        }
    }

    pub(super) fn enter_push_or_pull_pass<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        entry: PassEntry,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let after_409_repair = matches!(entry, PassEntry::After409Repair);
        if matches!(entry, PassEntry::Fresh) {
            if self.pass_count >= MAX_DOCUMENT_SYNC_PASSES {
                return Err(SyncError::Protocol(format!(
                    "document sync exceeded {MAX_DOCUMENT_SYNC_PASSES} passes for {}",
                    self.document_id
                )));
            }
            self.pass_count = self.pass_count.saturating_add(1);
        }
        let queued = list_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?;
        if queued.is_empty() {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        let proj = self.current_projection()?.clone();
        if matches!(entry, PassEntry::Fresh) && first_stale_document_container(&proj).is_some() {
            self.doc_projection = None;
            self.phase = DocSyncPhase::RepairAncestors {
                after_409_repair: false,
                sub: Box::new(RepairDocumentAncestorsStep::new(
                    self.document_id.clone(),
                    proj,
                )),
            };
            return Ok(None);
        }
        let doc_peer_id =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let (base_frontier, sent_cursor) = build_current_frontier(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            &proj,
            doc_peer_id,
        )?;
        if is_content_key_bundle_stale(&proj)? {
            return self.enter_stale_heal_push(
                deps,
                proj,
                base_frontier,
                sent_cursor,
                queued,
                after_409_repair,
            );
        }
        let collected = collect_document_container_keks(
            deps.crypto,
            &proj,
            deps.exec.caller_keys(),
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in collected {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
        let bundle = proj.get("contentKeyBundle").ok_or_else(|| {
            SyncError::Protocol("doc projection missing contentKeyBundle".to_owned())
        })?;
        let epoch = read_bundle_epoch(&proj)?;
        let comm = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
        if unwrap_document_dek_from_targets(
            &self.document_id,
            epoch,
            comm,
            bundle.get("targets").and_then(Value::as_array),
            deps.exec.known_container_keks(),
        )?
        .is_none()
        {
            self.phase = DocSyncPhase::HydratePushKeks(Box::new(HydratePushKeksState {
                base_frontier,
                sent_cursor,
                queued,
                after_409_repair,
                sub: Box::new(HydrateContainerKeksStep::new(proj, true, true)),
            }));
            return Ok(None);
        }
        let (req, meta) = build_current_dek_push_request(
            deps,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            &proj,
            self.budget.rekey_passes,
            &base_frontier,
            sent_cursor,
            &queued,
            after_409_repair,
            false,
        )?;
        self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
        Ok(Some(req))
    }

    fn enter_stale_heal_push<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: Value,
        base_frontier: super::document_sync_wire::DocumentPullFrontier,
        sent_cursor: Option<String>,
        queued: Vec<tearleads_client::repos::history::DocumentHistoryUpdate>,
        after_409_repair: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        if let Some(stale) = first_stale_document_container(&proj) {
            return Err(SyncError::Protocol(format!(
                "cannot heal document content-key bundle while container {} has a stale KEK path",
                stale.container_id
            )));
        }
        let state = init_stale_heal_state(
            deps,
            &self.document_id,
            &proj,
            base_frontier,
            sent_cursor,
            queued,
            after_409_repair,
        )?;
        let stale_bundle = proj.get("contentKeyBundle").ok_or_else(|| {
            SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
        })?;
        if let Some(ref prior_dek) = state.direct_prior
            && let Some(inline) = try_recover_inline_dek_history(
                deps.crypto,
                &self.document_id,
                state.stale_epoch,
                &state.stale_commitment,
                stale_bundle,
                prior_dek,
            )?
        {
            let (req, meta) = build_stale_heal_push_request(
                deps,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                &proj,
                self.budget.rekey_passes,
                state,
                &inline,
            )?;
            self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
            return Ok(Some(req));
        }
        if state.direct_prior.is_none() {
            self.phase = DocSyncPhase::HydrateStaleHealKeks {
                state: Box::new(state),
                sub: Box::new(HydrateContainerKeksStep::new(proj, true, true)),
            };
            return Ok(None);
        }
        let fetch = KeyLogFetchStep::new(
            KeyLogKind::DocumentDek,
            self.document_id.clone(),
            None,
            Some(state.stale_epoch),
        )?;
        self.phase = DocSyncPhase::FetchStaleHealDekLog {
            state: Box::new(state),
            sub: Box::new(fetch),
        };
        Ok(None)
    }

    #[inline(never)]
    pub(super) fn handle_push_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        meta: PendingPushMeta,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let outcome = settle_push_http_response(
            deps,
            &self.app_kind,
            &self.local_id,
            self.budget.rekey_passes,
            &meta,
            raw,
        )?;
        if let Some(ref healed) = meta.healed
            && matches!(outcome, DocumentPushOutcome::Synced { .. })
        {
            deps.exec.stats_mut().incr_stale_heal();
            if let Some(proj) = self.doc_projection.as_mut()
                && let Some(obj) = proj.as_object_mut()
            {
                obj.insert(
                    "contentKeyBundle".to_owned(),
                    healed.response_bundle.clone(),
                );
            }
        }
        match outcome {
            DocumentPushOutcome::Synced {
                response,
                settlement,
                ..
            } => {
                self.budget.rekey_passes = settlement.next_rekey_only_pass_count;
                let proj = self.take_projection()?;
                self.phase = DocSyncPhase::DrainPull {
                    sub: Box::new(DrainPullPagesStep::from_initial_response(
                        self.app_kind.clone(),
                        self.local_id.clone(),
                        self.document_id.clone(),
                        proj,
                        meta.push_frontier,
                        meta.sent_cursor,
                        response,
                    )),
                    after: if settlement.should_rearm {
                        PullFinishAction::ContinuePass
                    } else {
                        PullFinishAction::FinalizeSync
                    },
                };
                Ok(())
            }
            DocumentPushOutcome::NothingQueued => {
                self.enter_pull_all(PullFinishAction::FinalizeSync)
            }
            DocumentPushOutcome::RekeyedForRetry { settlement, .. } => {
                deps.exec.stats_mut().incr_rekey_retry();
                self.budget.rekey_passes = settlement.next_rekey_only_pass_count;
                if settlement.should_rearm {
                    self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    Ok(())
                } else {
                    self.enter_pull_all(PullFinishAction::FinalizeSync)
                }
            }
            other => self.handle_push_refusal_or_retry(deps, &meta, other),
        }
    }

    fn handle_push_refusal_or_retry<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        meta: &PendingPushMeta,
        outcome: DocumentPushOutcome,
    ) -> Result<(), SyncError> {
        match outcome {
            DocumentPushOutcome::AuthoritativeNotFound => {
                let msg = format!("document {} authoritatively not found", self.document_id);
                record_sync_failure(
                    deps.storage,
                    &self.app_kind,
                    &self.local_id,
                    "document_not_found",
                    &msg,
                    deps.env.now_iso,
                )?;
                Err(SyncError::HttpStatus {
                    status: 404,
                    code: Some("document_not_found".to_owned()),
                    message: msg,
                    retry_after_ms: None,
                    body: None,
                })
            }
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::DescendantRekeysRequired)
                if !meta.after_409_repair =>
            {
                self.enter_refresh(ProjectionRefreshKind::After409DescendantRepair);
                Ok(())
            }
            DocumentPushOutcome::PeerRefusal {
                kind,
                peer_frontiers,
            } => {
                if self.budget.rebase_retries < MAX_PEER_REBASE_RETRIES
                    && apply_peer_refusal_recovery(
                        deps.storage,
                        deps.rng,
                        deps.exec.runtime_peer_seed(),
                        deps.exec.peer_id(),
                        &deps.exec.author().signer_user_id,
                        &self.app_kind,
                        &self.local_id,
                        kind,
                        &peer_frontiers,
                        deps.env.now_iso,
                    )?
                {
                    self.budget.rebase_retries = self.budget.rebase_retries.saturating_add(1);
                    deps.exec.stats_mut().incr_peer_rebase();
                    self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    return Ok(());
                }
                self.enter_pull_all(PullFinishAction::RecordPeerRefusalAndFail(kind))
            }
            DocumentPushOutcome::StateStale { .. }
                if self.budget.stale_retries < MAX_STATE_STALE_RETRIES =>
            {
                self.budget.stale_retries = self.budget.stale_retries.saturating_add(1);
                self.enter_refresh(ProjectionRefreshKind::StateStale);
                Ok(())
            }
            DocumentPushOutcome::ContentKeyEpochAhead if !self.budget.epoch_ahead_retried => {
                self.budget.epoch_ahead_retried = true;
                self.enter_refresh(ProjectionRefreshKind::EpochAhead {
                    old_epoch: meta.push_frontier.content_key_epoch,
                });
                Ok(())
            }
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::Conflict)
                if self.budget.conflict_retries < MAX_CONFLICT_RETRIES =>
            {
                self.budget.conflict_retries = self.budget.conflict_retries.saturating_add(1);
                self.enter_refresh(ProjectionRefreshKind::ConflictThenPull);
                Ok(())
            }
            other => Err(SyncError::Protocol(format!(
                "document sync push stopped with unrecoverable outcome: {other:?}"
            ))),
        }
    }

    #[inline(never)]
    pub(super) fn finalize_sync<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let proj = self.current_projection()?;
        sync_document_access_metadata(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            proj,
            deps.env.now_iso,
        )?;
        let new_rev = random_uuid_v4(deps.rng)?;
        let doc_peer_id =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let _ = compact_deferred_tail_cas(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            doc_peer_id,
            &new_rev,
            deps.env.now_iso,
        )?;
        if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
            let _ = crate::editing::refresh_container_projection_from_metadata(
                deps.storage,
                &self.local_id,
                doc_peer_id,
                deps.env.now_iso,
            )
            .map_err(|err| SyncError::Protocol(err.to_string()))?;
        }
        let _ = set_document_sync_failure(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &DocumentSyncFailure::None,
            deps.env.now_iso,
        )?;
        deps.exec.stats_mut().incr_document_sync();
        Ok(())
    }

    fn take_projection(&mut self) -> Result<Value, SyncError> {
        self.doc_projection.take().ok_or_else(|| {
            SyncError::Protocol("document sync missing verified projection".to_owned())
        })
    }

    fn enter_pull_all(&mut self, after: PullFinishAction) -> Result<(), SyncError> {
        let proj = self.take_projection()?;
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(DrainPullPagesStep::pull_all(
                self.app_kind.clone(),
                self.local_id.clone(),
                self.document_id.clone(),
                proj,
            )),
            after,
        };
        Ok(())
    }

    fn enter_refresh(&mut self, kind: ProjectionRefreshKind) {
        self.phase = DocSyncPhase::RefreshProjection {
            kind,
            sub: Box::new(FetchVerifiedProjectionStep::document(
                self.document_id.clone(),
            )),
        };
    }
}
