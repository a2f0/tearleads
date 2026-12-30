//! Document history reconstruction and deferred-tail CAS compaction
//! (`DeferredTailSettlement.tla`).

use loro::{LoroDoc, PeerID};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    compact_document_history_cas, get_history_checkpoint, list_history_tail_updates,
    list_queued_history_updates,
};
use tearleads_client::repos::verdicts::record_document_own_peers;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringSet;
use zeroize::Zeroizing;

use crate::crdt::{
    ImportBlobMode, create_document_with_peer_id, decode_base64, encode_base64,
    encode_version_vector, export_full_history_snapshot, get_import_blob_metadata,
    import_decoded_updates, import_snapshot, list_version_vector_spans, merge_version_vectors,
    satisfies_version_vector,
};

use crate::sync::SyncError;
pub use crate::sync::documents::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use crate::sync::transport::remote_reset_plans::is_recovery_outbox_row_id;

/// Reconstructed document history loaded from SQLite checkpoint + tail rows.
pub struct ReconstructedDocumentHistory {
    /// Live Loro document containing checkpoint + all replayable tail rows.
    pub doc: LoroDoc,
    /// Existing checkpoint row, if any.
    pub checkpoint: Option<DocumentHistoryCheckpoint>,
    /// Ordered replayable tail rows (`origin <> 'outbox'`).
    pub tail_rows: Vec<DocumentHistoryUpdate>,
}

impl std::fmt::Debug for ReconstructedDocumentHistory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReconstructedDocumentHistory")
            .field("peer_id", &self.doc.peer_id())
            .field("has_checkpoint", &self.checkpoint.is_some())
            .field("tail_row_count", &self.tail_rows.len())
            .finish()
    }
}

/// Extracts the canonical sorted decimal `PeerID`s whose counters advanced
/// between `start_vv` and `end_vv`.
#[must_use]
pub(in crate::sync) fn extract_span_peer_ids(start_vv: &str, end_vv: &str) -> Vec<String> {
    let Ok(spans) = list_version_vector_spans(start_vv, end_vv) else {
        return Vec::new();
    };
    let mut peers = StringSet::new();
    for span in spans {
        if span.end_counter > span.start_counter && span.peer_id.parse::<PeerID>().is_ok() {
            peers.insert(span.peer_id);
        }
    }
    peers.into_vec()
}

/// Extracts all canonical sorted decimal `PeerID`s whose counters advance in
/// one base64-encoded Loro update blob.
#[must_use]
pub(in crate::sync) fn extract_update_peer_ids(update_b64: &str) -> Vec<String> {
    let Ok(bytes) = decode_base64(update_b64) else {
        return Vec::new();
    };
    let Ok(meta) = get_import_blob_metadata(&bytes) else {
        return Vec::new();
    };
    extract_span_peer_ids(
        &meta.partial_start_version_vector,
        &meta.partial_end_version_vector,
    )
}

/// Records the `PeerID`s of every queued local/outbox update whose `update_id`
/// appears in `accepted_ids` into `document_sync_progress.own_peer_ids`.
pub(in crate::sync) fn record_accepted_queued_own_peers<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    accepted_ids: &[String],
) -> Result<(), RepoError> {
    if accepted_ids.is_empty() {
        return Ok(());
    }
    let mut own_peers = Vec::new();
    for row in list_queued_history_updates(tx, app_kind, local_id)? {
        if is_recovery_outbox_row_id(&row.id) {
            continue;
        }
        let uid = match &row.state {
            HistoryUpdateState::QueuedLocal { update_id, .. }
            | HistoryUpdateState::Outbox { update_id, .. } => update_id,
            HistoryUpdateState::SettledTail { .. } => continue,
        };
        if accepted_ids.iter().any(|id| id == uid) {
            own_peers.extend(extract_update_peer_ids(&row.update_data));
        }
    }
    record_document_own_peers(tx, app_kind, local_id, document_id, &own_peers)
}

/// Extracts all canonical sorted decimal `PeerID`s authored locally in
/// `SettledTail { origin: Local }` history rows.
#[must_use]
pub(in crate::sync) fn extract_local_tail_peer_ids(rows: &[DocumentHistoryUpdate]) -> Vec<String> {
    let mut peers = StringSet::new();
    for row in rows {
        if !matches!(
            row.state,
            HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Local,
                ..
            }
        ) {
            continue;
        }
        for peer_id in extract_update_peer_ids(&row.update_data) {
            peers.insert(peer_id);
        }
    }
    peers.into_vec()
}

/// Loads `(app_kind, local_id)` from `document_history_checkpoints` and
/// `document_history_updates` (`origin <> 'outbox'`) into a fresh [`LoroDoc`].
///
/// # Errors
/// Returns [`SyncError`] on storage, base64, or Loro import error.
pub fn reconstruct_document_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    peer_id: PeerID,
) -> Result<ReconstructedDocumentHistory, SyncError> {
    let checkpoint = get_history_checkpoint(storage, app_kind, local_id)?;
    let tail_rows = list_history_tail_updates(storage, app_kind, local_id)?;
    let doc = create_document_with_peer_id(peer_id)?;
    if let Some(ref cp) = checkpoint {
        let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
        import_snapshot(&doc, &bytes)?;
    }
    import_history_tail_updates(&doc, &tail_rows)?;
    Ok(ReconstructedDocumentHistory {
        doc,
        checkpoint,
        tail_rows,
    })
}

/// Outcome of [`compact_deferred_tail_cas`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TailCompactionOutcome {
    /// No settled tail rows existed; nothing compacted.
    NothingToCompact,
    /// Checkpoint CAS succeeded; `settled_rows_deleted` settled rows were pruned
    /// while all queued rows remained intact.
    Compacted {
        /// End version vector covered by the new durable checkpoint.
        end_version_vector: String,
        /// Count of settled (`update_id IS NULL`) tail rows pruned.
        settled_rows_deleted: usize,
    },
    /// Checkpoint revision changed concurrently; caller should retry cleanly.
    CasConflict,
}

/// Atomically compacts all settled (`update_id IS NULL`) tail rows of
/// `(app_kind, local_id)` into `document_history_checkpoints` via CAS while
/// strictly preserving any still-queued rows (`DeferredTailSettlement.tla`).
///
/// # Errors
/// Returns [`SyncError`] on storage, CRDT export/import, or repository error.
pub fn compact_deferred_tail_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    peer_id: PeerID,
    new_revision: &str,
    now_iso: &str,
) -> Result<TailCompactionOutcome, SyncError> {
    let checkpoint = get_history_checkpoint(storage, app_kind, local_id)?;
    let mut settled_rows = list_history_tail_updates(storage, app_kind, local_id)?;
    settled_rows.retain(|r| matches!(r.state, HistoryUpdateState::SettledTail { .. }));
    if settled_rows.is_empty() {
        return Ok(TailCompactionOutcome::NothingToCompact);
    }

    let doc = create_document_with_peer_id(peer_id)?;
    if let Some(ref cp) = checkpoint {
        let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
        import_snapshot(&doc, &bytes)?;
    }
    import_history_tail_updates(&doc, &settled_rows)?;

    let snapshot_bytes = Zeroizing::new(export_full_history_snapshot(&doc)?);
    let end_vv = encode_version_vector(&doc);
    let new_cp = DocumentHistoryCheckpoint {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        snapshot: encode_base64(&snapshot_bytes),
        end_version_vector: end_vv.clone(),
        revision: new_revision.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let expected_rev = checkpoint.as_ref().map(|c| c.revision.as_str());
    let settled_ids: Vec<&str> = settled_rows.iter().map(|r| r.id.as_str()).collect();
    let local_tail_peers = extract_local_tail_peer_ids(&settled_rows);

    let committed = run_in_savepoint(storage, "compact_deferred_tail", |tx| {
        if !compact_document_history_cas(tx, &new_cp, expected_rev, &settled_ids)? {
            return Ok(false);
        }
        if let Some(mut doc_row) = get_document(tx, app_kind, local_id)? {
            if let Some(ref doc_id) = doc_row.document_id
                && !local_tail_peers.is_empty()
            {
                record_document_own_peers(tx, app_kind, local_id, doc_id, &local_tail_peers)?;
            }
            // Preserve the persisted base64 encoding when it already covers
            // `end_vv` so compaction does not churn `snapshot_end_version`
            // across `loro::VersionVector`'s unsorted `FxHashMap` order.
            let already_covered = !doc_row.snapshot_end_version.is_empty()
                && (doc_row.snapshot_end_version == end_vv
                    || satisfies_version_vector(Some(&doc_row.snapshot_end_version), &end_vv)
                        .unwrap_or(false));
            if !already_covered {
                let merged = if doc_row.snapshot_end_version.is_empty() {
                    end_vv.clone()
                } else {
                    merge_version_vectors(&[&doc_row.snapshot_end_version, &end_vv]).map_err(
                        |err| {
                            RepoError::corrupt_row(
                                "documents",
                                "snapshot_end_version",
                                err.to_string(),
                            )
                        },
                    )?
                };
                doc_row.snapshot_end_version = merged;
                now_iso.clone_into(&mut doc_row.updated_at);
                let _ = upsert_document(tx, &doc_row)?;
            }
        }
        Ok(true)
    })?;

    if committed {
        Ok(TailCompactionOutcome::Compacted {
            end_version_vector: end_vv,
            settled_rows_deleted: settled_ids.len(),
        })
    } else {
        Ok(TailCompactionOutcome::CasConflict)
    }
}

/// Imports durable-history tail rows matching `documentHistoryImport.ts`:
/// snapshot-mode rows are imported individually via [`import_snapshot`], while
/// incremental update rows are imported together via batch [`import_decoded_updates`] so
/// clock-skewed `created_at` ordering between local and remote rows still
/// resolves causal dependencies cleanly.
#[inline(never)]
pub(in crate::sync) fn import_history_tail_updates(
    doc: &LoroDoc,
    rows: &[DocumentHistoryUpdate],
) -> Result<(), SyncError> {
    // Each incremental update with the metadata decoded for it here, which the
    // batch import needs too.
    let mut ordinary = Vec::with_capacity(rows.len());
    for row in rows {
        let bytes = Zeroizing::new(decode_base64(&row.update_data)?);
        let meta = get_import_blob_metadata(&bytes)?;
        match meta.mode {
            ImportBlobMode::Snapshot | ImportBlobMode::ShallowSnapshot => {
                import_snapshot(doc, &bytes)?;
            }
            ImportBlobMode::Update => ordinary.push((bytes, meta)),
        }
    }
    import_decoded_updates(doc, &ordinary)?;
    Ok(())
}
