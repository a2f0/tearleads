//! Stale-heal DEK log settlement, projection refresh transitions, and final
//! post-sync tail compaction for [`super::step_doc::DocumentSyncStepMachine`].

use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::document_push::{SentUpdateMeta, rekey_sent_updates_after_conflict};
use super::document_stale_heal_support::recover_prior_document_deks_from_log;
use super::document_write::random_uuid_v4;
use super::executor_doc_purge::{
    read_bundle_epoch, record_sync_failure, sync_document_access_metadata,
};
use super::listing_reads::settle_listed_document_read;
use super::peer_rebase::PeerRefusalKind;
use super::signed_places::{outgoing_after_moves, outgoing_for_place};
use super::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, ProjectionRefreshKind, PullFinishAction,
};
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_purge::is_authoritative_doc_not_found;
use super::step_doc_push::{StaleHealDekFetchState, build_stale_heal_push_request};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::KeyLogFetchStep;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::tail_settlement::compact_deferred_tail_cas;

impl DocumentSyncStepMachine {
    /// Whether queued edits have to wait: for a move of the note or of a folder above it, or
    /// until the user agrees with the signed place that they would go to.
    pub(super) fn edits_wait<P: StepPorts>(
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
        let projection = self.current_projection()?;
        self.outgoing = outgoing_for_place(
            outgoing,
            deps.exec,
            deps.storage,
            &self.app_kind,
            &self.local_id,
            projection,
        )?;
        Ok(self.outgoing != OutgoingWrites::Send)
    }

    pub(super) fn step_fetch_stale_heal_dek_log<P: StepPorts>(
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
                let stale_bundle = proj.get("contentKeyBundle").ok_or_else(|| {
                    SyncError::protocol("doc projection missing contentKeyBundle")
                })?;
                let prior_entries = recover_prior_document_deks_from_log(
                    deps.crypto,
                    &self.document_id,
                    state.stale_epoch,
                    &state.stale_commitment,
                    stale_bundle,
                    state.direct_prior.clone(),
                    &log_epochs,
                    &state.collected_keks,
                )?;
                let (req, meta) = build_stale_heal_push_request(
                    deps,
                    &self.app_kind,
                    &self.local_id,
                    &self.document_id,
                    &proj,
                    self.budget.rekey_passes,
                    *state,
                    &prior_entries,
                )?;
                self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
                Ok(Some(req))
            }
        }
    }

    pub(super) fn step_refresh_projection<P: StepPorts>(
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
                self.require_own_name(&refreshed)?;
                match kind {
                    ProjectionRefreshKind::StateStale => {
                        self.doc_projection = Some(refreshed);
                        self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    }
                    ProjectionRefreshKind::EpochAhead { old_epoch } => {
                        if read_bundle_epoch(&refreshed)? < old_epoch {
                            self.doc_projection = Some(refreshed);
                            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        } else {
                            return Err(SyncError::Protocol(format!(
                                "server refused contentKeyEpoch {old_epoch} as ahead without reporting an older epoch"
                            )));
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
                            sub: Box::new(RepairDocumentAncestorsStep::new(
                                self.document_id.clone(),
                                refreshed,
                            )),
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
    pub(super) fn finalize_sync<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        self.finalize_sync_with_failure(deps, None)
    }

    #[inline(never)]
    pub(super) fn finalize_sync_with_failure<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        recorded_failure: Option<(&str, &str)>,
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
        } else if self.should_clear_sync_failure(deps, proj)? {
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
            proj,
        )?;
        deps.exec
            .insert_verified_doc_projection(self.document_id.clone(), proj.clone());
        deps.exec.stats_mut().incr_document_sync();
        Ok(())
    }

    #[inline(never)]
    pub(super) fn finish_update_id_conflict_recovery<P: StepPorts>(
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
            .filter(|(id, _, _)| queued_ids.contains(id.as_str()))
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

    pub(super) fn step_drain_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<super::step_doc_pull::DrainPullPagesStep>,
        after: super::step_doc::PullFinishAction,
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
                self.doc_projection = Some(updated_proj);
                match after {
                    PullFinishAction::ContinuePass => {
                        self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        Ok(None)
                    }
                    PullFinishAction::FinalizeSync => {
                        self.finalize_sync(deps)?;
                        Ok(Some(SyncStepProgress::Done(())))
                    }
                    PullFinishAction::RecordPeerRefusalAndFail(kind) => {
                        let msg = match kind {
                            PeerRefusalKind::PeerOwned => format!(
                                "Document peer is owned by another user (409 document_sync_peer_owned) for {}",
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
                }
            }
            Err(err) if is_authoritative_doc_not_found(&err) => {
                self.enter_purge_recovery();
                Ok(None)
            }
            Err(err) => {
                self.doc_projection = Some(sub.doc_projection);
                Err(err)
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use serde_json::json;
    use tearleads_client::repos::documents::{
        DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
    };
    use tearleads_client::repos::history::{
        DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    };
    use tearleads_client::schema::ensure_full_database_schema;
    use tearleads_core::canonical::StringMap;
    use tearleads_core::pqc::ml_dsa87_keygen;
    use tearleads_sqlite::NativeSqliteConnection;
    use zeroize::Zeroizing;

    use crate::blobs::PureRustBulkCrypto;
    use crate::sync::executor::DefaultSyncLaneExecutor;
    use crate::sync::mutations::author::ContainerMutationAuthor;
    use crate::sync::mutations::wraps::CallerUnwrapKeys;
    use crate::sync::projections_citations::HeldProjectionCitations;
    use crate::sync::step_doc::DocumentSyncStepMachine;
    use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
    use crate::test_support::TestRng;

    const NOW_ISO: &str = "2026-12-16T00:00:00.000Z";

    fn run_finalize_case(pull_only: bool, with_queued_update: bool) -> DocumentSyncFailure {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
        let initial_failure = DocumentSyncFailure::Failed {
            code: Some("peer_refusal".to_owned()),
            message: "queued edit refused".to_owned(),
            attempted_at: NOW_ISO.to_owned(),
        };
        let _ = upsert_document(
            &mut db,
            &DocumentRecord {
                app_kind: "notes".to_owned(),
                local_id: "loc-1".to_owned(),
                document_id: Some("doc-1".to_owned()),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: None,
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: String::new(),
                restored_from_backup: false,
                sync_failure: initial_failure,
                updated_at: NOW_ISO.to_owned(),
            },
        )
        .unwrap();
        if with_queued_update {
            append_history_updates(
                &mut db,
                &[DocumentHistoryUpdate {
                    id: "local:upd-1".to_owned(),
                    app_kind: "notes".to_owned(),
                    local_id: "loc-1".to_owned(),
                    update_data: "AAAA".to_owned(),
                    created_at: NOW_ISO.to_owned(),
                    state: HistoryUpdateState::QueuedLocal {
                        update_id: "upd-1".to_owned(),
                        partial: None,
                        rekey_count: 0,
                    },
                }],
            )
            .unwrap();
        }
        let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
        let author = ContainerMutationAuthor {
            organization_id: "org-1".to_owned(),
            signer_user_id: "u-1".to_owned(),
            signer_device_id: "dev-1".to_owned(),
            signer_public_key: pk,
            signer_secret_key: Zeroizing::new(sk),
        };
        let caller_keys = CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: StringMap::new(),
            group_secret_keys_by_epoch_id: StringMap::new(),
        };
        let mut exec = DefaultSyncLaneExecutor::new(author, caller_keys, "notes", 7);
        let mut held = HeldProjectionCitations::default();
        let mut rng = TestRng(9);
        let env = StepHttpEnv {
            api_origin: "https://api.example",
            bearer_token: Some("tok"),
            now_ms: 1_775_520_000_000,
            now_iso: NOW_ISO,
        };
        let mut machine =
            DocumentSyncStepMachine::new("notes", "loc-1", "doc-1").with_pull_only(pull_only);
        machine.doc_projection = Some(json!({
            "documentId": "doc-1",
            "organizationId": "org-1",
            "contentKeyBundle": { "contentKeyEpoch": 1 },
            "documentManifest": { "state": { "epoch": 1 } },
        }));
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut db,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            blob_store: None,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        machine.finalize_sync(&mut deps).unwrap();
        get_document(&mut db, "notes", "loc-1")
            .unwrap()
            .unwrap()
            .sync_failure
    }

    #[test]
    fn finalize_sync_keeps_failure_only_when_pull_only_has_queued_updates() {
        assert!(matches!(
            run_finalize_case(true, true),
            DocumentSyncFailure::Failed { ref code, .. } if code.as_deref() == Some("peer_refusal")
        ));
        assert_eq!(run_finalize_case(true, false), DocumentSyncFailure::None);
        assert_eq!(run_finalize_case(false, true), DocumentSyncFailure::None);
    }
}
