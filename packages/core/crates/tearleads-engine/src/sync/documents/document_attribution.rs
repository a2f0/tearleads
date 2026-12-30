//! Engine-level attribution ledger settlement and offline local-uncommitted
//! synthesis over `tearleads_client::repos::document_attribution`.

use loro::PeerID;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    LocalUncommittedAuthor, TransparencyProofCoords, VerifiedAttributionSpan,
    list_document_verified_attribution, overlay_local_uncommitted_spans_with_baseline,
    record_document_verified_attribution_with_baseline,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::crdt::{
    VersionVectorSpan, decode_base64, empty_version_vector, get_import_blob_metadata,
    list_version_vector_spans,
};

fn to_incoming_spans(raw: Vec<VersionVectorSpan>) -> Vec<IncomingAttributionSpan> {
    raw.into_iter()
        .filter(|span| span.start_counter >= 0 && span.start_counter < span.end_counter)
        .map(|span| IncomingAttributionSpan {
            peer_id: span.peer_id,
            start_counter: span.start_counter,
            end_counter: span.end_counter,
        })
        .collect()
}

use crate::sync::SyncError;

/// Verified header + span payload ready to enter `document_verified_attribution`.
pub(in crate::sync) struct VerifiedSpanUpdateInput<'a> {
    pub(in crate::sync) update_id: &'a str,
    pub(in crate::sync) partial_start_vv: &'a str,
    pub(in crate::sync) partial_end_vv: &'a str,
    pub(in crate::sync) writer_user_id: &'a str,
    pub(in crate::sync) writer_device_id: &'a str,
    pub(in crate::sync) writer_key_fingerprint: &'a str,
    pub(in crate::sync) signed_at: &'a str,
    pub(in crate::sync) server_created_at: &'a str,
    pub(in crate::sync) transparency: Option<&'a TransparencyProofCoords>,
}

/// Decodes Loro counter spans from `[partial_start_vv, partial_end_vv]` into one
/// `IncomingAttributionUpdate` with `AttributionAuthorityKind::Direct`.
pub(in crate::sync) fn build_verified_incoming_update(
    input: &VerifiedSpanUpdateInput<'_>,
) -> Result<IncomingAttributionUpdate, RepoError> {
    let raw_spans = list_version_vector_spans(input.partial_start_vv, input.partial_end_vv)
        .map_err(|err| {
            RepoError::corrupt_row("document_verified_attribution", "peer_id", err.to_string())
        })?;
    let spans = to_incoming_spans(raw_spans);
    Ok(IncomingAttributionUpdate {
        update_id: input.update_id.to_owned(),
        writer_user_id: input.writer_user_id.to_owned(),
        writer_device_id: input.writer_device_id.to_owned(),
        writer_key_fingerprint: input.writer_key_fingerprint.to_owned(),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: input.signed_at.to_owned(),
        server_created_at: input.server_created_at.to_owned(),
        transparency: input.transparency.cloned().unwrap_or_default(),
        spans,
    })
}

/// Builds verified [`IncomingAttributionUpdate`] entries from credited raw
/// history updates returned by a complete verified history read (used by
/// damaged-name recovery and adopted-seed reconciliation).
pub(in crate::sync) fn build_verified_incoming_updates_from_credited(
    credited: &[crate::editing::CreditedHistoryUpdate],
) -> Result<Vec<IncomingAttributionUpdate>, RepoError> {
    let mut out = Vec::with_capacity(credited.len());
    for item in credited {
        out.push(build_verified_incoming_update(&VerifiedSpanUpdateInput {
            update_id: &item.update_id,
            partial_start_vv: &item.partial_start_version_vector,
            partial_end_vv: &item.partial_end_version_vector,
            writer_user_id: &item.writer_user_id,
            writer_device_id: &item.writer_device_id,
            writer_key_fingerprint: &item.writer_key_fingerprint,
            signed_at: &item.signed_at,
            server_created_at: &item.created_at,
            transparency: None,
        })?);
    }
    Ok(out)
}

/// Collects provisional `local_uncommitted` updates from any still-queued
/// `document_history_updates` rows for `(app_kind, local_id)`.
pub(in crate::sync) fn build_queued_local_uncommitted_updates<S: StoragePort + ?Sized>(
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
        let spans = to_incoming_spans(raw_spans);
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

fn decode_vv_spans_from_zero(
    vv: Option<&str>,
    table: &'static str,
    column: &'static str,
) -> Result<Vec<IncomingAttributionSpan>, RepoError> {
    let Some(vv) = vv.filter(|s| !s.is_empty()) else {
        return Ok(Vec::new());
    };
    let empty_vv = empty_version_vector();
    let raw_spans = list_version_vector_spans(&empty_vv, vv)
        .map_err(|err| RepoError::corrupt_row(table, column, err.to_string()))?;
    Ok(to_incoming_spans(raw_spans))
}

/// Decodes any pre-v36 committed attribution coverage baseline stored on
/// `document_sync_progress.attribution_baseline_version`.
///
/// # Errors
/// Returns [`RepoError`] if the progress row cannot be read or holds an
/// invalid version vector.
pub fn read_attribution_baseline_spans<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<IncomingAttributionSpan>, RepoError> {
    let baseline = get_document_sync_progress(storage, app_kind, local_id)?
        .and_then(|p| p.attribution_baseline_version);
    decode_vv_spans_from_zero(
        baseline.as_deref(),
        "document_sync_progress",
        "attribution_baseline_version",
    )
}

/// Decodes all already-committed counters for `(app_kind, local_id)` from
/// `documents.committed_version` and `document_sync_progress.attribution_baseline_version`
/// so committed operations are never misclassified as `local_uncommitted`.
pub(in crate::sync) fn read_committed_and_baseline_spans<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<IncomingAttributionSpan>, RepoError> {
    let mut spans = read_attribution_baseline_spans(storage, app_kind, local_id)?;
    if let Some(doc_row) = get_document(storage, app_kind, local_id)? {
        spans.extend(decode_vv_spans_from_zero(
            doc_row.committed_version.as_deref(),
            "documents",
            "committed_version",
        )?);
    }
    Ok(spans)
}

/// Records verified incoming attribution updates inside an active transaction,
/// respecting any pre-v36 `attribution_baseline_version` coverage floor.
pub(in crate::sync) fn record_document_verified_attribution_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    incoming: &[IncomingAttributionUpdate],
) -> Result<usize, RepoError> {
    if incoming.is_empty() {
        return Ok(0);
    }
    let baseline = read_attribution_baseline_spans(tx, app_kind, local_id)?;
    record_document_verified_attribution_with_baseline(tx, app_kind, local_id, &baseline, incoming)
}

/// Persists provisional `local_uncommitted` spans for any queued local edits
/// remaining on `(app_kind, local_id)` without overwriting verified or
/// already-committed spans.
pub(in crate::sync) fn persist_queued_local_uncommitted_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    local_author: &LocalUncommittedAuthor,
) -> Result<(), RepoError> {
    let uncommitted = build_queued_local_uncommitted_updates(tx, app_kind, local_id, local_author)?;
    if uncommitted.is_empty() {
        return Ok(());
    }
    let committed = read_committed_and_baseline_spans(tx, app_kind, local_id)?;
    let _ = record_document_verified_attribution_with_baseline(
        tx,
        app_kind,
        local_id,
        &committed,
        &uncommitted,
    )?;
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
    let committed = read_committed_and_baseline_spans(storage, app_kind, local_id)?;
    let own_frontiers = collect_own_peer_frontiers(storage, app_kind, local_id, own_peer_id)?;
    Ok(overlay_local_uncommitted_spans_with_baseline(
        &persisted,
        &committed,
        &own_frontiers,
        local_author,
    ))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]

    use tearleads_client::ports::{SqlQuery, SqlValue};
    use tearleads_client::repos::documents::{
        DocumentRecord, DocumentSyncFailure, upsert_document,
    };
    use tearleads_client::schema::migrate_local_schema;
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;
    use crate::crdt::{create_document_with_peer_id, encode_version_vector};

    fn test_alice_author() -> LocalUncommittedAuthor {
        LocalUncommittedAuthor {
            writer_user_id: "alice".to_owned(),
            writer_device_id: "dev-a".to_owned(),
            writer_key_fingerprint: "fp-a".to_owned(),
        }
    }

    #[test]
    fn v35_upgrade_keeps_pre_ledger_committed_edits_unknown_and_blocks_later_overclaim() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
        // Simulate a v35 database right before v36 migration runs: drop the v36
        // table and remove the v36 migration record + baseline column.
        for stmt in [
            r#"DROP TABLE "document_verified_attribution""#,
            r#"DROP TABLE "document_sync_progress""#,
            r#"CREATE TABLE "document_sync_progress" (
                 "app_kind" TEXT NOT NULL,
                 "local_id" TEXT NOT NULL,
                 "document_id" TEXT NOT NULL,
                 "through_update_id" TEXT,
                 "through_update_count" INTEGER,
                 "through_version" TEXT,
                 "judge" TEXT,
                 "pull_judge" TEXT,
                 "pull_sent_cursor" TEXT,
                 "reconcile_lost_ops" INTEGER NOT NULL DEFAULT 0,
                 "own_peer_ids" TEXT NOT NULL DEFAULT '',
                 PRIMARY KEY ("app_kind", "local_id")
               )"#,
            r#"DELETE FROM "local_schema_migrations" WHERE version >= 36"#,
        ] {
            let _ = db
                .exec(&SqlQuery {
                    sql: stmt.to_owned(),
                    bindings: Vec::new(),
                })
                .unwrap();
        }

        let doc = create_document_with_peer_id(77).unwrap();
        doc.get_text("text").insert(0, "hello").unwrap();
        let pre_v36_vv = encode_version_vector(&doc);
        doc.get_text("text").insert(5, " world").unwrap();
        let post_v36_vv = encode_version_vector(&doc);

        let _ = upsert_document(
            &mut db,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: "loc-1".to_owned(),
                document_id: Some("doc-1".to_owned()),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "write".to_owned(),
                last_commit_lsn: None,
                pending_base_version: None,
                pull_continuation: None,
                peer_salt: None,
                committed_version: Some(pre_v36_vv.clone()),
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: pre_v36_vv.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
            },
        )
        .unwrap();
        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "document_sync_progress"
                        (app_kind, local_id, document_id, through_update_id, through_version, own_peer_ids)
                        VALUES ('documents', 'loc-1', 'doc-1', 'u-pre', ?1, '77')"#
                    .to_owned(),
                bindings: vec![SqlValue::Text(pre_v36_vv.clone())],
            })
            .unwrap();

        let _ = migrate_local_schema(&mut db, 2000).unwrap();
        let author = test_alice_author();

        // Pre-v36 committed counters are NOT misclassified as `local_uncommitted`.
        let view =
            read_document_attribution_ledger(&mut db, "documents", "loc-1", Some(77), &author)
                .unwrap();
        assert_eq!(view, Vec::new());

        // A post-v36 update overlapping [0, 11) only receives credit for [5, 11).
        let incoming = build_verified_incoming_update(&VerifiedSpanUpdateInput {
            update_id: "u-post",
            partial_start_vv: &empty_version_vector(),
            partial_end_vv: &post_v36_vv,
            writer_user_id: "mallory",
            writer_device_id: "dev-m",
            writer_key_fingerprint: "fp-m",
            signed_at: "2026-04-10T00:01:00.000Z",
            server_created_at: "2026-04-10T00:01:01.000Z",
            transparency: None,
        })
        .unwrap();
        let written = record_document_verified_attribution_in_tx(
            &mut db,
            "documents",
            "loc-1",
            std::slice::from_ref(&incoming),
        )
        .unwrap();
        assert_eq!(written, 1);
        let stored = list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].peer_id, "77");
        assert_eq!((stored[0].start_counter, stored[0].end_counter), (5, 11));
        assert_eq!(stored[0].writer_user_id, "mallory");
    }

    #[test]
    fn corrupt_baseline_or_committed_version_fails_closed() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "document_sync_progress"
                        (app_kind, local_id, document_id, attribution_baseline_version)
                        VALUES ('documents', 'bad-base', 'doc-1', '!!!not-a-vv!!!')"#
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        let err = read_attribution_baseline_spans(&mut db, "documents", "bad-base").unwrap_err();
        assert!(matches!(err, RepoError::CorruptRow { .. }));
        let msg = err.to_string();
        assert!(msg.contains("document_sync_progress"), "unexpected: {msg}");
        assert!(
            msg.contains("attribution_baseline_version"),
            "unexpected: {msg}"
        );
        assert!(
            read_document_attribution_ledger(
                &mut db,
                "documents",
                "bad-base",
                None,
                &test_alice_author()
            )
            .is_err()
        );
    }
}
