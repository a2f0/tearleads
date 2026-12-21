//! Push-pass entry, push-response settlement, and tail finalization for
//! [`super::step_doc::DocumentSyncStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::document_push::DocumentPushOutcome;
use super::document_queue_merge::coalesce_queued_local_updates;
use super::document_stale_heal::is_content_key_bundle_stale;
use super::document_stale_heal_support::{
    collect_document_container_keks, req_field, try_recover_inline_dek_history,
};
use super::document_sync_wire::DocumentSyncConflictKind;
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_adopt_cleanup::{HeldNote, leave_foreign_document_in_pass};
use super::executor_doc_pull::apply_peer_refusal_recovery;
use super::executor_doc_purge::{build_current_frontier, read_bundle_epoch};
use super::folder_key_currency::assert_linked_folder_keys_current;
use super::mutations::stale_document_folders::StaleDocumentFolders;
use super::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, HydratePushKeksState, PassEntry, ProjectionRefreshKind,
    PullFinishAction,
};
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_pull_dek::ensure_verified_document_placeholder_projection;
use super::step_doc_push::{
    PendingPushMeta, build_current_dek_push_request, build_stale_heal_push_request,
    init_stale_heal_state, settle_push_http_response,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::step_repair_targets::needs_repair;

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
            let proj = self
                .doc_projection
                .as_ref()
                .ok_or_else(|| SyncError::protocol("missing verified doc projection"))?;
            let held = HeldNote {
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                document_id: &self.document_id,
            };
            // First, so that a note shows nothing of a stranger's document.
            if leave_foreign_document_in_pass(deps, held, proj)? {
                return Ok(None);
            }
            if !ensure_verified_document_placeholder_projection(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                proj,
                deps.env.now_iso,
            )? {
                return Ok(None);
            }
        }
        if self.outgoing == OutgoingWrites::ReadOnly {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        let queued = list_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?;
        if queued.is_empty() || self.waits_for_move(deps.storage)? {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        let proj = self.current_projection()?.clone();
        if matches!(entry, PassEntry::Fresh) && needs_repair(deps, &proj)? {
            self.doc_projection = None;
            let sub = RepairDocumentAncestorsStep::new(self.document_id.clone(), proj);
            self.phase = DocSyncPhase::RepairAncestors {
                after_409_repair: false,
                sub: Box::new(sub),
            };
            return Ok(None);
        }
        // Before anything is asked for, as an edit could not be sent afterwards.
        let stale = StaleDocumentFolders::of(deps.storage, &proj, deps.exec.group_policies())?;
        assert_linked_folder_keys_current(&proj, stale)?;
        let doc_peer_id =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let queued = if queued.len() >= 2 {
            coalesce_queued_local_updates(
                deps.storage,
                deps.rng,
                &self.app_kind,
                &self.local_id,
                doc_peer_id,
                queued,
            )?
        } else {
            queued
        };
        let (base_frontier, sent_cursor) = build_current_frontier(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            &proj,
            doc_peer_id,
        )?;
        if is_content_key_bundle_stale(&proj)? {
            self.enter_stale_heal_push(
                deps,
                proj,
                base_frontier,
                sent_cursor,
                queued,
                after_409_repair,
            )
        } else {
            self.enter_current_dek_push(
                deps,
                proj,
                base_frontier,
                sent_cursor,
                queued,
                after_409_repair,
            )
        }
    }

    fn enter_current_dek_push<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: Value,
        base_frontier: super::document_sync_wire::DocumentPullFrontier,
        sent_cursor: Option<String>,
        queued: Vec<tearleads_client::repos::history::DocumentHistoryUpdate>,
        after_409_repair: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let collected = collect_document_container_keks(
            deps.crypto,
            &proj,
            deps.exec.caller_keys(),
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in collected {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
        let bundle = proj
            .get("contentKeyBundle")
            .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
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
        let state = init_stale_heal_state(
            deps,
            &self.document_id,
            &proj,
            base_frontier,
            sent_cursor,
            queued,
            after_409_repair,
        )?;
        let stale_bundle = proj
            .get("contentKeyBundle")
            .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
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
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::UpdateIdConflict) => {
                let proj = self.take_projection()?;
                self.phase = DocSyncPhase::DrainPull {
                    sub: Box::new(DrainPullPagesStep::recovery_pull(
                        self.app_kind.clone(),
                        self.local_id.clone(),
                        self.document_id.clone(),
                        proj,
                        meta.sent_start_vvs,
                    )),
                    after: PullFinishAction::SettleOrRekeyConflict {
                        sent_meta: meta.sent_meta,
                        total_queued: meta.total_queued,
                    },
                };
                Ok(())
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
                self.enter_purge_recovery();
                Ok(())
            }
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::DescendantRekeysRequired)
                if !meta.after_409_repair =>
            {
                deps.exec.remove_verified_doc_projection(&self.document_id);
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
                deps.exec.remove_verified_doc_projection(&self.document_id);
                self.budget.stale_retries = self.budget.stale_retries.saturating_add(1);
                self.enter_refresh(ProjectionRefreshKind::StateStale);
                Ok(())
            }
            DocumentPushOutcome::ContentKeyEpochAhead if !self.budget.epoch_ahead_retried => {
                deps.exec.remove_verified_doc_projection(&self.document_id);
                self.budget.epoch_ahead_retried = true;
                self.enter_refresh(ProjectionRefreshKind::EpochAhead {
                    old_epoch: meta.push_frontier.content_key_epoch,
                });
                Ok(())
            }
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::Conflict)
                if self.budget.conflict_retries < MAX_CONFLICT_RETRIES =>
            {
                deps.exec.remove_verified_doc_projection(&self.document_id);
                self.budget.conflict_retries = self.budget.conflict_retries.saturating_add(1);
                self.enter_refresh(ProjectionRefreshKind::ConflictThenPull);
                Ok(())
            }
            other => Err(SyncError::Protocol(format!(
                "document sync push stopped with unrecoverable outcome: {}",
                other.kind_name()
            ))),
        }
    }

    fn take_projection(&mut self) -> Result<Value, SyncError> {
        self.doc_projection
            .take()
            .ok_or_else(|| SyncError::protocol("document sync missing verified projection"))
    }

    fn enter_pull_all(&mut self, after: PullFinishAction) -> Result<(), SyncError> {
        let proj = self.take_projection()?;
        let extra_targets = if matches!(after, PullFinishAction::FinalizeSync) {
            std::mem::take(&mut self.extra_pull_targets)
        } else {
            Vec::new()
        };
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(DrainPullPagesStep::pull_all_with_batch(
                self.app_kind.clone(),
                self.local_id.clone(),
                self.document_id.clone(),
                proj,
                extra_targets,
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
