//! Stale-heal DEK log settlement, projection refresh transitions, and final
//! post-sync tail compaction for [`crate::sync::steps::doc::step_doc::DocumentSyncStepMachine`].

use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::sync::SyncError;
use crate::sync::crawl::listing_reads::settle_listed_document_read;
use crate::sync::crawl::places::places_parse::{
    parse_doc_projection_head_epoch, parse_signed_projection_places,
};
use crate::sync::crawl::signed_places::{
    CachedDocPlaceCheck, outgoing_after_moves, waits_for_signed_place,
};
use crate::sync::documents::document_push::{SentUpdateMeta, rekey_sent_updates_after_conflict};
use crate::sync::documents::document_stale_heal_parse::parse_dek_log_recovery;
use crate::sync::documents::document_stale_heal_seal::StaleDekLogSpec;
use crate::sync::documents::document_stale_heal_support::recover_prior_document_deks_from_log;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::peer_rebase::PeerRefusalKind;
use crate::sync::documents::tail_settlement::compact_deferred_tail_cas;
use crate::sync::held_placements::{VerifiedDocumentHeadRef, settle_document_by_verified_head};
use crate::sync::ids::DocumentId;
use crate::sync::runner::executor_doc_purge::{read_bundle_epoch, record_sync_failure};
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, ProjectionRefreshKind, PullFinishAction,
};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_pull_dek::key_pin::{
    RewindAuditTarget, audit_pinned_content_key_rewind, cached_projection_lags_pin,
    read_bundle_commitment, record_content_key_rewind_incident,
};
use crate::sync::steps::doc::step_doc_purge::is_authoritative_doc_not_found;
use crate::sync::steps::doc::step_doc_push::{
    RewindAuditState, StaleHealDekFetchState, build_stale_heal_push_request,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::step_key_logs::KeyLogFetchStep;

#[path = "step_doc_lost_ops.rs"]
pub(in crate::sync) mod lost_ops;
#[path = "step_doc_seed_reconcile.rs"]
mod seed_reconcile;

pub(crate) use seed_reconcile::carry_or_merge_doc_edits;

impl DocumentSyncStepMachine {
    /// Audits each newly arrived live server projection against any persisted
    /// content-key pin, skipping cached projections and deduplicating a rewind
    /// pair already recorded in this sync pass.
    pub(in crate::sync) fn audit_pending_live_rewind<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let RewindAuditState::PendingLiveAudit { recorded } = self.budget.rewind_audit else {
            return Ok(());
        };
        let head = self.current_head()?;
        let audited = audit_pinned_content_key_rewind(
            deps.storage,
            &RewindAuditTarget {
                api_origin: deps.env.api_origin,
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                document_id: &self.document_id,
                doc_head: head,
                now_iso: deps.env.now_iso,
            },
            recorded,
        )?;
        self.budget.rewind_audit = RewindAuditState::Idle {
            recorded: audited.or(recorded),
        };
        Ok(())
    }

    /// Returns `true` when a held projection must be discarded in favor of a
    /// live fetch (place refresh needed, or cached projection lags behind the
    /// persisted content-key epoch).
    pub(in crate::sync) fn should_drop_held_projection<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        has_queued_local: bool,
        from_prefetch: bool,
        doc_head: VerifiedDocumentHeadRef<'_>,
    ) -> Result<bool, SyncError> {
        let check = CachedDocPlaceCheck {
            outgoing: self.outgoing,
            has_queued_edits: has_queued_local,
            app_kind: &self.app_kind,
            local_id: &self.local_id,
            document_id: DocumentId::new(&self.document_id),
        };
        let place_stale = check.has_unsent_work(deps.storage)?
            && check.cached_place_needs_refresh(
                deps.exec,
                deps.storage,
                &parse_signed_projection_places(doc_head.as_projection(), None)?,
            )?;
        let pin_stale = !from_prefetch
            && cached_projection_lags_pin(deps.storage, &self.app_kind, &self.local_id, doc_head)?;
        if place_stale || pin_stale {
            if !from_prefetch {
                deps.exec.remove_verified_doc_projection(&self.document_id);
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// Whether queued edits have to wait: for a move of the note or of a folder above it, or
    /// until the user agrees with the signed place that they would go to.
    pub(in crate::sync) fn edits_wait<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        let outgoing = outgoing_after_moves(
            self.outgoing,
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
        )?;
        self.outgoing = if outgoing == OutgoingWrites::Send
            && waits_for_signed_place(
                deps.exec,
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &parse_signed_projection_places(self.current_projection()?, None)?,
            )? {
            OutgoingWrites::HeldByPlace
        } else {
            outgoing
        };
        Ok(self.outgoing != OutgoingWrites::Send)
    }

    pub(in crate::sync) fn step_fetch_stale_heal_dek_log<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<StaleHealDekFetchState>,
        mut sub: Box<KeyLogFetchStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::FetchStaleHealDekLog { state, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(log_epochs) => {
                let proj = self.current_projection()?.clone();
                let log_in = parse_dek_log_recovery(&proj, &log_epochs)?;
                let doc_id = DocumentId::new(&self.document_id);
                let spec = StaleDekLogSpec::new(doc_id, state.stale_epoch, &state.stale_commitment);
                let prior_entries = recover_prior_document_deks_from_log(
                    deps.crypto,
                    spec,
                    log_in.sealed_keyring.as_ref(),
                    state.direct_prior.clone(),
                    &log_in.parsed_epochs,
                    &state.collected_keks,
                )?;
                let head = VerifiedDocumentHeadRef::from_verified(&proj);
                let target = self.push_target(head);
                let (req, meta) =
                    build_stale_heal_push_request(deps, &target, *state, &prior_entries)?;
                self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
                Ok(Some(req))
            }
        }
    }

    pub(in crate::sync) fn step_refresh_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        kind: ProjectionRefreshKind,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = DocSyncPhase::RefreshProjection { kind, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(refreshed)) => {
                let head = VerifiedDocumentHeadRef::from_verified(&refreshed);
                self.require_own_name(head)?;
                self.budget.rewind_audit.note_live_projection();
                match kind {
                    ProjectionRefreshKind::StateStale => {
                        self.doc_projection = Some(refreshed);
                        self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    }
                    ProjectionRefreshKind::EpochAhead { old_epoch } => {
                        let fresh_epoch = read_bundle_epoch(&refreshed)?;
                        if fresh_epoch < old_epoch {
                            record_content_key_rewind_incident(
                                deps.storage,
                                deps.env.api_origin,
                                &self.document_id,
                                head,
                                old_epoch,
                                fresh_epoch,
                                deps.env.now_iso,
                            )?;
                            self.budget
                                .rewind_audit
                                .note_recorded_rewind(old_epoch, fresh_epoch);
                            self.doc_projection = Some(refreshed);
                            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        } else {
                            return Err(SyncError::Protocol(format!(
                                "server refused contentKeyEpoch {old_epoch} as ahead without reporting an older epoch"
                            )));
                        }
                    }
                    ProjectionRefreshKind::CommitmentMismatch {
                        old_epoch,
                        old_commitment,
                        original_error,
                    } => {
                        let fresh_epoch = read_bundle_epoch(&refreshed)?;
                        let fresh_comm = refreshed
                            .get("contentKeyBundle")
                            .and_then(read_bundle_commitment)
                            .unwrap_or("");
                        if fresh_epoch != old_epoch || fresh_comm != old_commitment {
                            self.doc_projection = Some(refreshed);
                            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        } else {
                            return Err(*original_error);
                        }
                    }
                    ProjectionRefreshKind::ConflictThenPull => {
                        self.phase = DocSyncPhase::DrainPull {
                            sub: Box::new(DrainPullPagesStep::pull_all(
                                self.app_kind.clone(),
                                self.local_id.clone(),
                                self.document_id.clone(),
                                refreshed,
                            )),
                            after: PullFinishAction::ContinuePass,
                        };
                    }
                    ProjectionRefreshKind::After409DescendantRepair => {
                        self.phase = DocSyncPhase::RepairAncestors {
                            after_409_repair: true,
                            sub: self.ancestor_repair(refreshed),
                        };
                    }
                }
                Ok(None)
            }
            Err(err) if is_authoritative_doc_not_found(&err) => {
                self.enter_purge_recovery();
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }

    #[inline(never)]
    pub(in crate::sync) fn finalize_sync<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        self.finalize_sync_with_failure(deps, None)
    }

    #[inline(never)]
    pub(in crate::sync) fn finalize_sync_with_failure<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        recorded_failure: Option<(&str, &str)>,
    ) -> Result<(), SyncError> {
        let proj = self.current_projection()?;
        let head = VerifiedDocumentHeadRef::from_verified(proj);
        let _ = settle_document_by_verified_head(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            head,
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
        self.refresh_metadata_projection(deps, doc_peer_id)?;
        if let Some((code, message)) = recorded_failure {
            record_sync_failure(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                code,
                message,
                deps.env.now_iso,
            )?;
        } else if self.should_clear_sync_failure(deps, head)? {
            let _ = set_document_sync_failure(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &DocumentSyncFailure::None,
                deps.env.now_iso,
            )?;
        }
        settle_listed_document_read(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            parse_doc_projection_head_epoch(proj),
        )?;
        if cached_projection_lags_pin(deps.storage, &self.app_kind, &self.local_id, head)? {
            deps.exec.remove_verified_doc_projection(&self.document_id);
        } else {
            deps.exec
                .insert_verified_doc_projection(self.document_id.clone(), proj.clone());
        }
        deps.exec.stats_mut().incr_document_sync();
        Ok(())
    }

    #[inline(never)]
    pub(in crate::sync) fn finish_update_id_conflict_recovery<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        sent_meta: &[SentUpdateMeta],
        total_queued: usize,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let still_queued =
            list_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?;
        let queued_ids: tearleads_core::canonical::StringSet = still_queued
            .iter()
            .filter_map(|row| match &row.state {
                HistoryUpdateState::QueuedLocal { update_id, .. }
                | HistoryUpdateState::Outbox { update_id, .. } => Some(update_id.as_str()),
                HistoryUpdateState::SettledTail { .. } => None,
            })
            .collect();
        let remaining_sent: Vec<SentUpdateMeta> = sent_meta
            .iter()
            .filter(|meta| queued_ids.contains(meta.update_id.as_str()))
            .cloned()
            .collect();
        if remaining_sent.is_empty() {
            if still_queued.is_empty() {
                self.finalize_sync(deps)?;
                return Ok(Some(SyncStepProgress::Done(())));
            }
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let (_rekeyed, settlement) = rekey_sent_updates_after_conflict(
            deps.storage,
            deps.rng,
            &self.app_kind,
            &self.local_id,
            self.budget.rekey_passes,
            &remaining_sent,
            total_queued,
        )?;
        deps.exec.stats_mut().incr_rekey_retry();
        self.budget.rekey_passes = settlement.next_rekey_only_pass_count;
        if settlement.should_rearm {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            Ok(None)
        } else {
            self.finalize_sync(deps)?;
            Ok(Some(SyncStepProgress::Done(())))
        }
    }

    pub(in crate::sync) fn step_drain_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep>,
        after: crate::sync::steps::doc::step_doc::PullFinishAction,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = DocSyncPhase::DrainPull { sub, after };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(updated_proj)) => {
                self.pulled_updates = true;
                if sub.pulled_multiple_pages {
                    self.pulled_multiple_pages = true;
                }
                if sub.refetched_projection {
                    self.budget.rewind_audit.note_live_projection();
                }
                self.doc_projection = Some(updated_proj);
                self.audit_pending_live_rewind(deps)?;
                match after {
                    PullFinishAction::ContinuePass => {
                        self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        Ok(None)
                    }
                    PullFinishAction::FinalizeSync => {
                        let server_vv = sub.take_server_committed_vv();
                        if self.try_start_lost_own_ops_reconcile(deps, server_vv)? {
                            return Ok(None);
                        }
                        self.finalize_sync(deps)?;
                        Ok(Some(SyncStepProgress::Done(())))
                    }
                    PullFinishAction::ReconcileLostOwnOps => {
                        self.finish_lost_own_ops_reconcile(deps, sub)
                    }
                    PullFinishAction::RecordPeerRefusalAndFail(kind) => {
                        let msg = match kind {
                            PeerRefusalKind::PeerOwned => format!(
                                "Document peer is owned by another device (409 document_sync_peer_owned) for {}",
                                self.document_id
                            ),
                            PeerRefusalKind::DependencyUncommitted => {
                                format!(
                                    "document {} peer refusal ({kind:?}) unresolved; queued edits remain unsent",
                                    self.document_id
                                )
                            }
                        };
                        record_sync_failure(
                            deps.storage,
                            &self.app_kind,
                            &self.local_id,
                            "peer_refusal",
                            &msg,
                            deps.env.now_iso,
                        )?;
                        Err(SyncError::Protocol(msg))
                    }
                    PullFinishAction::SettleOrRekeyConflict {
                        sent_meta,
                        total_queued,
                    } => self.finish_update_id_conflict_recovery(deps, &sent_meta, total_queued),
                    PullFinishAction::KeepRefusedEdits => {
                        self.keep_refused_edits(deps)?;
                        Ok(Some(SyncStepProgress::Done(())))
                    }
                    PullFinishAction::Fail(reason) => {
                        self.refresh_metadata_projection_best_effort(deps);
                        Err(*reason)
                    }
                    PullFinishAction::ReplaceDamagedName(damage) => {
                        self.replace_damaged_name(deps, &mut sub, *damage)
                    }
                    PullFinishAction::ReconcileAdoptedSeed { expected_seed_tag } => {
                        self.finish_adopted_seed_reconcile(deps, &mut sub, &expected_seed_tag)
                    }
                }
            }
            Err(err) if is_authoritative_doc_not_found(&err) => {
                self.enter_purge_recovery();
                Ok(None)
            }
            Err(err) => {
                if sub.refetched_projection {
                    self.budget.rewind_audit.note_live_projection();
                }
                self.doc_projection = Some(sub.doc_projection);
                let _ = self.audit_pending_live_rewind(deps);
                if matches!(after, PullFinishAction::ReconcileLostOwnOps) {
                    let _ = self.finalize_sync(deps);
                }
                Err(err)
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "step_doc_finalize_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "step_doc_peer_claim_tests.rs"]
mod peer_claim_tests;
