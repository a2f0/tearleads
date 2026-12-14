//! Read-only raw signed-history verification machine delegating pull/DEK/peer-warmup
//! orchestration to [`super::step_doc_pull::DrainPullPagesStep`].

use std::collections::BTreeSet;
use std::fmt;

use loro::LoroDoc;
use serde_json::{Map, Value, json};
use tearleads_client::ports::{HttpResponse, PortError};

use crate::crdt::{encode_base64, export_full_history_snapshot};

use super::SyncError;
use super::document_pull_judge::{
    DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES, JudgePageContext, judge_pulled_updates_on_scratch,
};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_sync_wire::DocumentPullFrontier;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_purge::{pull_frontier_expectations, read_bundle_epoch};
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_pull::DrainPullPagesStep;
use super::step_doc_pull_dek::{MAX_PULL_PAGES_PER_SYNC, PullPageContext};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::tail_settlement::reconstruct_document_from_storage;

#[derive(Default)]
pub(super) struct VerifyScratchState {
    signed: LoroDoc,
    credited: Vec<Value>,
    served_update_count: usize,
    void_update_count: usize,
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

pub(super) fn verify_pulled_page_and_next_frontier<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    page: PullPageContext,
    recovered_deks: &RecoveredDocumentDeks,
    state: &mut VerifyScratchState,
) -> Result<Option<(DocumentPullFrontier, DocumentPullFrontier, u32)>, SyncError> {
    let organization_id = extract_doc_org_id(doc_projection)?;
    let auths = build_document_write_authorizations_for_updates(
        doc_projection,
        &page.response.content_key_bundles,
        &page.response.updates,
        deps.exec.group_policies(),
    )?;
    let base_snapshot = export_full_history_snapshot(&state.signed)?;
    let empty_voids = tearleads_core::canonical::StringMap::new();
    let judged = judge_pulled_updates_on_scratch(
        deps.crypto,
        &page.response.updates,
        &JudgePageContext {
            document_id,
            organization_id: &organization_id,
            own_peer_id: 1,
            own_held_counter: 0,
            base_snapshot: &base_snapshot,
            deks: recovered_deks,
            writer_public_keys: deps.exec.signer_public_keys(),
            document_authorizations: &auths,
            known_final_voids: &empty_voids,
            rebuild_budget_bytes: DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES,
        },
    )?;
    state.signed = judged.scratch;
    state.served_update_count = state
        .served_update_count
        .saturating_add(page.response.updates.len());
    state.void_update_count = state.void_update_count.saturating_add(judged.voids.len());

    let accepted_ids =
        tearleads_core::canonical::collect_btree_set(judged.accepted.iter().map(|a| a.id.as_str()));
    for wire in &page.response.updates {
        if !accepted_ids.contains(wire.id.as_str()) {
            continue;
        }
        let hdr = &wire.write_header;
        let mut obj = Map::new();
        let _ = obj.insert(
            "createdAt".to_owned(),
            Value::String(wire.created_at.clone()),
        );
        let _ = obj.insert(
            "partialEndVersionVector".to_owned(),
            Value::String(wire.partial_end_version_vector.clone()),
        );
        let _ = obj.insert(
            "partialStartVersionVector".to_owned(),
            Value::String(wire.partial_start_version_vector.clone()),
        );
        let _ = obj.insert(
            "signedAt".to_owned(),
            Value::String(
                hdr.get("signedAt")
                    .and_then(Value::as_str)
                    .unwrap_or(&wire.created_at)
                    .to_owned(),
            ),
        );
        let _ = obj.insert("updateId".to_owned(), Value::String(wire.id.clone()));
        let _ = obj.insert(
            "writerKeyFingerprint".to_owned(),
            Value::String(
                hdr.get("writerKeyFingerprint")
                    .and_then(Value::as_str)
                    .unwrap_or(&wire.author_fingerprint)
                    .to_owned(),
            ),
        );
        let _ = obj.insert(
            "writerUserId".to_owned(),
            Value::String(
                hdr.get("writerUserId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            ),
        );
        state.credited.push(Value::Object(obj));
    }

    if !page.response.pull_page.has_more {
        return Ok(None);
    }
    let Some(next_cursor) = page.response.pull_page.next_cursor else {
        return Ok(None);
    };
    let next_page_count = page.page_count.saturating_add(1);
    if next_page_count >= MAX_PULL_PAGES_PER_SYNC {
        return Err(SyncError::Protocol(format!(
            "document history verification exceeded {MAX_PULL_PAGES_PER_SYNC} pages for {document_id}"
        )));
    }
    let mut next_frontier = page.base_frontier.clone();
    next_frontier.local_version_vector = None;
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor = Some(next_cursor);
    Ok(Some((page.base_frontier, next_frontier, next_page_count)))
}

enum VerifyPhase {
    FetchProjection(Box<FetchVerifiedProjectionStep>),
    Drain(Box<DrainPullPagesStep>),
    Done,
}

/// Resumable read-only machine draining all signed updates from `localVersionVector: null`.
pub struct VerifyDocumentHistoryStepMachine {
    app_kind: String,
    local_id: String,
    document_id: String,
    warmed_users: BTreeSet<String>,
    phase: VerifyPhase,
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
            warmed_users: BTreeSet::new(),
        }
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
                    match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = VerifyPhase::FetchProjection(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(proj) => {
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
                            let recon = reconstruct_document_from_storage(
                                deps.storage,
                                &self.app_kind,
                                &self.local_id,
                                1,
                            )?;
                            let local_snap = export_full_history_snapshot(&recon.doc)?;
                            let signed_snap = export_full_history_snapshot(&scratch.signed)?;
                            return Ok(SyncStepProgress::Done(json!({
                                "localSnapshotBase64": encode_base64(&local_snap),
                                "signedSnapshotBase64": encode_base64(&signed_snap),
                                "credited": scratch.credited,
                                "servedUpdateCount": scratch.served_update_count,
                                "voidUpdateCount": scratch.void_update_count,
                            })));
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
