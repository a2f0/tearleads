//! Outgoing queued update encryption & submission (`POST /documents/{id}/sync`),
//! `OutgoingQueueMerge` settlement, bounded `409` rekeying, and structured
//! `409`/`400`/`404` conflict classification.

use serde_json::{Map, Value};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    HistoryUpdateState, list_queued_history_updates, rekey_queued_history_update,
    settle_queued_history_update,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_client::sync::settlement::{
    OutgoingSettlementDecision, OutgoingSettlementPass, settle_outgoing_pass_and_decide_rearm,
};
use zeroize::Zeroizing;

use crate::crdt::{decode_base64, get_import_blob_metadata, merge_version_vectors};

use super::crypto_records::{DocumentUpdateRecordMeta, encrypt_document_loro_update};
pub use super::document_push_seed::{FrozenInitialSeed, snapshot_initial_seed_for_local_doc};
pub(crate) use super::document_push_seed::{
    InitialSeedUpdateInput, build_initial_seed_update_for_local_doc,
    settle_committed_initial_seed_update,
};
use super::document_sync_wire::{
    DocumentOutgoingUpdateWire, DocumentPeerFrontier, DocumentPullFrontier,
    DocumentSyncConflictKind, DocumentSyncResponseWire, MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    MAX_DOCUMENT_SYNC_REQUEST_BYTES, parse_document_sync_conflict, parse_document_sync_response,
};
pub use super::document_write::{
    DocumentCreateAck, SignedWriteHeader, WriteHeaderSignInput, create_document_on_server,
    random_uuid_v4, sign_write_header,
};
use super::http::SyncHttpClient;
use super::tail_settlement::{PeerRefusalKind, record_accepted_queued_own_peers};
use super::{SyncError, validate_path_segment};

/// Maximum per-row rekey attempts before treating an update ID conflict as exhausted.
pub const MAX_PENDING_UPDATE_REKEY_COUNT: i64 = 5;

/// Parameters for [`push_queued_document_updates`].
pub struct DocumentPushRequest<'a> {
    /// Local document `app_kind`.
    pub app_kind: &'a str,
    /// Local document `local_id`.
    pub local_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Pull frontier for the sync request.
    pub frontier: &'a DocumentPullFrontier,
    /// Current 32-byte document DEK for `frontier.content_key_epoch`.
    pub current_dek: Zeroizing<[u8; 32]>,
    /// Authorizing container path refs JSON (`authorizingContainerPathRefs`).
    pub authorizing_container_path_refs: &'a Value,
    /// Container manifest hashes cited in each update's `WriteHeader`.
    pub dependency_manifest_hashes: &'a [String],
    /// Writer user ID.
    pub writer_user_id: &'a str,
    /// Writer device ID.
    pub writer_device_id: &'a str,
    /// Writer ML-DSA-87 public key (`2,592` bytes).
    pub writer_public_key: &'a [u8],
    /// Writer ML-DSA-87 secret key (`4,896` bytes).
    pub writer_secret_key: Zeroizing<Vec<u8>>,
    /// Optional `contentKeyBundle` request payload when rotating/opening epoch.
    pub content_key_bundle: Option<&'a Value>,
    /// Current consecutive rekey-only pass counter on this lane.
    pub rekey_only_pass_count: u32,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for DocumentPushRequest<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocumentPushRequest")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("organization_id", &self.organization_id)
            .field("document_id", &self.frontier.document_id)
            .field("current_dek", &"[REDACTED]")
            .field("writer_secret_key", &"[REDACTED]")
            .finish()
    }
}

/// Typed outcome of [`push_queued_document_updates`].
#[derive(Debug, Clone)]
pub enum DocumentPushOutcome {
    /// No queued updates existed locally.
    NothingQueued,
    /// Push succeeded (`200`); accepted updates were settled locally.
    Synced {
        /// Validated response (may also carry pulled peer updates).
        response: DocumentSyncResponseWire,
        /// Count of queued rows settled locally.
        settled_count: u32,
        /// Settlement re-arm decision (`OutgoingQueueMerge.tla`).
        settlement: OutgoingSettlementDecision,
    },
    /// `409 document_sync_update_id_conflict`: queued IDs were rekeyed locally.
    RekeyedForRetry {
        /// Number of queued rows rekeyed to fresh `UUIDv4` values.
        rekeyed_count: u32,
        /// Settlement re-arm decision (caps consecutive rekey-only passes at 3).
        settlement: OutgoingSettlementDecision,
    },
    /// `409 document_sync_peer_owned` or `document_sync_dependency_uncommitted`.
    PeerRefusal {
        /// Peer refusal rule.
        kind: PeerRefusalKind,
        /// Committed peer frontiers named by the server.
        peer_frontiers: Vec<DocumentPeerFrontier>,
    },
    /// `409 document_sync_state_stale`: caller must refresh projection and replan.
    StateStale {
        /// Optional stale principal heads named by the server.
        principal_heads: Vec<Value>,
    },
    /// `409 document_sync_descendant_rekeys_required` or generic `document_sync_conflict`.
    Conflict(DocumentSyncConflictKind),
    /// `400 document_sync_content_key_epoch_ahead`: refresh projection once and
    /// retry only if server actually reports an older epoch.
    ContentKeyEpochAhead,
    /// Authoritative `404 document_not_found` (bare 404 is returned as `Err`).
    AuthoritativeNotFound,
}

pub(super) type SentUpdateMeta = (String, i64, String);

/// Encrypts, signs, and pushes queued updates for `(app_kind, local_id)` via
/// `POST /documents/{documentId}/sync`, obeying the 64-update and `16 MiB`
/// serialized byte ceilings, settling accepted IDs, and handling `409`/`400`/`404`.
///
/// # Errors
/// Returns [`SyncError`] on non-recoverable HTTP errors (including bare `404`),
/// crypto/signing failure, protocol violation, or SQLite failure.
pub fn push_queued_document_updates<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    req: &DocumentPushRequest<'_>,
) -> Result<DocumentPushOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(&req.frontier.document_id, "documentId")?;
    if req.frontier.pull_cursor.is_some() {
        return Err(SyncError::protocol(
            "continued pulls with pullCursor must be read-only",
        ));
    }

    let queued = list_queued_history_updates(storage, req.app_kind, req.local_id)?;
    if queued.is_empty() {
        return Ok(DocumentPushOutcome::NothingQueued);
    }

    let (outgoing_wires, sent_meta) = encrypt_outgoing_batch(crypto, rng, req, &queued)?;
    let body_val = build_push_body(req, &outgoing_wires)?;
    let path = format!("/documents/{}/sync", req.frontier.document_id);

    match client.post_json(&path, Some(&body_val), true) {
        Ok(resp_val) => settle_push_success(storage, req, &resp_val, &sent_meta, queued.len()),
        Err(SyncError::HttpStatus(http))
            if http.status == 400
                && http.code.as_deref() == Some("document_sync_content_key_epoch_ahead") =>
        {
            Ok(DocumentPushOutcome::ContentKeyEpochAhead)
        }
        Err(SyncError::HttpStatus(http))
            if http.status == 404 && http.code.as_deref() == Some("document_not_found") =>
        {
            Ok(DocumentPushOutcome::AuthoritativeNotFound)
        }
        Err(SyncError::HttpStatus(ref http)) if http.status == 409 => handle_push_conflict(
            storage,
            rng,
            req,
            &sent_meta,
            queued.len(),
            http.code.as_deref(),
            http.body.as_ref(),
        ),
        Err(err) => Err(err),
    }
}

pub(super) fn encrypt_outgoing_batch<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    req: &DocumentPushRequest<'_>,
    queued: &[tearleads_client::repos::history::DocumentHistoryUpdate],
) -> Result<(Vec<DocumentOutgoingUpdateWire>, Vec<SentUpdateMeta>), SyncError> {
    let mut outgoing_wires = Vec::new();
    let mut sent_meta = Vec::new();
    let mut approx_bytes = 4_096_usize;

    for row in queued.iter().take(MAX_DOCUMENT_SYNC_OUTGOING_UPDATES) {
        let (update_id, rekey_count) = match &row.state {
            HistoryUpdateState::QueuedLocal {
                update_id,
                rekey_count,
                ..
            }
            | HistoryUpdateState::Outbox {
                update_id,
                rekey_count,
                ..
            } => (update_id.clone(), *rekey_count),
            HistoryUpdateState::SettledTail { .. } => continue,
        };
        let raw_bytes = Zeroizing::new(decode_base64(&row.update_data)?);
        let blob_meta = get_import_blob_metadata(&raw_bytes)?;
        let enc = encrypt_document_loro_update(
            crypto,
            rng,
            &req.current_dek,
            &DocumentUpdateRecordMeta {
                organization_id: req.organization_id,
                document_id: &req.frontier.document_id,
                content_key_epoch: req.frontier.content_key_epoch,
                update_id: &update_id,
                partial_start_vv: &blob_meta.partial_start_version_vector,
                partial_end_vv: &blob_meta.partial_end_version_vector,
                dependency_vv: &blob_meta.dependency_version_vector,
            },
            &raw_bytes,
        )?;
        let signed_hdr = sign_write_header(
            rng,
            &WriteHeaderSignInput {
                organization_id: req.organization_id,
                object_kind: "document",
                object_id: &req.frontier.document_id,
                access_manifest_hash: &req.frontier.expected_link_set_manifest_hash,
                content_key_epoch: req.frontier.content_key_epoch,
                target_hash: &req.frontier.expected_target_hash,
                content_record_id: &update_id,
                nonce_domain_hash: &enc.nonce_domain_hash,
                metadata_hash: &enc.metadata_hash,
                ciphertext_hash: &enc.ciphertext_hash,
                dependency_manifest_hashes: req.dependency_manifest_hashes,
                writer_user_id: req.writer_user_id,
                writer_device_id: req.writer_device_id,
                writer_public_key: req.writer_public_key,
                signed_at: req.now_iso,
            },
            &req.writer_secret_key,
        )?;
        let wire = DocumentOutgoingUpdateWire {
            id: update_id.clone(),
            dependency_version_vector: blob_meta.dependency_version_vector,
            partial_start_version_vector: blob_meta.partial_start_version_vector,
            partial_end_version_vector: blob_meta.partial_end_version_vector.clone(),
            plaintext_hash: enc.plaintext_hash,
            encrypted_data: enc.encrypted_data,
            write_header: signed_hdr.header_json,
        };
        let wire_size = serde_json::to_vec(&wire.to_json())
            .map_err(|e| SyncError::Protocol(format!("failed to serialize outgoing update: {e}")))?
            .len();
        if !outgoing_wires.is_empty()
            && approx_bytes.saturating_add(wire_size) > MAX_DOCUMENT_SYNC_REQUEST_BYTES
        {
            break;
        }
        approx_bytes = approx_bytes.saturating_add(wire_size);
        outgoing_wires.push(wire);
        sent_meta.push((update_id, rekey_count, blob_meta.partial_end_version_vector));
    }
    Ok((outgoing_wires, sent_meta))
}

pub(super) fn build_push_body(
    req: &DocumentPushRequest<'_>,
    outgoing_wires: &[DocumentOutgoingUpdateWire],
) -> Result<Value, SyncError> {
    let mut body = Map::new();
    req.frontier.write_fields_into(&mut body)?;
    body.insert(
        "outgoingUpdates".to_owned(),
        Value::Array(
            outgoing_wires
                .iter()
                .map(DocumentOutgoingUpdateWire::to_json)
                .collect(),
        ),
    );
    body.insert(
        "authorizingContainerPathRefs".to_owned(),
        req.authorizing_container_path_refs.clone(),
    );
    if let Some(bundle) = req.content_key_bundle {
        body.insert("contentKeyBundle".to_owned(), bundle.clone());
    }
    let body_val = Value::Object(body);
    let body_bytes = serde_json::to_vec(&body_val)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize push body: {e}")))?;
    if body_bytes.len() > MAX_DOCUMENT_SYNC_REQUEST_BYTES {
        return Err(SyncError::protocol(
            "serialized outgoing document sync request exceeds 16 MiB ceiling",
        ));
    }
    Ok(body_val)
}

pub(super) fn settle_push_success<S: StoragePort + ?Sized>(
    storage: &mut S,
    req: &DocumentPushRequest<'_>,
    resp_val: &Value,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
) -> Result<DocumentPushOutcome, SyncError> {
    let response = parse_document_sync_response(
        resp_val,
        &req.frontier.document_id,
        req.frontier.content_key_epoch,
    )?;
    let sent_set: tearleads_core::canonical::StringSet =
        tearleads_core::canonical::StringSet::from_iter(
            sent_meta.iter().map(|(id, _, _)| id.clone()),
        );
    for acc_id in &response.accepted_outgoing_update_ids {
        if !sent_set.contains(acc_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "server acknowledged unsent outgoing update id {acc_id}"
            )));
        }
    }
    let settled_count = run_in_savepoint(storage, "settle_push_success", |tx| {
        record_accepted_queued_own_peers(
            tx,
            req.app_kind,
            req.local_id,
            &req.frontier.document_id,
            &response.accepted_outgoing_update_ids,
        )?;
        let mut count = 0_u32;
        let mut committed_vvs: Vec<&str> = Vec::new();
        for acc_id in &response.accepted_outgoing_update_ids {
            if settle_queued_history_update(tx, req.app_kind, req.local_id, acc_id)? {
                count = count.saturating_add(1);
            }
            if let Some((_, _, end_vv)) = sent_meta.iter().find(|(id, _, _)| id == acc_id) {
                committed_vvs.push(end_vv.as_str());
            }
        }
        if let Some(mut doc_row) = get_document(tx, req.app_kind, req.local_id)? {
            if let Some(bound_doc_id) = doc_row.document_id.as_deref()
                && bound_doc_id != req.frontier.document_id
            {
                return Err(RepoError::InvalidInput(format!(
                    "refusing to settle push for {} on local row ({}, {}) already bound to {bound_doc_id}",
                    req.frontier.document_id, req.app_kind, req.local_id
                )));
            }
            if response.commit_lsn_tracked
                && let Some(ref lsn) = response.commit_lsn
            {
                doc_row.last_commit_lsn = Some(lsn.clone());
            }
            if !committed_vvs.is_empty() {
                let mut all_vvs = Vec::with_capacity(committed_vvs.len() + 1);
                if let Some(prev) = doc_row.committed_version.as_deref() {
                    all_vvs.push(prev);
                }
                all_vvs.extend(committed_vvs);
                let merged = merge_version_vectors(&all_vvs).map_err(|err| {
                    RepoError::corrupt_row("documents", "committed_version", err.to_string())
                })?;
                doc_row.committed_version = Some(merged);
            }
            req.now_iso.clone_into(&mut doc_row.updated_at);
            let _ = upsert_document(tx, &doc_row)?;
        }
        Ok(count)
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
        response,
        settled_count,
        settlement,
    })
}

#[inline(never)]
pub(super) fn rekey_sent_updates_after_conflict<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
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
    for (old_id, rekey_count, _) in sent_meta {
        if *rekey_count >= MAX_PENDING_UPDATE_REKEY_COUNT {
            exhausted = exhausted.saturating_add(1);
            continue;
        }
        rekey_plan.push((old_id.as_str(), random_uuid_v4(rng)?));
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

pub(super) fn handle_push_conflict<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    req: &DocumentPushRequest<'_>,
    sent_meta: &[SentUpdateMeta],
    total_queued: usize,
    code: Option<&str>,
    body: Option<&Value>,
) -> Result<DocumentPushOutcome, SyncError> {
    match parse_document_sync_conflict(code, body)? {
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
