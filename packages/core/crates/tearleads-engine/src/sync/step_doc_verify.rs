//! Read-only raw signed-history verification machine delegating pull/DEK/peer-warmup
//! orchestration to [`super::step_doc_pull::DrainPullPagesStep`].

use std::fmt;
use tearleads_core::canonical::StringSet;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::document_runtime::LoroWindowKind;
use tearleads_client::repos::verdicts::{DocumentVoidStage, list_recorded_import_voids};

use crate::crdt::{encode_base64, export_full_history_snapshot};
use crate::editing::{
    CreditedHistoryUpdate, compare_local_and_signed_docs, credit_document_history_updates,
};

use super::SyncError;
use super::document_loro_isolation::{
    claim_foreign_loro_windows_for_exec, close_loro_window, open_loro_window,
    read_isolating_page_limit,
};
use super::document_pull::DOCUMENT_VERDICT_JUDGE;
use super::document_pull_judge::{
    DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES, JudgePageContext, judge_pulled_updates_on_scratch,
};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_sync_wire::DocumentPullFrontier;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_purge::{pull_frontier_expectations, read_bundle_epoch};
use super::held_people::HeldPeople;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_pull_dek::{MAX_PULL_PAGES_PER_SYNC, PullPageContext, PulledDocScope};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::tail_settlement::reconstruct_document_from_storage;
use super::vouched_users::VouchedUsers;

#[derive(Default)]
pub(super) struct VerifyScratchState {
    pub(super) signed: LoroDoc,
    /// Whether the read had to stop early, so that `signed` is only the first part of the history.
    pub(super) is_incomplete: bool,
    /// Whether the latest page repeated the previous `nextCursor` without advancing.
    pub(super) cursor_stalled: bool,
    /// How many bytes the rebuilds of one page may take. `None` is the usual limit.
    pub(super) rebuild_budget_bytes: Option<usize>,
    /// The cursor that the page was asked for with.
    pub(super) page_cursor: Option<String>,
    /// Cursors already followed by multi-pass seed verification (cleared on restart).
    pub(super) seen_cursors: StringSet,
    /// Number of multi-pass seed verification continuations followed since last restart.
    pub(super) continuations: u32,
    /// The updates that are judged, of pages of which others were put off.
    judged_ids: StringSet,
    /// Vouched newcomers carried across pages of this read-only verification pass.
    pub(super) held: HeldPeople,
    credited: Vec<CreditedHistoryUpdate>,
    served_update_count: usize,
    void_update_count: usize,
}

impl VerifyScratchState {
    /// Forgets what was read, for a read that starts again at the first page.
    pub(super) fn restart(&mut self) {
        *self = Self {
            rebuild_budget_bytes: self.rebuild_budget_bytes,
            ..Self::default()
        };
    }
}

pub(super) fn build_raw_pull_frontier(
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
    window: Option<(super::document_loro_isolation::OwnedLoroWindowScope, bool)>,
}

fn open_verify_history_window<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    updates: &[super::document_sync_wire::DocumentSyncUpdateWire],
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
pub(super) fn verify_pulled_page_and_next_frontier<P: StepPorts>(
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
    state.held.extend(page.held);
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
    append_credited_page_updates(
        &mut state.credited,
        &page.response.updates,
        &judged.accepted,
    );

    if judged.deferred_ids.is_empty() {
        let Some(next_cursor) = page.response.pull_page.next_cursor else {
            state.page_cursor = None;
            state.cursor_stalled = false;
            return Ok(None);
        };
        state.cursor_stalled = state.page_cursor.as_deref() == Some(next_cursor.as_str());
        state.page_cursor = Some(next_cursor);
    } else {
        // Known final voids can be recorded after a deferred update, so exclude
        // deferred updates by id rather than assuming a prefix split.
        let deferred: StringSet = judged.deferred_ids.iter().map(String::as_str).collect();
        state.judged_ids.extend(
            page.response
                .updates
                .into_iter()
                .filter(|update| !deferred.contains(update.id.as_str()))
                .map(|update| update.id),
        );
    }
    let next_page_count = page.page_count.saturating_add(1);
    if next_page_count >= MAX_PULL_PAGES_PER_SYNC {
        state.is_incomplete = true;
        return Ok(None);
    }
    let mut next_frontier = page.base_frontier.clone();
    next_frontier.local_version_vector = None;
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor.clone_from(&state.page_cursor);
    Ok(Some((page.base_frontier, next_frontier, next_page_count)))
}

fn append_credited_page_updates(
    credited: &mut Vec<CreditedHistoryUpdate>,
    updates: &[super::document_sync_wire::DocumentSyncUpdateWire],
    accepted: &[super::document_pull_judge::AcceptedRemoteUpdate],
) {
    let accepted_ids: StringSet = accepted.iter().map(|a| a.id.as_str()).collect();
    for wire in updates {
        if !accepted_ids.contains(wire.id.as_str()) {
            continue;
        }
        let hdr = &wire.write_header;
        credited.push(CreditedHistoryUpdate {
            created_at: wire.created_at.clone(),
            partial_end_version_vector: wire.partial_end_version_vector.clone(),
            partial_start_version_vector: wire.partial_start_version_vector.clone(),
            signed_at: hdr
                .get("signedAt")
                .and_then(Value::as_str)
                .unwrap_or(&wire.created_at)
                .to_owned(),
            update_id: wire.id.clone(),
            writer_key_fingerprint: hdr
                .get("writerKeyFingerprint")
                .and_then(Value::as_str)
                .unwrap_or(&wire.author_fingerprint)
                .to_owned(),
            writer_user_id: hdr
                .get("writerUserId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        });
    }
}

pub(super) enum VerifyPhase {
    FetchProjection(Box<FetchVerifiedProjectionStep>),
    Drain(Box<DrainPullPagesStep>),
    Done,
}

/// Resumable read-only machine draining all signed updates from `localVersionVector: null`.
pub struct VerifyDocumentHistoryStepMachine {
    app_kind: String,
    local_id: String,
    document_id: String,
    warmed_users: StringSet,
    pub(super) phase: VerifyPhase,
}

impl fmt::Debug for VerifyDocumentHistoryStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifyDocumentHistoryStepMachine")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl VerifyDocumentHistoryStepMachine {
    /// Creates a new read-only history verification machine.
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
            phase: VerifyPhase::FetchProjection(Box::new(FetchVerifiedProjectionStep::document(
                document_id.clone(),
            ))),
            document_id,
            warmed_users: StringSet::new(),
        }
    }

    /// Compares the copy of this device with what was read.
    fn report<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        scratch: &VerifyScratchState,
    ) -> Result<Value, SyncError> {
        if scratch.is_incomplete || scratch.served_update_count == 0 {
            return Ok(crate::json_obj! {
                "status": "unavailable",
                "reason": if scratch.is_incomplete {
                    "unsettled"
                } else {
                    "not_synced"
                },
                "servedUpdateCount": scratch.served_update_count,
                "voidUpdateCount": scratch.void_update_count,
            });
        }
        let recon = reconstruct_document_from_storage(storage, &self.app_kind, &self.local_id, 1)?;
        let comparison = compare_local_and_signed_docs(&recon.doc, &scratch.signed);
        let ranges = credit_document_history_updates(&scratch.credited)?;
        let local_version: Vec<Value> = comparison
            .local_frontiers
            .iter()
            .map(|entry| {
                crate::json_obj! {
                    "peerId": entry.peer_id.to_string(),
                    "counter": entry.counter,
                }
            })
            .collect();
        let encoded_ranges: Vec<Value> = ranges
            .into_iter()
            .map(|r| {
                crate::json_obj! {
                    "authorityKind": r.authority_kind,
                    "createdAt": r.created_at,
                    "endCounter": r.end_counter,
                    "peerId": r.peer_id,
                    "signedAt": r.signed_at,
                    "startCounter": r.start_counter,
                    "updateId": r.update_id,
                    "writerKeyFingerprint": r.writer_key_fingerprint,
                    "writerUserId": r.writer_user_id,
                }
            })
            .collect();
        if comparison.matches {
            return Ok(crate::json_obj! {
                "status": "verified",
                "localVersion": local_version,
                "ranges": encoded_ranges,
                "serverAhead": comparison.server_ahead,
                "servedUpdateCount": scratch.served_update_count,
                "voidUpdateCount": scratch.void_update_count,
            });
        }
        let signed_snap = export_full_history_snapshot(&scratch.signed)?;
        Ok(crate::json_obj! {
            "status": "mismatch",
            "localVersion": local_version,
            "ranges": encoded_ranges,
            "serverAhead": comparison.server_ahead,
            "servedUpdateCount": scratch.served_update_count,
            "voidUpdateCount": scratch.void_update_count,
            "signedSnapshotBase64": encode_base64(&signed_snap),
        })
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
                            self.phase =
                                VerifyPhase::Drain(Box::new(DrainPullPagesStep::verify_raw(
                                    self.app_kind.clone(),
                                    self.local_id.clone(),
                                    self.document_id.clone(),
                                    proj,
                                )));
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
                            return self
                                .report(deps.storage, &scratch)
                                .map(SyncStepProgress::Done);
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
