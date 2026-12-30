//! Batched and single-document pull (`POST /documents/pulls/query`,
//! `POST /documents/{id}/sync`), sendable processed-cursor resolution,
//! durable tail persistence, and atomic projection materialization.

use loro::PeerID;
use serde_json::{Map, Value};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::{get_document, touch_or_upsert_document};
use tearleads_client::repos::history::append_remote_history_updates_idempotent;
use tearleads_client::repos::verdicts::{
    RecordedDocumentVoid, get_document_sync_progress, list_recorded_import_voids,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::crdt::{encode_version_vector, export_full_history_snapshot, satisfies_version_vector};
use crate::materializer::{DocumentMaterializationInput, materialize_pulled_document_projections};

pub use super::document_loro_isolation::LoroReadWindowScope;
use super::document_loro_isolation::{close_loro_window, open_pull_read_window_if_needed};
pub use super::document_pull_judge::DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES;
use super::document_pull_judge::{
    JudgePageContext, JudgedPullPage, judge_pulled_updates_on_scratch,
};
use super::document_pull_settle::{
    build_pull_page_position, build_remote_tail_rows, build_updated_document_row,
    settle_matching_queued_updates_by_content, settle_pulled_verdicts_and_loro_window,
};
pub use super::document_sync_types::{AppliedPullPageOutcome, DocumentPullBatchResult};
use super::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncResponseWire, DocumentWriteAuthorizationEvidence,
    MAX_DOCUMENT_PULL_BATCH_ITEMS, parse_document_sync_response, parse_pull_item_failure,
};
pub use super::document_sync_wire::{DocumentPullItemFailure, WriterKeyIdentity, WriterKeyMap};
use super::executor_doc_adopt_move::is_superseded_doc_row;
use super::http::SyncHttpClient;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_finalize::lost_ops::maybe_mark_reconcile_lost_ops;
use super::tail_settlement::reconstruct_document_from_storage;
use super::{SyncError, validate_path_segment};

/// Running void-verdict judge identifier (matches `DOCUMENT_VOID_RULES_VERSION`).
pub const DOCUMENT_VERDICT_JUDGE: &str = "void-rules-8:loro-rs-1.20.0";

/// Returns the sendable processed cursor for `(app_kind, local_id)` iff the
/// stored `document_sync_progress` matches `document_id`, `DOCUMENT_VERDICT_JUDGE`,
/// and `frontier_vv` still covers `through_version`.
///
/// # Errors
/// Returns [`SyncError`] on repository or version-vector decoding failure.
pub fn read_sendable_processed_cursor<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    frontier_vv: &str,
) -> Result<Option<String>, SyncError> {
    let Some(progress) = get_document_sync_progress(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    let (Some(uid), Some(through_ver), Some(judge)) = (
        progress.through_update_id,
        progress.through_version,
        progress.judge,
    ) else {
        return Ok(None);
    };
    if progress.document_id != document_id || judge != DOCUMENT_VERDICT_JUDGE {
        return Ok(None);
    }
    if satisfies_version_vector(Some(frontier_vv), &through_ver)? {
        Ok(Some(uid))
    } else {
        Ok(None)
    }
}

/// Queries `POST /documents/pulls/query` for up to 32 unique documents.
///
/// # Errors
/// Returns [`SyncError`] on invalid request, HTTP failure, or malformed batch.
pub fn query_document_pulls<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    items: &[DocumentPullFrontier],
) -> Result<Vec<DocumentPullBatchResult>, SyncError> {
    if items.is_empty() || items.len() > MAX_DOCUMENT_PULL_BATCH_ITEMS {
        return Err(SyncError::Protocol(format!(
            "document pulls batch size must be 1..={MAX_DOCUMENT_PULL_BATCH_ITEMS}"
        )));
    }
    let mut planned_epochs: StringMap<u32> = StringMap::new();
    let mut req_items = Vec::with_capacity(items.len());
    for item in items {
        if item.document_id.is_empty()
            || planned_epochs
                .insert(item.document_id.clone(), item.content_key_epoch)
                .is_some()
        {
            return Err(SyncError::protocol(
                "document pulls batch has empty or duplicate documentId",
            ));
        }
        let mut obj = Map::new();
        obj.insert(
            "documentId".to_owned(),
            Value::String(item.document_id.clone()),
        );
        item.write_fields_into(&mut obj)?;
        req_items.push(Value::Object(obj));
    }

    let resp = client.post_json(
        "/documents/pulls/query",
        Some(&crate::json_obj! { "items": req_items }),
        true,
    )?;
    let raw_results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_DOCUMENT_PULL_BATCH_ITEMS)
        .ok_or_else(|| SyncError::protocol("document pulls response missing results"))?;

    let mut seen = StringSet::new();
    let mut out = Vec::with_capacity(raw_results.len());
    for entry in raw_results {
        let doc_id = entry
            .get("documentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("document pull result missing documentId"))?
            .to_owned();
        if !seen.insert(doc_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate documentId in pulls response: {doc_id}"
            )));
        }
        let Some(&planned_epoch) = planned_epochs.get(doc_id.as_str()) else {
            return Err(SyncError::Protocol(format!(
                "unrequested documentId in pulls response: {doc_id}"
            )));
        };
        if entry.get("deferred").and_then(Value::as_bool) == Some(true) {
            out.push(DocumentPullBatchResult::Deferred {
                document_id: doc_id,
            });
        } else if let Some(sync_val) = entry.get("sync") {
            let response = parse_document_sync_response(sync_val, &doc_id, planned_epoch)?;
            out.push(DocumentPullBatchResult::Sync {
                document_id: doc_id,
                response,
            });
        } else if let Some(fail_val) = entry.get("failure") {
            out.push(DocumentPullBatchResult::Failure {
                document_id: doc_id,
                failure: parse_pull_item_failure(fail_val)?,
            });
        } else {
            return Err(SyncError::protocol(
                "document pull result missing sync, deferred, and failure",
            ));
        }
    }
    if seen.len() != planned_epochs.len() {
        return Err(SyncError::protocol(
            "document pulls response omitted requested documentIds",
        ));
    }
    Ok(out)
}

/// Fetches a single read-only pull page via `POST /documents/{documentId}/sync`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path/frontier, HTTP error, or invalid response.
pub fn pull_document_page<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    frontier: &DocumentPullFrontier,
) -> Result<DocumentSyncResponseWire, SyncError> {
    validate_path_segment(&frontier.document_id, "documentId")?;
    let mut body = Map::new();
    frontier.write_fields_into(&mut body)?;
    body.insert("outgoingUpdates".to_owned(), Value::Array(Vec::new()));
    let path = format!("/documents/{}/sync", frontier.document_id);
    let resp = client.post_json(&path, Some(&Value::Object(body)), true)?;
    parse_document_sync_response(&resp, &frontier.document_id, frontier.content_key_epoch)
}

/// Canonical lookup key for [`ApplyPulledPageInput::document_authorizations`].
#[must_use]
pub fn document_authorization_key(manifest_hash: &str, target_hash: &str) -> String {
    format!("{manifest_hash}\0{target_hash}")
}

/// Parameters for [`judge_and_apply_pulled_document_page`].
pub struct ApplyPulledPageInput<'a> {
    /// Local document `app_kind`.
    pub app_kind: &'a str,
    /// Local document `local_id`.
    pub local_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Local Loro peer ID used to detect peer-ID preemption.
    pub own_peer_id: PeerID,
    /// Recovered DEKs indexed by `contentKeyEpoch` (current + historical).
    pub deks: &'a RecoveredDocumentDeks,
    /// Required map of `(writerUserId, writerDeviceId, writerKeyFingerprint) -> raw ML-DSA-87 public key`
    /// for mandatory identity-bound `WriteHeader` signature verification on every served update.
    pub writer_public_keys: &'a WriterKeyMap,
    /// Required map of `(accessManifestHash, targetHash) -> DocumentWriteAuthorizationEvidence`
    /// proving each update's writer held write/admin access through committed
    /// container paths (`assert_document_authorization`).
    pub document_authorizations:
        &'a tearleads_core::canonical::StringMap<DocumentWriteAuthorizationEvidence>,
    /// True if this page started the pull (`pullCursor` was `None`).
    pub is_first_page: bool,
    /// Processed cursor sent in this page's pull request, if any.
    pub sent_processed_cursor: Option<&'a str>,
    /// Optional scratch rebuild byte budget override (defaults to `32 MiB`).
    pub rebuild_budget_bytes: Option<usize>,
    /// Salt for the row that the page creates, drawn on this device. A record without
    /// a row may have had an earlier local copy, whose changes the server already has.
    pub new_row_salt: Option<&'a str>,
    /// Optional projection metadata to materialize atomically after applying.
    pub projection_metadata: Option<&'a DocumentMaterializationInput<'a>>,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for ApplyPulledPageInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApplyPulledPageInput")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("organization_id", &self.organization_id)
            .field("own_peer_id", &self.own_peer_id)
            .field("deks", &self.deks)
            .finish_non_exhaustive()
    }
}

/// Verifies, decrypts, sequentially judges on a scratch `LoroDoc`, persists to
/// SQLite, advances the processed cursor, and optionally materializes projections
/// for one pulled `DocumentSyncResponseWire`.
///
/// # Errors
/// Returns [`SyncError`] if the document is terminally purged, if an update's
/// epoch DEK is missing or fails commitment verification, if a `WriteHeader`
/// signature fails, or on SQLite failure.
pub fn judge_and_apply_pulled_document_page<S: StoragePort + ?Sized, C: BulkCryptoPort + ?Sized>(
    storage: &mut S,
    crypto: &C,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
) -> Result<AppliedPullPageOutcome, SyncError> {
    judge_and_apply_pulled_document_page_in_window(storage, crypto, response, input, None)
}

/// Outcome of judging a pulled page before transactional SQLite commit.
pub(super) enum PulledPageApplyResult {
    /// Page judged and committed to SQLite.
    Applied(AppliedPullPageOutcome),
    /// Decrypted updates contained `PeerClaim`s naming author user IDs whose
    /// `UserDeviceState` chains have not been warmed yet.
    NeedWarmClaimAuthors(Vec<String>),
}

/// Like [`judge_and_apply_pulled_document_page`], wrapping scratch-Loro
/// judging and save in a durable `document_loro_windows` read window
/// (`VoidUpdateProgress.tla`, `RecordBeforeImport`) when `window` is supplied.
///
/// # Errors
/// As for [`judge_and_apply_pulled_document_page`].
pub fn judge_and_apply_pulled_document_page_in_window<
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
>(
    storage: &mut S,
    crypto: &C,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    window: Option<LoroReadWindowScope<'_>>,
) -> Result<AppliedPullPageOutcome, SyncError> {
    match try_judge_and_apply_pulled_document_page_in_window(
        storage, crypto, response, input, window, None,
    )? {
        PulledPageApplyResult::Applied(outcome) => Ok(outcome),
        PulledPageApplyResult::NeedWarmClaimAuthors(_) => {
            Err(SyncError::protocol("unexpected claim author warmup"))
        }
    }
}

pub(super) fn try_judge_and_apply_pulled_document_page_in_window<
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
>(
    storage: &mut S,
    crypto: &C,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    window: Option<LoroReadWindowScope<'_>>,
    warmed_users: Option<&tearleads_core::canonical::StringSet>,
) -> Result<PulledPageApplyResult, SyncError> {
    if get_document_purge_checkpoint(storage, &response.document_id)?.is_some() {
        return Err(SyncError::Protocol(format!(
            "refusing pull page for terminally purged document {}",
            response.document_id
        )));
    }

    let reconstructed = reconstruct_document_from_storage(
        storage,
        input.app_kind,
        input.local_id,
        input.own_peer_id,
    )?;
    let base_snapshot = export_full_history_snapshot(&reconstructed.doc)?;
    let own_held_counter = reconstructed
        .doc
        .oplog_vv()
        .get(&input.own_peer_id)
        .copied()
        .unwrap_or(0);
    let known_final_voids = StringMap::from_pairs(
        list_recorded_import_voids(
            storage,
            input.app_kind,
            input.local_id,
            DOCUMENT_VERDICT_JUDGE,
        )?
        .into_iter()
        .filter(RecordedDocumentVoid::is_final)
        .map(|v| (v.update_id, v.stage)),
    );
    let opened_window = open_pull_read_window_if_needed(
        storage,
        input.app_kind,
        input.local_id,
        &response.document_id,
        window,
        &response.updates,
        &known_final_voids,
        DOCUMENT_VERDICT_JUDGE,
        input.now_iso,
    )?;

    let judged = match judge_pulled_updates_on_scratch(
        crypto,
        &response.updates,
        &JudgePageContext {
            document_id: &response.document_id,
            organization_id: input.organization_id,
            own_peer_id: input.own_peer_id,
            own_held_counter,
            base_snapshot: &base_snapshot,
            deks: input.deks,
            writer_public_keys: input.writer_public_keys,
            document_authorizations: input.document_authorizations,
            known_final_voids: &known_final_voids,
            rebuild_budget_bytes: input
                .rebuild_budget_bytes
                .unwrap_or(DEFAULT_SCRATCH_REBUILD_BUDGET_BYTES),
        },
    ) {
        Ok(judged) => judged,
        Err(err) => {
            if let Some(scope) = opened_window {
                let _ = close_loro_window(storage, input.app_kind, input.local_id, scope);
            }
            return Err(err);
        }
    };

    if let Some(warmed) = warmed_users
        && !judged.accepted.is_empty()
    {
        let missing: Vec<String> = super::peer_claim::collect_all_missing_peer_claim_authors(
            &judged.scratch,
            &response.document_id,
            input.writer_public_keys,
        )
        .into_iter()
        .filter(|uid| !warmed.contains(uid.as_str()))
        .collect();
        if !missing.is_empty() {
            if let Some(scope) = opened_window {
                let _ = close_loro_window(storage, input.app_kind, input.local_id, scope);
            }
            return Ok(PulledPageApplyResult::NeedWarmClaimAuthors(missing));
        }
    }

    match commit_pulled_page_to_storage(storage, response, input, &judged, opened_window) {
        Ok(outcome) => Ok(PulledPageApplyResult::Applied(outcome)),
        Err(err) => {
            if let Some(scope) = opened_window {
                let _ = close_loro_window(storage, input.app_kind, input.local_id, scope);
            }
            Err(err)
        }
    }
}

fn commit_pulled_page_to_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    judged: &JudgedPullPage,
    opened_window: Option<LoroReadWindowScope<'_>>,
) -> Result<AppliedPullPageOutcome, SyncError> {
    let final_frontier = encode_version_vector(&judged.scratch);
    let accepted_ids: Vec<_> = judged.accepted.iter().map(|u| u.id.clone()).collect();
    let end_vvs: Vec<_> = judged
        .accepted
        .iter()
        .map(|u| u.partial_end_vv.as_str())
        .collect();
    let voided_ids: Vec<_> = judged.voids.iter().map(|v| v.update_id.clone()).collect();
    let processed_ids: Vec<_> = accepted_ids.iter().chain(&voided_ids).cloned().collect();
    let preempted: Vec<_> = judged
        .preemptions
        .iter()
        .map(|p| p.update_id.clone())
        .collect();
    let has_incomplete = response.pull_page.has_more || !judged.deferred_ids.is_empty();
    let tail_rows = build_remote_tail_rows(input, judged);
    let pull_pos = build_pull_page_position(response, input, !judged.deferred_ids.is_empty());

    let committed = run_in_savepoint(storage, "apply_pulled_page", |tx| {
        let existing = get_document(tx, input.app_kind, input.local_id)?;
        if existing.is_none()
            && is_superseded_doc_row(tx, input.app_kind, input.local_id, &response.document_id)?
        {
            if let Some(scope) = opened_window {
                let _ = close_loro_window(tx, input.app_kind, input.local_id, scope)?;
            }
            return Ok(false);
        }
        if let Some(bound_id) = existing.as_ref().and_then(|d| d.document_id.as_deref())
            && bound_id != response.document_id
        {
            return Err(RepoError::InvalidInput(format!(
                "refusing pull response for document {} against local row bound to {bound_id}",
                response.document_id
            )));
        }
        let prev_progress = get_document_sync_progress(tx, input.app_kind, input.local_id)?;
        let restored = existing.as_ref().is_some_and(|d| d.restored_from_backup);
        append_remote_history_updates_idempotent(tx, &tail_rows)?;
        settle_matching_queued_updates_by_content(tx, input, judged)?;
        let doc_row = build_updated_document_row(
            existing,
            response,
            input,
            &final_frontier,
            &end_vvs,
            judged.deferred_ids.is_empty(),
        )?;
        let _ = touch_or_upsert_document(tx, &doc_row)?;
        settle_pulled_verdicts_and_loro_window(
            tx,
            response,
            input,
            judged,
            &accepted_ids,
            &processed_ids,
            &pull_pos,
            has_incomplete,
            opened_window,
        )?;
        maybe_mark_reconcile_lost_ops(
            tx,
            input,
            response,
            prev_progress.as_ref(),
            restored,
            judged.deferred_ids.is_empty(),
        )?;
        if let Some(proj_meta) = input.projection_metadata {
            let _ = materialize_pulled_document_projections(tx, &judged.scratch, proj_meta)?;
        }
        Ok(true)
    })?;
    if !committed {
        return Ok(AppliedPullPageOutcome::default());
    }

    Ok(AppliedPullPageOutcome {
        accepted_update_ids: accepted_ids,
        voided_update_ids: voided_ids,
        deferred_update_ids: judged.deferred_ids.clone(),
        preempted_update_ids: preempted,
        frontier_version_vector: final_frontier,
        has_more: has_incomplete,
    })
}
