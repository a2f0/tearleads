//! Explicit resumable step-phase state machine for `DocumentSync`
//! ([`DocumentSyncStepMachine`]) shared across blocking `DefaultSyncLaneExecutor`,
//! `tearleads-engine-wasm`, and `tearleads-native`.
//!
//! Each HTTP boundary pauses cleanly with [`SyncStepProgress::NeedHttp`] without
//! ever replaying SQLite savepoints or CSPRNG nonces.

use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::history::{DocumentHistoryUpdate, has_queued_history_updates};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_purge::{RecoverDocumentPurgeStep, is_authoritative_doc_not_found};
use super::step_doc_push::{
    PendingPushMeta, PushLoopBudget, StaleHealDekFetchState, build_stale_heal_push_request,
};
use super::step_doc_refused::WriteAccessCheck;
use crate::sync::SyncError;
use crate::sync::documents::document_push::SentUpdateMeta;
use crate::sync::documents::document_stale_heal_parse::parse_inline_dek_history;
use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, try_recover_inline_dek_history,
};
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::documents::peer_rebase::PeerRefusalKind;
use crate::sync::held_placements::VerifiedDocumentHeadRef as HeadRef;
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::placements::held_placements::cached_head_for_sync;
use crate::sync::runner::executor_doc_adopt_move::is_superseded_doc_row;
use crate::sync::runner::executor_workflows::DocumentSyncPassOutcome;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::step_key_logs::{HydrateContainerKeksStep, KeyLogFetchStep, KeyLogKind};
use crate::sync::transport::false_deletions::DoubtfulDeletionState;

#[derive(Debug)]
pub(in crate::sync) enum PullFinishAction {
    ContinuePass,
    FinalizeSync,
    ReconcileLostOwnOps,
    RecordPeerRefusalAndFail(PeerRefusalKind),
    SettleOrRekeyConflict {
        sent_meta: Vec<SentUpdateMeta>,
        total_queued: usize,
    },
    /// The user may no longer send the queued edits.
    KeepRefusedEdits,
    /// The edits could not be sent for this reason, which held up nothing else.
    Fail(Box<SyncError>),
    /// The stored name did not open for this reason.
    ReplaceDamagedName(Box<SyncError>),
    /// Check whether an adopted seeded document already has the matching
    /// `seedTag` on the server before pushing duplicate local seed updates.
    ReconcileAdoptedSeed {
        expected_seed_tag: String,
    },
}

#[derive(Debug)]
pub(in crate::sync) enum ProjectionRefreshKind {
    StateStale,
    EpochAhead {
        old_epoch: u32,
    },
    CommitmentMismatch {
        old_epoch: u32,
        old_commitment: String,
        original_error: Box<SyncError>,
    },
    ConflictThenPull,
    After409DescendantRepair,
}

pub(in crate::sync) struct HydratePushKeksState {
    pub(in crate::sync) base_frontier: DocumentPullFrontier,
    pub(in crate::sync) sent_cursor: Option<String>,
    pub(in crate::sync) queued: Vec<DocumentHistoryUpdate>,
    pub(in crate::sync) after_409_repair: bool,
    pub(in crate::sync) sub: Box<HydrateContainerKeksStep>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum PassEntry {
    Fresh,
    AfterRepair,
    After409Repair,
}

pub(in crate::sync) enum DocSyncPhase {
    Init,
    FetchInitialProjection(Box<FetchVerifiedProjectionStep>),
    StartPass(PassEntry),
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
    CheckWriteAccess(Box<WriteAccessCheck>),
    RefreshProjection {
        kind: ProjectionRefreshKind,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    DrainPull {
        sub: Box<DrainPullPagesStep>,
        after: PullFinishAction,
    },
    RecoverPurge(Box<RecoverDocumentPurgeStep>),
    Done,
}

/// Resumable step-phase state machine for one `DocumentSync` lane pass.
pub struct DocumentSyncStepMachine {
    pub(in crate::sync) app_kind: String,
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) warmed_users: StringSet,
    pub(in crate::sync) doc_projection: Option<Value>,
    extra_prefetch_doc_ids: Vec<String>,
    extra_prefetch_meta_containers: Vec<(String, String)>,
    pub(in crate::sync) extra_pull_targets: Vec<(String, String, String)>,
    pub(in crate::sync) outgoing: OutgoingWrites,
    pub(in crate::sync) doubtful_deletions: DoubtfulDeletionState,
    pub(in crate::sync) pass_outcome: DocumentSyncPassOutcome,
    pub(in crate::sync) pass_count: u32,
    pub(in crate::sync) pulled_updates: bool,
    pub(in crate::sync) pulled_multiple_pages: bool,
    pub(in crate::sync) budget: PushLoopBudget,
    pub(in crate::sync) phase: DocSyncPhase,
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
            warmed_users: StringSet::new(),
            doc_projection: None,
            extra_prefetch_doc_ids: Vec::new(),
            extra_prefetch_meta_containers: Vec::new(),
            extra_pull_targets: Vec::new(),
            outgoing: OutgoingWrites::Send,
            doubtful_deletions: DoubtfulDeletionState::default(),
            pass_outcome: DocumentSyncPassOutcome::Synced,
            pass_count: 0,
            pulled_updates: false,
            pulled_multiple_pages: false,
            budget: PushLoopBudget::default(),
            phase: DocSyncPhase::Init,
        }
    }

    /// Returns `true` when this pass recorded a `document.content_key_rewind` incident.
    #[must_use]
    pub const fn recorded_content_key_rewind(&self) -> bool {
        self.budget.rewind_audit.has_recorded_rewind()
    }

    /// Returns `true` when this pass completed a pull drain (even if it ended
    /// by returning a deferred refusal/error after pulling newer remote text).
    #[must_use]
    pub const fn pulled_updates(&self) -> bool {
        self.pulled_updates
    }

    /// Returns `true` when any pull during this sync pass spanned multiple pages.
    #[must_use]
    pub const fn pulled_multiple_pages(&self) -> bool {
        self.pulled_multiple_pages
    }

    /// Whether this pass left edits behind that wait for a move or for the user.
    #[must_use]
    pub const fn is_held(&self) -> bool {
        self.outgoing.is_held()
    }

    /// Returns the document's `app_kind` (`"documents"` or `"container-metadata"`).
    #[must_use]
    pub fn app_kind(&self) -> &str {
        &self.app_kind
    }

    /// Attaches additional queued document IDs to prefetch alongside this
    /// document in a single batched `POST /documents/writer-projections/query`.
    #[must_use]
    pub fn with_prefetch_doc_ids(mut self, extra_ids: Vec<String>) -> Self {
        self.extra_prefetch_doc_ids = extra_ids;
        self
    }

    /// Attaches additional queued `(container_id, metadata_document_id)` pairs
    /// to prefetch alongside this container metadata sync in a single batched
    /// `POST /containers/writer-projections/query` (`includeMetadataDocument: true`).
    #[must_use]
    pub fn with_prefetch_meta_containers(mut self, extra_pairs: Vec<(String, String)>) -> Self {
        self.extra_prefetch_meta_containers = extra_pairs;
        self
    }

    /// Attaches additional queued `(app_kind, local_id, document_id)` targets
    /// eligible for read-only batched pulls (`POST /documents/pulls/query`).
    #[must_use]
    pub fn with_prefetch_pull_targets(mut self, targets: Vec<(String, String, String)>) -> Self {
        self.extra_pull_targets = targets;
        self
    }

    /// Configures read-only pull mode: skips pushing queued local edits,
    /// ancestor KEK repairs, and stale-bundle rekeys so read/backup commands
    /// never mutate remote state or abort on unpushable local edits.
    #[must_use]
    pub const fn with_pull_only(mut self, pull_only: bool) -> Self {
        self.outgoing = OutgoingWrites::read_only(pull_only);
        self
    }

    /// Returns the closed outcome of this completed sync pass.
    #[must_use]
    pub const fn pass_outcome(&self) -> DocumentSyncPassOutcome {
        self.pass_outcome
    }

    /// Advances the machine until the next HTTP boundary, completion, or error.
    pub(in crate::sync) fn step_phases<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, DocSyncPhase::Done) {
                DocSyncPhase::Init => self.step_init(deps)?,
                DocSyncPhase::FetchInitialProjection(mut sub) => {
                    match sub.step(deps, incoming.take(), &mut self.warmed_users) {
                        Ok(SyncStepProgress::NeedHttp(req)) => {
                            self.phase = DocSyncPhase::FetchInitialProjection(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        Ok(SyncStepProgress::Done(proj)) => {
                            self.doc_projection = Some(proj);
                            self.budget.rewind_audit.note_live_projection();
                            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                        }
                        Err(err) if is_authoritative_doc_not_found(&err) => {
                            self.enter_purge_recovery();
                        }
                        Err(err) => return Err(err),
                    }
                }
                DocSyncPhase::StartPass(entry) => {
                    if let Some(req) = self.enter_push_or_pull_pass(deps, entry)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DocSyncPhase::RepairAncestors {
                    after_409_repair,
                    sub,
                } => {
                    if let Some(req) =
                        self.step_repair_ancestors(deps, after_409_repair, sub, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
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
                    self.handle_push_response(deps, *meta, incoming.take())?;
                }
                DocSyncPhase::CheckWriteAccess(check) => {
                    if let Some(req) = self.step_check_write_access(deps, check, incoming.take())? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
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
                DocSyncPhase::RecoverPurge(sub) => {
                    return self.step_recover_purge(deps, sub, incoming.take());
                }
                DocSyncPhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    fn step_init<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        if get_document_purge_checkpoint(deps.storage, &self.document_id)?.is_some() {
            let orgs = self
                .doubtful_deletions
                .resolve(deps.storage, &self.document_id)?;
            if !orgs.is_empty() {
                self.doubtful_deletions.checked = true;
                let step = Box::new(self.purge_recovery().checking(orgs));
                self.phase = DocSyncPhase::RecoverPurge(step);
                return Ok(());
            }
            return Err(SyncError::Protocol(format!(
                "refusing document sync for terminally purged document {}",
                self.document_id
            )));
        }
        if is_superseded_doc_row(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
        )? {
            return Ok(());
        }
        let has_queued_local = self.outgoing != OutgoingWrites::ReadOnly
            && has_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?;
        let mut held = deps
            .exec
            .take_prefetched_doc_projection(deps.storage, &self.document_id)?;
        let from_prefetch = held.is_some();
        if held.is_none() && has_queued_local {
            held = cached_head_for_sync(deps.exec, deps.storage, &self.document_id)?;
        }
        if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
            held = crate::sync::crawl::containers::container_roles::accept_held_name_for_step(
                deps,
                held,
                &self.local_id,
                &self.document_id,
            )?;
        }
        if let Some(ref proj) = held
            && self.should_drop_held_projection(
                deps,
                has_queued_local,
                from_prefetch,
                HeadRef::from_verified(proj),
            )?
        {
            held = None;
        }
        if let Some(proj) = held {
            self.doc_projection = Some(proj);
            if from_prefetch {
                self.budget.rewind_audit.note_live_projection();
            }
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
        } else {
            let step = if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
                FetchVerifiedProjectionStep::container_metadata_batch(
                    self.local_id.clone(),
                    self.document_id.clone(),
                    std::mem::take(&mut self.extra_prefetch_meta_containers),
                )
            } else {
                FetchVerifiedProjectionStep::document_batch(
                    self.document_id.clone(),
                    std::mem::take(&mut self.extra_prefetch_doc_ids),
                )
            };
            self.phase = DocSyncPhase::FetchInitialProjection(Box::new(step));
        }
        Ok(())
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
                    crate::sync::mutations::DocumentProjectionWire::from_wire(&proj),
                    deps.exec.caller_keys(),
                    deps.exec.known_container_keks(),
                )?;
                let stale_bundle = proj.get("contentKeyBundle").ok_or_else(|| {
                    SyncError::protocol("doc projection missing contentKeyBundle")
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
                        parse_inline_dek_history(stale_bundle),
                        prior_dek,
                    )?
                {
                    let target = self.push_target(HeadRef::from_verified(&proj));
                    let (req, meta) =
                        build_stale_heal_push_request(deps, &target, *state, &inline)?;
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

    pub(in crate::sync) fn enter_purge_recovery(&mut self) {
        self.phase = DocSyncPhase::RecoverPurge(Box::new(self.purge_recovery()));
    }

    fn purge_recovery(&self) -> RecoverDocumentPurgeStep {
        let (app_kind, local_id) = (self.app_kind.clone(), self.local_id.clone());
        RecoverDocumentPurgeStep::new(app_kind, local_id, self.document_id.clone())
    }

    pub(in crate::sync) fn current_projection(&self) -> Result<&Value, SyncError> {
        self.doc_projection
            .as_ref()
            .ok_or_else(|| SyncError::protocol("document sync missing verified projection"))
    }
}
