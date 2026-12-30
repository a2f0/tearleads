//! Report encoding, verified attribution backfill, and stop-reason types for
//! [`crate::sync::steps::doc::step_doc_verify`].

use loro::{LoroDoc, VersionVector};
use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_attribution::{
    IncomingAttributionSpan, IncomingAttributionUpdate, LocalUncommittedAuthor,
    replace_document_verified_attribution,
};
use tearleads_client::repos::documents::get_document;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;

use crate::crdt::{encode_base64, export_full_history_snapshot};
use crate::editing::{
    CreditedHistoryUpdate, compare_local_and_signed_docs,
    credit_document_history_updates_with_claims,
};

use crate::sync::SyncError;
use crate::sync::documents::document_attribution::{
    build_verified_incoming_updates_from_credited, persist_queued_local_uncommitted_in_tx,
    read_committed_and_baseline_spans,
};
use crate::sync::documents::document_pull_judge::AcceptedRemoteUpdate;
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::mutations::ContainerMutationAuthor;
use crate::sync::steps::doc::step_doc_pull_dek::PullPageContext;
use crate::sync::steps::doc::step_doc_verify::{
    MAX_CONSECUTIVE_EMPTY_VERIFY_PAGES, VerifyScratchState,
};
use crate::sync::transport::remote_reset::run_sync_savepoint;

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

pub(in crate::sync) fn local_author_from_mutation_author(
    author: &ContainerMutationAuthor,
) -> LocalUncommittedAuthor {
    let fp = if author.signer_public_key.is_empty() {
        String::new()
    } else {
        crate::sync::hex_lower(&sha256_bytes(&author.signer_public_key))
    };
    LocalUncommittedAuthor {
        writer_user_id: author.signer_user_id.clone(),
        writer_device_id: author.signer_device_id.clone(),
        writer_key_fingerprint: fp,
    }
}

pub(in crate::sync) fn append_credited_page_updates(
    credited: &mut Vec<CreditedHistoryUpdate>,
    accepted: &[AcceptedRemoteUpdate],
) {
    for acc in accepted {
        credited.push(CreditedHistoryUpdate {
            created_at: acc.created_at.clone(),
            partial_end_version_vector: acc.partial_end_vv.clone(),
            partial_start_version_vector: acc.partial_start_vv.clone(),
            signed_at: acc.verified_header.signed_at.clone(),
            update_id: acc.id.clone(),
            writer_device_id: acc.verified_header.writer_device_id.clone(),
            writer_key_fingerprint: acc.verified_header.writer_key_fingerprint.clone(),
            writer_user_id: acc.verified_header.writer_user_id.clone(),
        });
    }
}

/// Explicit early-stop reason for raw signed-history verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum VerifyStopReason {
    /// Server reported or streamed more than `max_updates`.
    TooLarge,
    /// Server repeated a pagination cursor during streaming.
    Rejected,
    /// Verification could not complete (empty/non-advancing stream or hard page bound).
    Unsettled,
}

impl VerifyStopReason {
    pub(in crate::sync) const fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::Rejected => "rejected",
            Self::Unsettled => "unsettled",
        }
    }
}

/// Inputs required to encode the final `verifyDocumentHistory` JSON payload and
/// conditionally backfill `document_verified_attribution` on verified match.
pub(in crate::sync) struct VerifyHistoryReportInput<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) signed: &'a LoroDoc,
    pub(in crate::sync) stop_reason: Option<VerifyStopReason>,
    pub(in crate::sync) credited: &'a [CreditedHistoryUpdate],
    pub(in crate::sync) peer_claims: Option<
        &'a tearleads_core::canonical::StringMap<
            tearleads_core::keying::document::SignedDocumentPeerClaim,
        >,
    >,
    pub(in crate::sync) local_author: &'a LocalUncommittedAuthor,
    pub(in crate::sync) served_update_count: usize,
    pub(in crate::sync) void_update_count: usize,
}

fn signed_doc_covers_spans(signed: &LoroDoc, spans: &[IncomingAttributionSpan]) -> bool {
    let vv = signed.oplog_vv();
    spans.iter().all(|span| {
        span.peer_id
            .parse::<u64>()
            .is_ok_and(|peer| vv.get(&peer).copied().unwrap_or(0) >= span.end_counter)
    })
}

fn clamp_incoming_updates_to_vv(
    incoming: Vec<IncomingAttributionUpdate>,
    limit_vv: &VersionVector,
) -> Vec<IncomingAttributionUpdate> {
    incoming
        .into_iter()
        .filter_map(|mut update| {
            update.spans = update
                .spans
                .into_iter()
                .filter_map(|mut span| {
                    let peer = span.peer_id.parse::<u64>().ok()?;
                    let ceiling = limit_vv.get(&peer).copied().unwrap_or(0);
                    let end = span.end_counter.min(ceiling);
                    (span.start_counter < end).then(|| {
                        span.end_counter = end;
                        span
                    })
                })
                .collect();
            (!update.spans.is_empty()).then_some(update)
        })
        .collect()
}

/// Compares the local reconstructed document against the signed scratch doc,
/// backfills `document_verified_attribution` (clearing any pre-v36 baseline)
/// inside one savepoint when verification matches without concurrent history
/// divergence, and encodes the final `verifyDocumentHistory` JSON result.
pub(in crate::sync) fn build_verify_history_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &VerifyHistoryReportInput<'_>,
) -> Result<Value, SyncError> {
    if let Some(reason) = input.stop_reason {
        return Ok(crate::json_obj! {
            "status": "unavailable",
            "reason": reason.as_str(),
            "servedUpdateCount": input.served_update_count,
            "voidUpdateCount": input.void_update_count,
        });
    }
    if input.served_update_count == 0 {
        return Ok(crate::json_obj! {
            "status": "unavailable",
            "reason": "not_synced",
            "servedUpdateCount": 0,
            "voidUpdateCount": input.void_update_count,
        });
    }
    run_sync_savepoint(storage, "verify_doc_history_backfill", |tx| {
        let recon = reconstruct_document_from_storage(tx, input.app_kind, input.local_id, 1)?;
        let comparison = compare_local_and_signed_docs(&recon.doc, input.signed);
        let ranges =
            credit_document_history_updates_with_claims(input.credited, input.peer_claims)?;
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
                let mut obj = crate::json_obj! {
                    "authorityKind": r.authority_kind,
                    "createdAt": r.created_at,
                    "endCounter": r.end_counter,
                    "peerId": r.peer_id,
                    "signedAt": r.signed_at,
                    "startCounter": r.start_counter,
                    "updateId": r.update_id,
                    "writerDeviceId": r.writer_device_id,
                    "writerKeyFingerprint": r.writer_key_fingerprint,
                    "writerUserId": r.writer_user_id,
                };
                if !r.author_user_id.is_empty()
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert("authorUserId".to_owned(), Value::String(r.author_user_id));
                    map.insert(
                        "authorDeviceId".to_owned(),
                        Value::String(r.author_device_id),
                    );
                    map.insert(
                        "authorKeyFingerprint".to_owned(),
                        Value::String(r.author_key_fingerprint),
                    );
                }
                obj
            })
            .collect();
        if comparison.matches {
            backfill_verified_attribution_in_tx(tx, input, &recon.doc.oplog_vv())?;
            return Ok(crate::json_obj! {
                "status": "verified",
                "localVersion": local_version,
                "ranges": encoded_ranges,
                "serverAhead": comparison.server_ahead,
                "servedUpdateCount": input.served_update_count,
                "voidUpdateCount": input.void_update_count,
            });
        }
        let signed_snap = export_full_history_snapshot(input.signed)?;
        Ok(crate::json_obj! {
            "status": "mismatch",
            "localVersion": local_version,
            "ranges": encoded_ranges,
            "serverAhead": comparison.server_ahead,
            "servedUpdateCount": input.served_update_count,
            "voidUpdateCount": input.void_update_count,
            "signedSnapshotBase64": encode_base64(&signed_snap),
        })
    })
}

fn backfill_verified_attribution_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &VerifyHistoryReportInput<'_>,
    local_vv: &VersionVector,
) -> Result<(), SyncError> {
    let doc_matches_id = get_document(tx, input.app_kind, input.local_id)?
        .is_some_and(|row| row.document_id.as_deref() == Some(input.document_id));
    if !doc_matches_id {
        return Ok(());
    }
    let committed_and_baseline =
        read_committed_and_baseline_spans(tx, input.app_kind, input.local_id)?;
    if !signed_doc_covers_spans(input.signed, &committed_and_baseline) {
        return Ok(());
    }
    let incoming = clamp_incoming_updates_to_vv(
        build_verified_incoming_updates_from_credited(input.credited, input.peer_claims)?,
        local_vv,
    );
    let _ = replace_document_verified_attribution(tx, input.app_kind, input.local_id, &incoming)?;
    persist_queued_local_uncommitted_in_tx(tx, input.app_kind, input.local_id, input.local_author)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]

    use tearleads_client::ports::{SqlQuery, SqlValue};
    use tearleads_client::repos::document_attribution::{
        AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
        TransparencyProofCoords, list_document_verified_attribution,
        record_document_verified_attribution,
    };
    use tearleads_client::repos::history::{
        DocumentHistoryCheckpoint, save_history_checkpoint_cas,
    };
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;
    use crate::crdt::{
        create_document_with_peer_id, empty_version_vector, encode_version_vector,
        export_full_history_snapshot,
    };

    #[test]
    fn verify_backfill_skips_replace_when_local_committed_moved_ahead_mid_check() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();

        let signed = create_document_with_peer_id(10).unwrap();
        signed.get_text("text").insert(0, "Alice").unwrap();
        let signed_vv = encode_version_vector(&signed);

        let local = create_document_with_peer_id(20).unwrap();
        local
            .import(&export_full_history_snapshot(&signed).unwrap())
            .unwrap();
        local.get_text("text").insert(5, " Bob").unwrap();
        let local_vv = encode_version_vector(&local);
        let snap = export_full_history_snapshot(&local).unwrap();

        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, access_epoch, effective_access_level, committed_version, snapshot_end_version, updated_at) VALUES ('documents', 'loc-race', 'doc-race', 1, 'write', ?1, ?1, '2026-04-12T00:00:00Z')"#.to_owned(),
                bindings: vec![SqlValue::Text(local_vv.clone())],
            })
            .unwrap();
        let _ = save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: "loc-race".to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: local_vv,
                revision: "rev-1".to_owned(),
                updated_at: "2026-04-12T00:00:00Z".to_owned(),
            },
            None,
        )
        .unwrap();
        let _ = record_document_verified_attribution(
            &mut db,
            "documents",
            "loc-race",
            &[IncomingAttributionUpdate {
                update_id: "u-bob-concurrent".to_owned(),
                writer_user_id: "bob".to_owned(),
                writer_device_id: "dev-b".to_owned(),
                writer_key_fingerprint: "fp-b".to_owned(),
                authority_kind: AttributionAuthorityKind::Direct,
                signed_at: "2026-04-12T00:01:00Z".to_owned(),
                server_created_at: "2026-04-12T00:01:01Z".to_owned(),
                transparency: TransparencyProofCoords::default(),
                spans: vec![IncomingAttributionSpan::plain("20".to_owned(), 0, 4)],
            }],
        )
        .unwrap();

        let credited = vec![CreditedHistoryUpdate {
            created_at: "2026-04-12T00:00:01Z".to_owned(),
            partial_start_version_vector: empty_version_vector(),
            partial_end_version_vector: signed_vv,
            signed_at: "2026-04-12T00:00:00Z".to_owned(),
            update_id: "u-alice".to_owned(),
            writer_device_id: "dev-a".to_owned(),
            writer_key_fingerprint: "fp-a".to_owned(),
            writer_user_id: "alice".to_owned(),
        }];
        let report = build_verify_history_report(
            &mut db,
            &VerifyHistoryReportInput {
                app_kind: "documents",
                local_id: "loc-race",
                document_id: "doc-race",
                signed: &signed,
                stop_reason: None,
                credited: &credited,
                peer_claims: None,
                local_author: &LocalUncommittedAuthor::default(),
                served_update_count: 1,
                void_update_count: 0,
            },
        )
        .unwrap();
        assert_eq!(report["status"], "verified");

        // Concurrent pull's newer committed span for peer 20 must remain intact.
        let stored = list_document_verified_attribution(&mut db, "documents", "loc-race").unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].update_id, "u-bob-concurrent");
    }
}
