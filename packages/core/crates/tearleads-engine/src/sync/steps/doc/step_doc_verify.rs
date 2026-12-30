//! Signed-history verification machine delegating pull/DEK/peer-warmup
//! orchestration to [`crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep`] and
//! backfilling `document_verified_attribution` when verification matches.

use std::fmt;
use tearleads_core::canonical::StringSet;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::document_runtime::LoroWindowKind;
use tearleads_client::repos::verdicts::{DocumentVoidStage, list_recorded_import_voids};

use crate::crdt::export_full_history_snapshot;
use crate::editing::CreditedHistoryUpdate;

use crate::sync::SyncError;
use crate::sync::documents::document_loro_isolation::{
    claim_foreign_loro_windows_for_exec, close_loro_window, open_loro_window,
    read_isolating_page_limit,
};
use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_pull_judge::{
    DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES, JudgePageContext, judge_pulled_updates_on_scratch,
};
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::proj::projections_logs::RecoveredDocumentDeks;
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;
use crate::sync::runner::executor_doc_purge::{pull_frontier_expectations, read_bundle_epoch};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_pull_dek::{PullPageContext, PulledDocScope};
pub(in crate::sync) use crate::sync::steps::doc::step_doc_verify_report::VerifyStopReason;
use crate::sync::steps::doc::step_doc_verify_report::{
    VerifyHistoryReportInput, append_credited_page_updates, build_verify_history_report,
    local_author_from_mutation_author,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::vouched_users::VouchedUsers;

/// Maximum retained updates streamed by `verifyHistory` before stopping with
/// `reason: "too_large"` (lifted past the legacy 64-page ceiling).
pub const DEFAULT_MAX_VERIFY_HISTORY_UPDATES: usize = 20_000;

/// Maximum consecutive empty pages with `hasMore: true` and distinct cursors
/// tolerated during raw history verification before stopping as `unsettled`.
pub(in crate::sync) const MAX_CONSECUTIVE_EMPTY_VERIFY_PAGES: u32 = 256;

pub(in crate::sync) struct VerifyScratchState {
    pub(in crate::sync) signed: LoroDoc,
    /// Why the read stopped early, if it did not reach the end of the stream.
    pub(in crate::sync) stop_reason: Option<VerifyStopReason>,
    /// Maximum updates streamed before terminating with `too_large`.
    pub(in crate::sync) max_updates: usize,
    /// How many bytes the rebuilds of one page may take. `None` is the usual limit.
    pub(in crate::sync) rebuild_budget_bytes: Option<usize>,
    /// The cursor that the page was asked for with.
    pub(in crate::sync) page_cursor: Option<String>,
    /// Distinct pagination cursors already advanced to (detects repeated-cursor loops).
    seen_cursors: StringSet,
    /// Consecutive empty pages returned with `hasMore: true`.
    empty_page_streak: u32,
    /// The updates that are judged, of pages of which others were put off.
    judged_ids: StringSet,
    /// Vouched newcomers carried across pages of this verification pass.
    pub(in crate::sync) held: HeldPeople,
    pub(in crate::sync) credited: Vec<CreditedHistoryUpdate>,
    served_update_count: usize,
    void_update_count: usize,
}

impl Default for VerifyScratchState {
    fn default() -> Self {
        Self {
            signed: LoroDoc::new(),
            stop_reason: None,
            max_updates: DEFAULT_MAX_VERIFY_HISTORY_UPDATES,
            rebuild_budget_bytes: None,
            page_cursor: None,
            seen_cursors: StringSet::new(),
            empty_page_streak: 0,
            judged_ids: StringSet::new(),
            held: HeldPeople::default(),
            credited: Vec::new(),
            served_update_count: 0,
            void_update_count: 0,
        }
    }
}

impl VerifyScratchState {
    /// Returns `true` when verification stopped before reaching the end of the history.
    pub(in crate::sync) const fn is_incomplete(&self) -> bool {
        self.stop_reason.is_some()
    }

    /// Forgets what was read, for a read that starts again at the first page.
    pub(in crate::sync) fn restart(&mut self) {
        *self = Self {
            rebuild_budget_bytes: self.rebuild_budget_bytes,
            max_updates: self.max_updates,
            ..Self::default()
        };
    }
}

pub(in crate::sync) fn build_raw_pull_frontier(
    document_id: &str,
    doc_projection: &Value,
) -> Result<DocumentPullFrontier, SyncError> {
    let (expected_ls, expected_th) = pull_frontier_expectations(doc_projection)?;
    Ok(DocumentPullFrontier {
        document_id: document_id.to_owned(),
        content_key_epoch: read_bundle_epoch(doc_projection)?,
        expected_link_set_manifest_hash: expected_ls,
        expected_target_hash: expected_th,
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    })
}

struct OpenedVerifyHistoryWindow {
    known_final_runtime_voids: tearleads_core::canonical::StringMap<DocumentVoidStage>,
    window: Option<(
        crate::sync::documents::document_loro_isolation::OwnedLoroWindowScope,
        bool,
    )>,
}

fn open_verify_history_window<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    updates: &[crate::sync::documents::document_sync_wire::DocumentSyncUpdateWire],
) -> Result<OpenedVerifyHistoryWindow, SyncError> {
    let known_final_runtime_voids = tearleads_core::canonical::StringMap::from_pairs(
        list_recorded_import_voids(
            deps.storage,
            doc.app_kind,
            doc.local_id,
            DOCUMENT_VERDICT_JUDGE,
        )?
        .into_iter()
        .filter(|v| v.stage == DocumentVoidStage::LoroRuntime && v.is_final())
        .map(|v| (v.update_id, v.stage)),
    );
    let page_update_ids: Vec<String> = updates
        .iter()
        .filter(|u| !known_final_runtime_voids.contains_key(u.id.as_str()))
        .map(|u| u.id.clone())
        .collect();
    let window = match deps.exec.begin_loro_history_window(deps.env.now_ms) {
        Some(scope) => match open_loro_window(
            deps.storage,
            doc.app_kind,
            doc.local_id,
            doc.document_id,
            scope.as_ref(),
            LoroWindowKind::History,
            &page_update_ids,
            DOCUMENT_VERDICT_JUDGE,
            deps.env.now_iso,
        ) {
            Ok(written) => Some((scope, written)),
            Err(err) => {
                deps.exec.end_loro_window();
                return Err(err.into());
            }
        },
        None => None,
    };
    Ok(OpenedVerifyHistoryWindow {
        known_final_runtime_voids,
        window,
    })
}

/// Judges a page, and returns what to ask for next.
///
/// If some updates were put off, that is the same page once more. The others are not judged again,
/// so that the rest gets a limit of its own, still in the order of the server. Without that order,
/// a later update could take the place of one that was put off.
pub(in crate::sync) fn verify_pulled_page_and_next_frontier<P: StepPorts>(
    state: &mut VerifyScratchState,
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    mut page: PullPageContext,
    recovered_deks: &RecoveredDocumentDeks,
) -> Result<Option<(DocumentPullFrontier, DocumentPullFrontier, u32)>, SyncError> {
    let organization_id = extract_doc_org_id(doc.doc_projection)?;
    let _ = VouchedUsers::compared_for_document(
        doc.doc_projection,
        &organization_id,
        &page.held,
        deps.exec.group_policies(),
    )?;
    state.held.extend(std::mem::take(&mut page.held));
    if usize::try_from(page.response.pull_page.through_update_count)
        .is_ok_and(|total| total > state.max_updates)
    {
        state.stop_reason = Some(VerifyStopReason::TooLarge);
        return Ok(None);
    }
    page.response
        .updates
        .retain(|update| !state.judged_ids.contains(&update.id));
    let auths = build_document_write_authorizations_for_updates(
        doc.doc_projection,
        &page.response.content_key_bundles,
        &page.response.updates,
        deps.exec.group_policies(),
    )?;
    let base_snapshot = export_full_history_snapshot(&state.signed)?;
    let OpenedVerifyHistoryWindow {
        known_final_runtime_voids,
        window,
    } = open_verify_history_window(deps, doc, &page.response.updates)?;
    let writer_public_keys = state
        .held
        .effective_signers_for_org(deps.exec, Some(&organization_id));
    let judged_res = judge_pulled_updates_on_scratch(
        deps.crypto,
        &page.response.updates,
        &JudgePageContext {
            document_id: doc.document_id,
            organization_id: &organization_id,
            own_peer_id: 1,
            own_held_counter: 0,
            base_snapshot: &base_snapshot,
            deks: recovered_deks,
            writer_public_keys: &writer_public_keys,
            document_authorizations: &auths,
            known_final_voids: &known_final_runtime_voids,
            rebuild_budget_bytes: state
                .rebuild_budget_bytes
                .unwrap_or(DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES),
        },
    );
    drop(writer_public_keys);
    if let Some((scope, opened)) = window {
        if opened {
            let _ = close_loro_window(deps.storage, doc.app_kind, doc.local_id, scope.as_ref());
        }
        deps.exec.end_loro_window();
    }
    let judged = judged_res?;
    state.signed = judged.scratch;
    let judged_count = page.response.updates.len() - judged.deferred_ids.len();
    state.served_update_count = state.served_update_count.saturating_add(judged_count);
    state.void_update_count = state.void_update_count.saturating_add(judged.voids.len());
    if state.served_update_count > state.max_updates {
        state.stop_reason = Some(VerifyStopReason::TooLarge);
        return Ok(None);
    }
    append_credited_page_updates(&mut state.credited, &judged.accepted);
    Ok(advance_verify_cursor_after_page(
        state,
        page,
        &judged.deferred_ids,
        judged_count,
    ))
}

pub(in crate::sync) fn advance_verify_cursor_after_page(
    state: &mut VerifyScratchState,
    page: PullPageContext,
    deferred_ids: &[String],
    judged_count: usize,
) -> Option<(DocumentPullFrontier, DocumentPullFrontier, u32)> {
    if deferred_ids.is_empty() {
        let Some(next_cursor) = page.response.pull_page.next_cursor else {
            state.page_cursor = None;
            return None;
        };
        if !state.seen_cursors.insert(next_cursor.clone()) {
            state.stop_reason = Some(VerifyStopReason::Rejected);
            return None;
        }
        if judged_count == 0 {
            state.empty_page_streak = state.empty_page_streak.saturating_add(1);
            if state.empty_page_streak >= MAX_CONSECUTIVE_EMPTY_VERIFY_PAGES {
                state.stop_reason = Some(VerifyStopReason::Unsettled);
                return None;
            }
        } else {
            state.empty_page_streak = 0;
        }
        state.page_cursor = Some(next_cursor);
    } else {
        if judged_count == 0 {
            state.stop_reason = Some(VerifyStopReason::Unsettled);
            return None;
        }
        // Known final voids can be recorded after a deferred update, so exclude
        // deferred updates by id rather than assuming a prefix split.
        let deferred: StringSet = deferred_ids.iter().map(String::as_str).collect();
        state.judged_ids.extend(
            page.response
                .updates
                .into_iter()
                .filter(|update| !deferred.contains(update.id.as_str()))
                .map(|update| update.id),
        );
    }
    let next_page_count = page.page_count.saturating_add(1);
    let max_pages = state.max_updates.saturating_mul(2).saturating_add(16);
    if usize::try_from(next_page_count).is_ok_and(|pages| pages >= max_pages) {
        state.stop_reason = Some(VerifyStopReason::Unsettled);
        return None;
    }
    let mut next_frontier = page.base_frontier.clone();
    next_frontier.local_version_vector = None;
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor.clone_from(&state.page_cursor);
    Some((page.base_frontier, next_frontier, next_page_count))
}

pub(in crate::sync) enum VerifyPhase {
    FetchProjection(Box<FetchVerifiedProjectionStep>),
    Drain(Box<DrainPullPagesStep>),
    Done,
}

/// Resumable machine draining all signed updates from `localVersionVector: null`
/// and backfilling verified attribution spans on full clean history walks.
pub struct VerifyDocumentHistoryStepMachine {
    app_kind: String,
    local_id: String,
    document_id: String,
    max_updates: usize,
    warmed_users: StringSet,
    pub(in crate::sync) phase: VerifyPhase,
}

impl fmt::Debug for VerifyDocumentHistoryStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifyDocumentHistoryStepMachine")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("max_updates", &self.max_updates)
            .finish_non_exhaustive()
    }
}

impl VerifyDocumentHistoryStepMachine {
    /// Creates a new history verification machine with the default
    /// `20,000`-update bound ([`DEFAULT_MAX_VERIFY_HISTORY_UPDATES`]).
    #[must_use]
    pub fn new(
        app_kind: impl Into<String>,
        local_id: impl Into<String>,
        document_id: impl Into<String>,
    ) -> Self {
        let document_id = document_id.into();
        Self {
            app_kind: app_kind.into(),
            local_id: local_id.into(),
            max_updates: DEFAULT_MAX_VERIFY_HISTORY_UPDATES,
            phase: VerifyPhase::FetchProjection(Box::new(FetchVerifiedProjectionStep::document(
                document_id.clone(),
            ))),
            document_id,
            warmed_users: StringSet::new(),
        }
    }

    /// Overrides the maximum retained update count streamed before returning
    /// `status: "unavailable", reason: "too_large"`.
    #[must_use]
    pub const fn with_max_updates(mut self, max_updates: usize) -> Self {
        self.max_updates = max_updates;
        self
    }

    fn report<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        scratch: &VerifyScratchState,
    ) -> Result<Value, SyncError> {
        let local_author = local_author_from_mutation_author(deps.exec.author());
        build_verify_history_report(
            deps.storage,
            &VerifyHistoryReportInput {
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                document_id: &self.document_id,
                signed: &scratch.signed,
                stop_reason: scratch.stop_reason,
                credited: &scratch.credited,
                local_author: &local_author,
                served_update_count: scratch.served_update_count,
                void_update_count: scratch.void_update_count,
            },
        )
    }

    fn unavailable_if_isolating<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        let _ = claim_foreign_loro_windows_for_exec(
            deps.exec,
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            DOCUMENT_VERDICT_JUDGE,
            deps.env.now_ms,
            deps.env.now_iso,
        )?;
        if read_isolating_page_limit(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
        )?
        .is_none()
        {
            return Ok(None);
        }
        Ok(Some(SyncStepProgress::Done(crate::json_obj! {
            "status": "unavailable",
            "reason": "unsettled",
            "servedUpdateCount": 0,
            "voidUpdateCount": 0,
        })))
    }

    /// Advances verification until the next HTTP request is needed or the drain completes,
    /// returning the JSON result payload.
    ///
    /// # Errors
    /// Returns [`SyncError`] on network, protocol, crypto, or storage failure.
    #[inline(never)]
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, VerifyPhase::Done) {
                VerifyPhase::FetchProjection(mut sub) => {
                    if incoming.is_none()
                        && let Some(done) = self.unavailable_if_isolating(deps)?
                    {
                        return Ok(done);
                    }
                    match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = VerifyPhase::FetchProjection(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(proj) => {
                            if let Some(done) = self.unavailable_if_isolating(deps)? {
                                return Ok(done);
                            }
                            let mut drain = DrainPullPagesStep::verify_raw(
                                self.app_kind.clone(),
                                self.local_id.clone(),
                                self.document_id.clone(),
                                proj,
                            );
                            if let Some(verify) = drain.verify.as_mut() {
                                verify.max_updates = self.max_updates;
                            }
                            self.phase = VerifyPhase::Drain(Box::new(drain));
                        }
                    }
                }
                VerifyPhase::Drain(mut sub) => {
                    match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = VerifyPhase::Drain(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(_) => {
                            let scratch = sub.take_verify_scratch().unwrap_or_default();
                            return self.report(deps, &scratch).map(SyncStepProgress::Done);
                        }
                    }
                }
                VerifyPhase::Done => {
                    return Err(SyncError::protocol(
                        "verify document history machine stepped after completion",
                    ));
                }
            }
        }
    }
}
