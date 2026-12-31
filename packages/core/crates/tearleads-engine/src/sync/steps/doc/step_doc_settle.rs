//! Push-pass entry, push-response settlement, and tail finalization for
//! [`crate::sync::steps::doc::step_doc::DocumentSyncStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::sync::SyncError;
use crate::sync::documents::document_push::DocumentPushOutcome;
use crate::sync::documents::document_queue_merge::coalesce_queued_local_updates;
use crate::sync::documents::document_stale_heal::is_content_key_bundle_stale;
use crate::sync::documents::document_stale_heal_parse::parse_inline_dek_history;
use crate::sync::documents::document_stale_heal_support::try_recover_inline_dek_history;
use crate::sync::documents::document_sync_wire::DocumentSyncConflictKind;
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::folders::folder_key_parse::parse_linked_folder_keys_check;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::runner::executor_doc::MAX_STATE_STALE_RETRIES;
use crate::sync::runner::executor_doc_adopt_cleanup::{HeldNote, leave_foreign_document_in_pass};
use crate::sync::runner::executor_doc_pull::apply_peer_refusal_recovery;
use crate::sync::runner::executor_doc_purge::build_current_frontier;
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, HydratePushKeksState, PassEntry, ProjectionRefreshKind,
    PullFinishAction,
};
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_pull_dek::key_pin::persist_healed_content_key_bundle;
use crate::sync::steps::doc::step_doc_pull_dek::{
    ensure_verified_document_placeholder_projection, unwrap_current_projection_dek,
};
use crate::sync::steps::doc::step_doc_push::{
    PendingPushMeta, PushPassContext, build_stale_heal_push_request, init_stale_heal_state,
    settle_push_http_response,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair_targets::needs_repair;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, require_incoming_response};
use crate::sync::steps::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};

const MAX_DOCUMENT_SYNC_PASSES: u32 = 16;
const MAX_PEER_REBASE_RETRIES: u32 = 3;
const MAX_CONFLICT_RETRIES: u32 = 3;

impl DocumentSyncStepMachine {
    pub(in crate::sync) fn prepare_fresh_pass_entry<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        if self.pass_count >= MAX_DOCUMENT_SYNC_PASSES {
            return Err(SyncError::Protocol(format!(
                "document sync exceeded {MAX_DOCUMENT_SYNC_PASSES} passes for {}",
                self.document_id
            )));
        }
        self.pass_count = self.pass_count.saturating_add(1);
        let doc_head = self.current_head()?;
        let held = HeldNote {
            app_kind: &self.app_kind,
            local_id: &self.local_id,
            document_id: &self.document_id,
        };
        // First, so that a note shows nothing of a stranger's document.
        if leave_foreign_document_in_pass(deps, held, doc_head)? {
            return Ok(false);
        }
        self.audit_pending_live_rewind(deps)?;
        let doc_head = self.current_head()?;
        ensure_verified_document_placeholder_projection(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            doc_head,
            deps.env.now_iso,
        )
    }

    pub(in crate::sync) fn enter_push_or_pull_pass<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        entry: PassEntry,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let after_409_repair = matches!(entry, PassEntry::After409Repair);
        if matches!(entry, PassEntry::Fresh) && !self.prepare_fresh_pass_entry(deps)? {
            return Ok(None);
        }
        self.audit_pending_live_rewind(deps)?;
        let queued = list_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?;
        if !queued.is_empty()
            && self.budget.seed_pull_check
                == crate::sync::steps::doc::step_doc_push::AdoptedSeedCheckState::Unchecked
            && self.try_start_adopted_seed_check(deps, &queued)?
        {
            return Ok(None);
        }
        if self.outgoing == OutgoingWrites::ReadOnly {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        if queued.is_empty() {
            let proj = self.current_projection()?.clone();
            if self.must_check_attachment_write_access(
                deps,
                VerifiedDocumentHeadRef::from_verified(&proj),
            )? {
                return Ok(None);
            }
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        if self.edits_wait(deps)? {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
            return Ok(None);
        }
        let proj = self.current_projection()?.clone();
        let proj_head = VerifiedDocumentHeadRef::from_verified(&proj);
        if self.must_check_write_access(deps.exec, proj_head)? {
            return Ok(None);
        }
        if matches!(entry, PassEntry::Fresh) && needs_repair(deps, proj_head)? {
            self.doc_projection = None;
            self.phase = DocSyncPhase::RepairAncestors {
                after_409_repair: false,
                sub: self.ancestor_repair(proj),
            };
            return Ok(None);
        }
        // Before anything is asked for, as an edit could not be sent afterwards.
        let stale = StaleDocumentFolders::of(
            deps.storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&proj),
            deps.exec.group_policies(),
        )?;
        let linked_check = parse_linked_folder_keys_check(&proj)?;
        assert_linked_folder_keys_current(&linked_check, stale)?;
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
        crate::sync::steps::doc::step_doc_verify::claim_loro_windows_for_step(
            deps,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
        )?;
        let (base_frontier, sent_cursor) = build_current_frontier(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            proj_head,
            doc_peer_id,
        )?;
        let pass = PushPassContext {
            base_frontier,
            sent_cursor,
            queued,
            after_409_repair,
        };
        if is_content_key_bundle_stale(&proj)? {
            self.enter_stale_heal_push(deps, VerifiedDocumentHeadRef::from_verified(&proj), pass)
        } else {
            self.enter_current_dek_push(deps, proj, pass)
        }
    }

    fn enter_current_dek_push<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: Value,
        pass: PushPassContext,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let head = VerifiedDocumentHeadRef::from_verified(&proj);
        let current = unwrap_current_projection_dek(deps, &self.document_id, head, true)?;
        if current.dek.is_none() {
            self.phase = DocSyncPhase::HydratePushKeks(Box::new(HydratePushKeksState {
                base_frontier: pass.base_frontier,
                sent_cursor: pass.sent_cursor,
                queued: pass.queued,
                after_409_repair: pass.after_409_repair,
                sub: Box::new(HydrateContainerKeksStep::new(proj, true, true)),
            }));
            return Ok(None);
        }
        self.start_current_dek_push(deps, head, &pass, false)
    }

    fn enter_stale_heal_push<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        head: VerifiedDocumentHeadRef<'_>,
        pass: PushPassContext,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let state = init_stale_heal_state(deps, &self.document_id, head, pass)?;
        let stale_bundle = ContentKeyBundleWire::require_from_head(head)?;
        if let Some(ref prior_dek) = state.direct_prior
            && let Some(inline) = try_recover_inline_dek_history(
                deps.crypto,
                &self.document_id,
                state.stale_epoch,
                &state.stale_commitment,
                parse_inline_dek_history(stale_bundle.as_raw()),
                prior_dek,
            )?
        {
            let target = self.push_target(head);
            let (req, meta) = build_stale_heal_push_request(deps, &target, state, &inline)?;
            self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
            return Ok(Some(req));
        }
        if state.direct_prior.is_none() {
            self.phase = DocSyncPhase::HydrateStaleHealKeks {
                state: Box::new(state),
                sub: Box::new(HydrateContainerKeksStep::new(
                    head.as_projection().clone(),
                    true,
                    true,
                )),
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
    fn maybe_refresh_on_uncoded_400<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        meta: &PendingPushMeta,
        settled: Result<DocumentPushOutcome, SyncError>,
    ) -> Result<Option<DocumentPushOutcome>, SyncError> {
        match settled {
            Err(SyncError::HttpStatus(http))
                if http.status == 400
                    && http.code.is_none()
                    && meta.healed.is_none()
                    && self.budget.commitment_refresh_retries == 0 =>
            {
                deps.exec.remove_verified_doc_projection(&self.document_id);
                self.budget.commitment_refresh_retries = 1;
                self.enter_refresh(ProjectionRefreshKind::CommitmentMismatch {
                    old_epoch: meta.base_projection_epoch,
                    old_commitment: meta.base_projection_commitment.clone(),
                    original_error: Box::new(SyncError::HttpStatus(http)),
                });
                Ok(None)
            }
            other => self.unless_refused(other),
        }
    }

    pub(in crate::sync) fn handle_push_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        meta: PendingPushMeta,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<(), SyncError> {
        let raw = require_incoming_response(incoming, "doc_push_response")?;
        let settled = settle_push_http_response(
            deps,
            &self.app_kind,
            &self.local_id,
            self.budget.rekey_passes,
            &meta,
            raw,
        );
        let Some(outcome) = self.maybe_refresh_on_uncoded_400(deps, &meta, settled)? else {
            return Ok(());
        };
        if let Some(ref healed) = meta.healed
            && matches!(outcome, DocumentPushOutcome::Synced { .. })
        {
            deps.exec.stats_mut().incr_stale_heal();
            persist_healed_content_key_bundle(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                ContentKeyBundleWire::from_wire(&healed.response_bundle),
            )?;
            deps.exec.remove_verified_doc_projection(&self.document_id);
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
                self.budget.pushed_edit = true;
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
                        *response,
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
                let claim_signer =
                    crate::sync::documents::peer_claim::PeerClaimSigner::from_mutation_author(
                        deps.exec.author(),
                    );
                if self.budget.rebase_retries < MAX_PEER_REBASE_RETRIES
                    && apply_peer_refusal_recovery(
                        deps.storage,
                        deps.rng,
                        &crate::sync::runner::executor_doc_pull::PeerRefusalRecoveryInput {
                            runtime_peer_seed: deps.exec.runtime_peer_seed(),
                            base_peer_id: deps.exec.peer_id(),
                            user_id: &deps.exec.author().signer_user_id,
                            app_kind: &self.app_kind,
                            local_id: &self.local_id,
                            kind,
                            frontiers: &peer_frontiers,
                            signer: claim_signer.as_ref(),
                            now_iso: deps.env.now_iso,
                        },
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
                    old_epoch: meta.base_projection_epoch,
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

    pub(in crate::sync) fn take_projection(&mut self) -> Result<Value, SyncError> {
        self.doc_projection
            .take()
            .ok_or_else(|| SyncError::protocol("document sync missing verified projection"))
    }

    pub(in crate::sync) fn enter_pull_all(
        &mut self,
        after: PullFinishAction,
    ) -> Result<(), SyncError> {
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
