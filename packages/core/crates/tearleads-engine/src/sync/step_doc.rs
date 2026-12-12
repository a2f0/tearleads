//! Explicit resumable step-phase state machine for `DocumentSync`
//! ([`DocumentSyncStepMachine`]) shared across blocking `DefaultSyncLaneExecutor`,
//! `tearleads-engine-wasm`, and `tearleads-native`.
//!
//! Each HTTP boundary pauses cleanly with [`SyncStepProgress::NeedHttp`] without
//! ever replaying SQLite savepoints or CSPRNG nonces.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::history::DocumentHistoryUpdate;

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::document_stale_heal_support::{
    collect_document_container_keks, recover_prior_document_deks_from_log,
    try_recover_inline_dek_history,
};
use super::document_sync_wire::DocumentPullFrontier;
use super::executor_doc_purge::{read_bundle_epoch, record_sync_failure};
use super::peer_rebase::PeerRefusalKind;
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_push::{
    PendingPushMeta, StaleHealDekFetchState, build_current_dek_push_request,
    build_stale_heal_push_request,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response};
use super::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::RepairDocumentAncestorsStep;

#[derive(Default, Debug)]
pub(super) struct PushLoopBudget {
    pub(super) rekey_passes: u32,
    pub(super) stale_retries: u32,
    pub(super) epoch_ahead_retried: bool,
    pub(super) rebase_retries: u32,
    pub(super) conflict_retries: u32,
}

#[derive(Debug, Clone, Copy)]
pub(super) enum PullFinishAction {
    ContinuePass,
    FinalizeSync,
    RecordPeerRefusalAndFail(PeerRefusalKind),
}

#[derive(Debug, Clone, Copy)]
pub(super) enum ProjectionRefreshKind {
    StateStale,
    EpochAhead { old_epoch: u32 },
    ConflictThenPull,
    After409DescendantRepair,
}

pub(super) struct HydratePushKeksState {
    pub(super) base_frontier: DocumentPullFrontier,
    pub(super) sent_cursor: Option<String>,
    pub(super) queued: Vec<DocumentHistoryUpdate>,
    pub(super) after_409_repair: bool,
    pub(super) sub: Box<HydrateContainerKeksStep>,
}

pub(super) enum DocSyncPhase {
    Init,
    FetchInitialProjection(Box<FetchVerifiedProjectionStep>),
    StartPass {
        after_409_repair: bool,
    },
    RepairAncestors {
        after_409_repair: bool,
        sub: Box<RepairDocumentAncestorsStep>,
    },
    HydratePushKeks(Box<HydratePushKeksState>),
    HydrateStaleHealKeks {
        state: Box<StaleHealDekFetchState>,
        sub: Box<HydrateContainerKeksStep>,
    },
    FetchStaleHealDekLog {
        state: Box<StaleHealDekFetchState>,
        sub: Box<KeyLogFetchStep>,
    },
    AwaitPushResponse(Box<PendingPushMeta>),
    RefreshProjection {
        kind: ProjectionRefreshKind,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    DrainPull {
        sub: Box<DrainPullPagesStep>,
        after: PullFinishAction,
    },
    Done,
}

/// Resumable step-phase state machine for one `DocumentSync` lane pass.
pub struct DocumentSyncStepMachine {
    pub(super) app_kind: String,
    pub(super) local_id: String,
    pub(super) document_id: String,
    warmed_users: BTreeSet<String>,
    pub(super) doc_projection: Option<Value>,
    pub(super) pass_count: u32,
    pub(super) budget: PushLoopBudget,
    pub(super) phase: DocSyncPhase,
}

impl fmt::Debug for DocumentSyncStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentSyncStepMachine")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("pass_count", &self.pass_count)
            .finish_non_exhaustive()
    }
}

impl DocumentSyncStepMachine {
    /// Creates a new resumable `DocumentSync` step machine for `(app_kind, local_id, document_id)`.
    #[must_use]
    pub fn new(
        app_kind: impl Into<String>,
        local_id: impl Into<String>,
        document_id: impl Into<String>,
    ) -> Self {
        Self {
            app_kind: app_kind.into(),
            local_id: local_id.into(),
            document_id: document_id.into(),
            warmed_users: BTreeSet::new(),
            doc_projection: None,
            pass_count: 0,
            budget: PushLoopBudget::default(),
            phase: DocSyncPhase::Init,
        }
    }

    /// Advances the machine until the next HTTP boundary or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, verification failure, HTTP error,
    /// crypto failure, or SQLite error.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, DocSyncPhase::Done) {
                DocSyncPhase::Init => {
                    if get_document_purge_checkpoint(deps.storage, &self.document_id)?.is_some() {
                        return Err(SyncError::Protocol(format!(
                            "refusing document sync for terminally purged document {}",
                            self.document_id
                        )));
                    }
                    self.phase = DocSyncPhase::FetchInitialProjection(Box::new(
                        FetchVerifiedProjectionStep::document(self.document_id.clone()),
                    ));
                }
                DocSyncPhase::FetchInitialProjection(mut sub) => {
                    match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = DocSyncPhase::FetchInitialProjection(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(proj) => {
                            self.doc_projection = Some(proj);
                            self.phase = DocSyncPhase::StartPass {
                                after_409_repair: false,
                            };
                        }
                    }
                }
                DocSyncPhase::StartPass { after_409_repair } => {
                    if let Some(req) = self.enter_push_or_pull_pass(deps, after_409_repair)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::RepairAncestors {
                    after_409_repair,
                    mut sub,
                } => match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = DocSyncPhase::RepairAncestors {
                            after_409_repair,
                            sub,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(refreshed) => {
                        self.doc_projection = Some(refreshed);
                        self.phase = DocSyncPhase::StartPass { after_409_repair };
                    }
                },
                DocSyncPhase::HydratePushKeks(state) => {
                    if let Some(req) = self.step_hydrate_push_keks(deps, state, incoming.take())? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::HydrateStaleHealKeks { state, sub } => {
                    if let Some(req) =
                        self.step_hydrate_stale_heal_keks(deps, state, sub, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::FetchStaleHealDekLog { state, sub } => {
                    if let Some(req) =
                        self.step_fetch_stale_heal_dek_log(deps, state, sub, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::AwaitPushResponse(meta) => {
                    let raw = require_incoming_response(incoming.take(), "doc_push_response")?;
                    self.handle_push_response(deps, *meta, raw)?;
                }
                DocSyncPhase::RefreshProjection { kind, sub } => {
                    if let Some(req) =
                        self.step_refresh_projection(deps, kind, sub, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::DrainPull { sub, after } => {
                    if let Some(progress) =
                        self.step_drain_pull(deps, sub, after, incoming.take())?
                    {
                        return Ok(progress);
                    }
                }
                DocSyncPhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    fn step_hydrate_push_keks<P: StepPorts>(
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

    fn step_hydrate_stale_heal_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<StaleHealDekFetchState>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::HydrateStaleHealKeks { state, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => {
                let proj = self.current_projection()?.clone();
                state.collected_keks = collect_document_container_keks(
                    deps.crypto,
                    &proj,
                    deps.exec.caller_keys(),
                    deps.exec.known_container_keks(),
                )?;
                let stale_bundle = proj.get("contentKeyBundle").ok_or_else(|| {
                    SyncError::Protocol("doc projection missing contentKeyBundle".to_owned())
                })?;
                state.direct_prior = unwrap_document_dek_from_targets(
                    &self.document_id,
                    state.stale_epoch,
                    &state.stale_commitment,
                    stale_bundle.get("targets").and_then(Value::as_array),
                    &state.collected_keks,
                )?;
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
                        *state,
                        &inline,
                    )?;
                    self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
                    return Ok(Some(req));
                }
                let fetch = KeyLogFetchStep::new(
                    KeyLogKind::DocumentDek,
                    self.document_id.clone(),
                    None,
                    Some(state.stale_epoch),
                )?;
                self.phase = DocSyncPhase::FetchStaleHealDekLog {
                    state,
                    sub: Box::new(fetch),
                };
                Ok(None)
            }
        }
    }

    fn step_fetch_stale_heal_dek_log<P: StepPorts>(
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
                    SyncError::Protocol("doc projection missing contentKeyBundle".to_owned())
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

    fn step_refresh_projection<P: StepPorts>(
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
                        self.phase = DocSyncPhase::StartPass {
                            after_409_repair: false,
                        };
                    }
                    ProjectionRefreshKind::EpochAhead { old_epoch } => {
                        if read_bundle_epoch(&refreshed)? < old_epoch {
                            self.doc_projection = Some(refreshed);
                            self.phase = DocSyncPhase::StartPass {
                                after_409_repair: false,
                            };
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

    fn step_drain_pull<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<DrainPullPagesStep>,
        after: PullFinishAction,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::DrainPull { sub, after };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            SyncStepProgress::Done(updated_proj) => {
                self.doc_projection = Some(updated_proj);
                match after {
                    PullFinishAction::ContinuePass => {
                        self.phase = DocSyncPhase::StartPass {
                            after_409_repair: false,
                        };
                        Ok(None)
                    }
                    PullFinishAction::FinalizeSync => {
                        self.finalize_sync(deps)?;
                        Ok(Some(SyncStepProgress::Done(())))
                    }
                    PullFinishAction::RecordPeerRefusalAndFail(kind) => {
                        let msg = format!(
                            "document {} peer refusal ({kind:?}) unresolved; queued edits remain unsent",
                            self.document_id
                        );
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
                }
            }
        }
    }

    pub(super) fn current_projection(&self) -> Result<&Value, SyncError> {
        self.doc_projection.as_ref().ok_or_else(|| {
            SyncError::Protocol("document sync missing verified projection".to_owned())
        })
    }
}
