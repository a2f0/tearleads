//! Stale-heal DEK log settlement, projection refresh transitions, and final
//! post-sync tail compaction for [`super::step_doc::DocumentSyncStepMachine`].

use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};

use super::SyncError;
use super::document_stale_heal_support::recover_prior_document_deks_from_log;
use super::document_write::random_uuid_v4;
use super::executor_doc_purge::{read_bundle_epoch, sync_document_access_metadata};
use super::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, ProjectionRefreshKind, PullFinishAction,
};
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_push::{StaleHealDekFetchState, build_stale_heal_push_request};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::KeyLogFetchStep;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::tail_settlement::compact_deferred_tail_cas;

impl DocumentSyncStepMachine {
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
        match sub.step(deps, incoming, &mut self.warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::RefreshProjection { kind, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(refreshed) => {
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
        deps.exec
            .insert_verified_doc_projection(self.document_id.clone(), proj.clone());
        deps.exec.stats_mut().incr_document_sync();
        Ok(())
    }
}
