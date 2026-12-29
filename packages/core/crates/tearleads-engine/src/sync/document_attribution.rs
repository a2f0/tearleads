//! Engine-level attribution ledger settlement and offline local-uncommitted
//! synthesis over `tearleads_client::repos::document_attribution`.

use loro::PeerID;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    LocalUncommittedAuthor, TransparencyProofCoords, VerifiedAttributionSpan,
    list_document_verified_attribution, overlay_local_uncommitted_spans,
    record_document_verified_attribution,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::crdt::{
    decode_base64, empty_version_vector, get_import_blob_metadata, list_version_vector_spans,
};

use super::SyncError;

/// Verified header + span payload ready to enter `document_verified_attribution`.
pub(super) struct VerifiedSpanUpdateInput<'a> {
    pub(super) update_id: &'a str,
    pub(super) partial_start_vv: &'a str,
    pub(super) partial_end_vv: &'a str,
    pub(super) writer_user_id: &'a str,
    pub(super) writer_device_id: &'a str,
    pub(super) writer_key_fingerprint: &'a str,
    pub(super) signed_at: &'a str,
    pub(super) server_created_at: &'a str,
}

/// Decodes Loro counter spans from `[partial_start_vv, partial_end_vv]` into one
/// `IncomingAttributionUpdate` with `AttributionAuthorityKind::Direct`.
pub(super) fn build_verified_incoming_update(
    input: &VerifiedSpanUpdateInput<'_>,
) -> Result<IncomingAttributionUpdate, RepoError> {
    let raw_spans = list_version_vector_spans(input.partial_start_vv, input.partial_end_vv)
        .map_err(|err| {
            RepoError::corrupt_row("document_verified_attribution", "peer_id", err.to_string())
        })?;
    let spans = raw_spans
        .into_iter()
        .filter(|span| span.start_counter >= 0 && span.start_counter < span.end_counter)
        .map(|span| IncomingAttributionSpan {
            peer_id: span.peer_id,
            start_counter: span.start_counter,
            end_counter: span.end_counter,
        })
        .collect();
    Ok(IncomingAttributionUpdate {
        update_id: input.update_id.to_owned(),
        writer_user_id: input.writer_user_id.to_owned(),
        writer_device_id: input.writer_device_id.to_owned(),
        writer_key_fingerprint: input.writer_key_fingerprint.to_owned(),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: input.signed_at.to_owned(),
        server_created_at: input.server_created_at.to_owned(),
        transparency: TransparencyProofCoords::default(),
        spans,
    })
}

/// Collects provisional `local_uncommitted` updates from any still-queued
/// `document_history_updates` rows for `(app_kind, local_id)`.
pub(super) fn build_queued_local_uncommitted_updates<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    local_author: &LocalUncommittedAuthor,
) -> Result<Vec<IncomingAttributionUpdate>, RepoError> {
    let queued = list_queued_history_updates(tx, app_kind, local_id)?;
    let mut out = Vec::new();
    for row in queued {
        let update_id = match &row.state {
            HistoryUpdateState::QueuedLocal { update_id, .. }
            | HistoryUpdateState::Outbox { update_id, .. } => update_id.clone(),
            HistoryUpdateState::SettledTail { .. } => continue,
        };
        let Ok(bytes) = decode_base64(&row.update_data) else {
            continue;
        };
        let Ok(meta) = get_import_blob_metadata(&bytes) else {
            continue;
        };
        let Ok(raw_spans) = list_version_vector_spans(
            &meta.partial_start_version_vector,
            &meta.partial_end_version_vector,
        ) else {
            continue;
        };
        let spans: Vec<IncomingAttributionSpan> = raw_spans
            .into_iter()
            .filter(|s| s.start_counter >= 0 && s.start_counter < s.end_counter)
            .map(|s| IncomingAttributionSpan {
                peer_id: s.peer_id,
                start_counter: s.start_counter,
                end_counter: s.end_counter,
            })
            .collect();
        if spans.is_empty() {
            continue;
        }
        out.push(IncomingAttributionUpdate {
            update_id,
            writer_user_id: local_author.writer_user_id.clone(),
            writer_device_id: local_author.writer_device_id.clone(),
            writer_key_fingerprint: local_author.writer_key_fingerprint.clone(),
            authority_kind: AttributionAuthorityKind::LocalUncommitted,
            signed_at: String::new(),
            server_created_at: String::new(),
            transparency: TransparencyProofCoords::default(),
            spans,
        });
    }
    Ok(out)
}

/// Persists provisional `local_uncommitted` spans for any queued local edits
/// remaining on `(app_kind, local_id)` without overwriting verified spans.
pub(super) fn persist_queued_local_uncommitted_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    local_author: &LocalUncommittedAuthor,
) -> Result<(), RepoError> {
    let uncommitted = build_queued_local_uncommitted_updates(tx, app_kind, local_id, local_author)?;
    if uncommitted.is_empty() {
        return Ok(());
    }
    let _ = record_document_verified_attribution(tx, app_kind, local_id, &uncommitted)?;
    Ok(())
}

/// Collects the canonical `(peer_id, end_counter)` frontiers for all peers
/// locally authored by this device on `(app_kind, local_id)`, combining
/// `document_sync_progress.own_peer_ids`, `own_peer_id`, `documents.snapshot_end_version`,
/// and any queued local `document_history_updates` rows.
fn collect_own_peer_frontiers<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    own_peer_id: Option<PeerID>,
) -> Result<Vec<(String, i32)>, SyncError> {
    let mut own_peers = StringSet::new();
    if let Some(pid) = own_peer_id {
        own_peers.insert(pid.to_string());
    }
    if let Some(progress) = get_document_sync_progress(storage, app_kind, local_id)? {
        for peer in progress.own_peer_ids {
            if !peer.is_empty() {
                own_peers.insert(peer);
            }
        }
    }

    let mut frontiers: StringMap<i32> = StringMap::new();
    let empty_vv = empty_version_vector();

    // 1. Inspect queued local updates directly (covers brand-new local-only docs
    //    and unsynced edits before `document_sync_progress` even exists).
    for row in list_queued_history_updates(storage, app_kind, local_id)? {
        let Ok(bytes) = decode_base64(&row.update_data) else {
            continue;
        };
        let Ok(meta) = get_import_blob_metadata(&bytes) else {
            continue;
        };
        let Ok(spans) = list_version_vector_spans(
            &meta.partial_start_version_vector,
            &meta.partial_end_version_vector,
        ) else {
            continue;
        };
        for span in spans {
            if span.end_counter > span.start_counter && !span.peer_id.is_empty() {
                own_peers.insert(span.peer_id.clone());
                raise_peer_frontier(&mut frontiers, &span.peer_id, span.end_counter);
            }
        }
    }

    // 2. Project all known own peers against the document's durable frontier.
    if !own_peers.is_empty()
        && let Some(doc_row) = get_document(storage, app_kind, local_id)?
        && !doc_row.snapshot_end_version.is_empty()
        && let Ok(spans) = list_version_vector_spans(&empty_vv, &doc_row.snapshot_end_version)
    {
        for span in spans {
            if own_peers.contains(span.peer_id.as_str()) && span.end_counter > 0 {
                raise_peer_frontier(&mut frontiers, &span.peer_id, span.end_counter);
            }
        }
    }

    Ok(frontiers.into_sorted_vec())
}

fn raise_peer_frontier(frontiers: &mut StringMap<i32>, peer_id: &str, counter: i32) {
    if let Some(existing) = frontiers.get_mut(peer_id) {
        *existing = (*existing).max(counter);
    } else {
        let _ = frontiers.insert(peer_id.to_owned(), counter);
    }
}

/// Reads the complete offline-first attribution ledger for `(app_kind, local_id)`,
/// combining durable verified `document_verified_attribution` spans with
/// provisional `local_uncommitted` spans for any uncovered own-peer operations
/// derived from `document_sync_progress.own_peer_ids`, `own_peer_id`, and
/// queued local edits.
///
/// # Errors
/// Returns [`SyncError`] on SQLite query or row-decode failure.
pub fn read_document_attribution_ledger<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    own_peer_id: Option<PeerID>,
    local_author: &LocalUncommittedAuthor,
) -> Result<Vec<VerifiedAttributionSpan>, SyncError> {
    let persisted = list_document_verified_attribution(storage, app_kind, local_id)?;
    let own_frontiers = collect_own_peer_frontiers(storage, app_kind, local_id, own_peer_id)?;
    Ok(overlay_local_uncommitted_spans(
        &persisted,
        &own_frontiers,
        local_author,
    ))
}
