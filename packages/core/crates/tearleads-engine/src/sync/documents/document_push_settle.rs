//! Push-ack settlement, verified attribution persistence, bounded `409`
//! rekeying, and structured conflict handling for [`crate::sync::documents::document_push`].

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::document_attribution::LocalUncommittedAuthor;
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{rekey_queued_history_update, settle_queued_history_update};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_client::sync::settlement::{
    OutgoingSettlementDecision, OutgoingSettlementPass, settle_outgoing_pass_and_decide_rearm,
};


use crate::sync::SyncError;
use crate::sync::documents::document_attribution::{
    VerifiedSpanUpdateInput, build_verified_incoming_update,
    persist_queued_local_uncommitted_in_tx, record_document_verified_attribution_in_tx,
};
use crate::sync::documents::document_pull_settle::raise_committed_version;
use crate::sync::documents::document_push::{
    DocumentPushOutcome, DocumentPushRequest, MAX_PENDING_UPDATE_REKEY_COUNT, SentUpdateMeta,
};
use crate::sync::documents::document_sync_wire::{
    DocumentSyncConflictKind, DocumentSyncResponseWire, parse_document_sync_conflict,
};
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::{PeerRefusalKind, record_accepted_queued_own_peers};
use crate::transparency::VerifiedTransparencyCoordsCache;

pub(in crate::sync) fn settle_push_success<S: StoragePort + ?Sized>(
    storage: &mut S,
    req: &DocumentPushRequest<'_>,
    response: DocumentSyncResponseWire,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
    transparency_coords: Option<&VerifiedTransparencyCoordsCache>,
) -> Result<DocumentPushOutcome, SyncError> {
    let sent_set: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(
            sent_meta.iter().map(|meta| meta.update_id.clone()),
        );
    for acc_id in &response.accepted_outgoing_update_ids {
        if !sent_set.contains(acc_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "server acknowledged unsent outgoing update id {acc_id}"
            )));
        }
    }
    let echoed_created_at: tearleads_core::canonical::StringMap<&str> =
        tearleads_core::canonical::StringMap::from_pairs(
            response
                .updates
                .iter()
                .map(|u| (u.id.clone(), u.created_at.as_str())),
        );
    let local_author = LocalUncommittedAuthor {
        writer_user_id: req.writer_user_id.to_owned(),
        writer_device_id: req.writer_device_id.to_owned(),
        writer_key_fingerprint: sent_meta
            .first()
            .map(|m| m.writer_key_fingerprint.clone())
            .unwrap_or_default(),
    };
    let settled_count = run_in_savepoint(storage, "settle_push_success", |tx| {
        settle_push_in_tx(
            tx,
            req,
            &response,
            sent_meta,
            &echoed_created_at,
            &local_author,
            transparency_coords,
        )
    })?;
    // `OutgoingQueueMerge` requires `outgoing_update_count` to reflect all
    // queued local updates (`total_queued`, matching `syncRequest.ts`
    // `queuedUpdateCount`), so a 64-update / 16 MiB capped batch re-arms.
    let settlement = settle_outgoing_pass_and_decide_rearm(
        req.rekey_only_pass_count,
        OutgoingSettlementPass {
            exhausted_pending_update_count: 0,
            outgoing_update_count: u32::try_from(total_queued).unwrap_or(u32::MAX),
            rekeyed_update_count: 0,
            settled_update_count: settled_count,
        },
    );
    Ok(DocumentPushOutcome::Synced {
        response: Box::new(response),
        settled_count,
        settlement,
    })
}

fn settle_push_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    req: &DocumentPushRequest<'_>,
    response: &crate::sync::documents::document_sync_wire::DocumentSyncResponseWire,
    sent_meta: &[SentUpdateMeta],
    echoed_created_at: &tearleads_core::canonical::StringMap<&str>,
    local_author: &LocalUncommittedAuthor,
    transparency_coords: Option<&VerifiedTransparencyCoordsCache>,
) -> Result<u32, RepoError> {
    let existing_doc = get_document(tx, req.app_kind, req.local_id)?;
    if let Some(ref doc_row) = existing_doc
        && let Some(bound_doc_id) = doc_row.document_id.as_deref()
        && bound_doc_id != req.frontier.document_id
    {
        return Err(RepoError::InvalidInput(format!(
            "refusing to settle push for {} on local row ({}, {}) already bound to {bound_doc_id}",
            req.frontier.document_id, req.app_kind, req.local_id
        )));
    }
    record_accepted_queued_own_peers(
        tx,
        req.app_kind,
        req.local_id,
        &req.frontier.document_id,
        &response.accepted_outgoing_update_ids,
    )?;
    let mut count = 0_u32;
    let mut committed_vvs: Vec<&str> = Vec::new();
    let mut verified_incoming = Vec::with_capacity(response.accepted_outgoing_update_ids.len());
    let accepted_meta: Vec<&SentUpdateMeta> = response
        .accepted_outgoing_update_ids
        .iter()
        .filter_map(|acc_id| sent_meta.iter().find(|m| m.update_id == *acc_id))
        .collect();
    let verified_claims = if accepted_meta.is_empty() {
        None
    } else {
        resolve_push_peer_claims(tx, req, local_author, &accepted_meta)
    };
    for acc_id in &response.accepted_outgoing_update_ids {
        if settle_queued_history_update(tx, req.app_kind, req.local_id, acc_id)? {
            count = count.saturating_add(1);
        }
        if let Some(meta) = sent_meta.iter().find(|m| m.update_id == *acc_id) {
            committed_vvs.push(meta.partial_end_vv.as_str());
            let server_created_at = response
                .accepted_outgoing_update_created_at
                .as_deref()
                .and_then(|map| map.get(acc_id.as_str()))
                .map(String::as_str)
                .or_else(|| echoed_created_at.get(acc_id.as_str()).copied())
                .unwrap_or("");
            let update_coords = transparency_coords.map(|c| {
                c.get_for_update_or_doc_epoch(
                    &meta.update_id,
                    &req.frontier.document_id,
                    req.frontier.content_key_epoch,
                )
            });
            verified_incoming.push(build_verified_incoming_update(&VerifiedSpanUpdateInput {
                update_id: &meta.update_id,
                partial_start_vv: &meta.partial_start_vv,
                partial_end_vv: &meta.partial_end_vv,
                writer_user_id: &meta.writer_user_id,
                writer_device_id: &meta.writer_device_id,
                writer_key_fingerprint: &meta.writer_key_fingerprint,
                signed_at: &meta.signed_at,
                server_created_at,
                transparency: update_coords.as_ref(),
                peer_claims: verified_claims.as_ref(),
            })?);
        }
    }
    // Skip attribution writes when the local document and its queue were deleted
    // mid-push so an in-flight ack never leaves orphan attribution rows behind.
    if existing_doc.is_none() && count == 0 {
        return Ok(0);
    }
    if !verified_incoming.is_empty() {
        let _ = record_document_verified_attribution_in_tx(
            tx,
            req.app_kind,
            req.local_id,
            &verified_incoming,
        )?;
    }
    persist_queued_local_uncommitted_in_tx(tx, req.app_kind, req.local_id, local_author)?;
    if let Some(mut doc_row) = existing_doc {
        if response.commit_lsn_tracked
            && let Some(ref lsn) = response.commit_lsn
        {
            doc_row.last_commit_lsn = Some(lsn.clone());
        }
        raise_committed_version(&mut doc_row, &committed_vvs)?;
        req.now_iso.clone_into(&mut doc_row.updated_at);
        let _ = upsert_document(tx, &doc_row)?;
    }
    Ok(count)
}

#[inline(never)]
fn resolve_push_peer_claims<S: StoragePort + ?Sized>(
    tx: &mut S,
    req: &DocumentPushRequest<'_>,
    local_author: &LocalUncommittedAuthor,
    accepted_meta: &[&SentUpdateMeta],
) -> Option<
    tearleads_core::canonical::StringMap<tearleads_core::keying::document::SignedDocumentPeerClaim>,
> {
    let recon = super::tail_settlement::reconstruct_document_from_storage(
        tx,
        req.app_kind,
        req.local_id,
        1,
    )
    .ok()?;
    let mut keys = crate::sync::WriterKeyMap::new();
    if req.writer_public_key.len() == tearleads_core::pqc::ML_DSA87_PUBLIC_KEY_BYTES
        && !local_author.writer_user_id.is_empty()
        && !local_author.writer_key_fingerprint.is_empty()
    {
        let _ = keys.insert(
            super::document_sync_wire::WriterKeyIdentity::new(
                &local_author.writer_user_id,
                &local_author.writer_device_id,
                &local_author.writer_key_fingerprint,
            ),
            req.writer_public_key.to_vec(),
        );
    }
    if let Some(extra) = req.peer_signer_keys {
        for (id, pk) in extra {
            let _ = keys.insert(id.clone(), pk.clone());
        }
    }
    let mut ranges = accepted_meta
        .iter()
        .map(|m| (m.partial_start_vv.as_str(), m.partial_end_vv.as_str()));
    let verified = super::peer_claim::resolve_verified_peer_claims_for_ranges(
        &recon.doc,
        &req.frontier.document_id,
        &mut ranges,
        &keys,
    );
    (!verified.is_empty()).then_some(verified)
}

#[inline(never)]
pub(in crate::sync) fn rekey_sent_updates_after_conflict<
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
>(
    storage: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    rekey_only_pass_count: u32,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
) -> Result<(u32, OutgoingSettlementDecision), SyncError> {
    let mut rekey_plan: Vec<(&str, String)> = Vec::new();
    let mut exhausted = 0_u32;
    for meta in sent_meta {
        if meta.rekey_count >= MAX_PENDING_UPDATE_REKEY_COUNT {
            exhausted = exhausted.saturating_add(1);
            continue;
        }
        rekey_plan.push((meta.update_id.as_str(), random_uuid_v4(rng)?));
    }
    let rekeyed = run_in_savepoint(storage, "rekey_push_conflict", |tx| {
        let mut rekeyed_count = 0_u32;
        for (old_id, fresh_id) in &rekey_plan {
            if rekey_queued_history_update(tx, app_kind, local_id, old_id, fresh_id)? {
                rekeyed_count = rekeyed_count.saturating_add(1);
            }
        }
        Ok(rekeyed_count)
    })?;
    let settlement = settle_outgoing_pass_and_decide_rearm(
        rekey_only_pass_count,
        OutgoingSettlementPass {
            exhausted_pending_update_count: exhausted,
            outgoing_update_count: u32::try_from(total_queued).unwrap_or(u32::MAX),
            rekeyed_update_count: rekeyed,
            settled_update_count: 0,
        },
    );
    Ok((rekeyed, settlement))
}

/// What the push comes to if the server refused it with `err`. Returns `err` if this
/// device has no answer to it.
pub(in crate::sync) fn settle_push_refusal<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    req: &DocumentPushRequest<'_>,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
    err: SyncError,
) -> Result<DocumentPushOutcome, SyncError> {
    let SyncError::HttpStatus(http) = &err else {
        return Err(err);
    };
    match (http.status, http.code.as_deref()) {
        (400, Some("document_sync_content_key_epoch_ahead")) => {
            Ok(DocumentPushOutcome::ContentKeyEpochAhead)
        }
        (404, Some("document_not_found")) => Ok(DocumentPushOutcome::AuthoritativeNotFound),
        (409, code) => {
            let conflict = parse_document_sync_conflict(code, http.body.as_ref())?;
            handle_push_conflict(storage, rng, req, sent_meta, total_queued, conflict)
        }
        _ => Err(err),
    }
}

fn handle_push_conflict<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    req: &DocumentPushRequest<'_>,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
    conflict: DocumentSyncConflictKind,
) -> Result<DocumentPushOutcome, SyncError> {
    match conflict {
        DocumentSyncConflictKind::UpdateIdConflict => {
            let (rekeyed, settlement) = rekey_sent_updates_after_conflict(
                storage,
                rng,
                req.app_kind,
                req.local_id,
                req.rekey_only_pass_count,
                sent_meta,
                total_queued,
            )?;
            Ok(DocumentPushOutcome::RekeyedForRetry {
                rekeyed_count: rekeyed,
                settlement,
            })
        }
        DocumentSyncConflictKind::PeerOwned { peer_frontiers } => {
            Ok(DocumentPushOutcome::PeerRefusal {
                kind: PeerRefusalKind::PeerOwned,
                peer_frontiers,
            })
        }
        DocumentSyncConflictKind::DependencyUncommitted { peer_frontiers } => {
            Ok(DocumentPushOutcome::PeerRefusal {
                kind: PeerRefusalKind::DependencyUncommitted,
                peer_frontiers,
            })
        }
        DocumentSyncConflictKind::StateStale { principal_heads } => {
            Ok(DocumentPushOutcome::StateStale { principal_heads })
        }
        other => Ok(DocumentPushOutcome::Conflict(other)),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]

    use serde_json::json;
    use tearleads_client::ports::SqlQuery;
    use tearleads_client::repos::document_attribution::{
        AttributionAuthorityKind, list_document_verified_attribution,
    };
    use tearleads_client::schema::ensure_full_database_schema;
    use tearleads_sqlite::NativeSqliteConnection;
    use zeroize::Zeroizing;

    use super::*;
    use crate::crdt::{create_document_with_peer_id, empty_version_vector, encode_version_vector};
    use crate::sync::document_sync_wire::DocumentPullFrontier;

    fn run_settle_case(
        accepted_created_at: Option<&str>,
        seed_document: bool,
    ) -> Vec<tearleads_client::repos::document_attribution::VerifiedAttributionSpan> {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1000).unwrap();
        if seed_document {
            let _ = db
                .exec(&SqlQuery {
                    sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, updated_at)
                            VALUES ('documents', 'loc-1', 'doc-1', '2026-04-10T00:00:00.000Z')"#
                        .to_owned(),
                    bindings: Vec::new(),
                })
                .unwrap();
        }
        let doc = create_document_with_peer_id(55).unwrap();
        doc.get_text("text").insert(0, "abc").unwrap();
        let start_vv = empty_version_vector();
        let end_vv = encode_version_vector(&doc);
        let frontier = DocumentPullFrontier {
            document_id: "doc-1".to_owned(),
            content_key_epoch: 1,
            expected_link_set_manifest_hash: "m".to_owned(),
            expected_target_hash: "t".to_owned(),
            local_version_vector: Some(end_vv.clone()),
            max_page_updates: None,
            min_lsn: None,
            processed_through_update_id: None,
            pull_cursor: None,
        };
        let req = DocumentPushRequest {
            app_kind: "documents",
            local_id: "loc-1",
            organization_id: "org-1",
            frontier: &frontier,
            current_dek: Zeroizing::new([0_u8; 32]),
            authorizing_container_path_refs: &json!([]),
            dependency_manifest_hashes: &[],
            content_key_bundle: None,
            peer_signer_keys: None,
            writer_user_id: "alice",
            writer_device_id: "device:d1:h1",
            writer_public_key: &[],
            writer_secret_key: Zeroizing::new(Vec::new()),
            rekey_only_pass_count: 0,
            now_iso: "2099-01-01T00:00:00.000Z", // skewed client clock
        };
        let sent_meta = vec![SentUpdateMeta {
            update_id: "u-1".to_owned(),
            rekey_count: 0,
            partial_start_vv: start_vv,
            partial_end_vv: end_vv,
            writer_user_id: "alice".to_owned(),
            writer_device_id: "device:d1:h1".to_owned(),
            writer_key_fingerprint: "fp-a".to_owned(),
            signed_at: "2099-01-01T00:00:00.000Z".to_owned(),
        }];
        let mut resp = json!({
            "documentId": "doc-1",
            "commitLsn": "0/1",
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": ["u-1"],
            "contentKeyBundles": [],
            "updates": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": null,
                "throughUpdateCount": 1,
                "throughUpdateId": "u-1",
            },
        });
        if let Some(ts) = accepted_created_at {
            resp.as_object_mut().unwrap().insert(
                "acceptedOutgoingUpdateCreatedAt".to_owned(),
                json!({ "u-1": ts }),
            );
        }
        let response = crate::sync::documents::document_sync_wire::parse_document_sync_response(
            &resp, "doc-1", 1,
        )
        .unwrap();
        let _ = settle_push_success(&mut db, &req, response, &sent_meta, 1, None).unwrap();
        list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap()
    }

    #[test]
    fn push_ack_uses_server_created_at_and_never_client_clock() {
        let with_ts = run_settle_case(Some("2026-04-10T12:34:56.000Z"), true);
        assert_eq!(with_ts.len(), 1);
        assert_eq!(with_ts[0].authority_kind, AttributionAuthorityKind::Direct);
        assert_eq!(with_ts[0].server_created_at, "2026-04-10T12:34:56.000Z");

        let without_ts = run_settle_case(None, true);
        assert_eq!(without_ts.len(), 1);
        assert_eq!(without_ts[0].server_created_at, "");
    }

    #[test]
    fn push_ack_skips_attribution_when_document_deleted_mid_push() {
        let rows = run_settle_case(Some("2026-04-10T12:34:56.000Z"), false);
        assert!(
            rows.is_empty(),
            "in-flight push ack for a deleted document must not leave orphan attribution rows"
        );
    }
}
