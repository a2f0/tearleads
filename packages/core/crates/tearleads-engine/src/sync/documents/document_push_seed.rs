//! Initial seed update preparation and settlement for `POST /documents`
//! (`initialSync`) and `POST /containers` (`initialMetadataSync`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort, StoragePort};
use tearleads_client::repos::document_attribution::{
    TransparencyProofCoords, record_document_verified_attribution,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    HistoryUpdateState, list_queued_history_updates, mark_queued_history_updates_push_attempted,
    settle_queued_history_update,
};
use tearleads_client::repos::verdicts::{
    record_committed_seed_progress, record_document_own_peers,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroizing;

use crate::crdt::{
    decode_base64, empty_version_vector, get_import_blob_metadata, merge_version_vectors,
};

use crate::sync::SyncError;
use crate::sync::documents::document_attribution::{
    VerifiedSpanUpdateInput, build_verified_incoming_update,
};
use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_sync_wire::{
    DocumentOutgoingUpdateWire, MAX_DOCUMENT_SYNC_REQUEST_BYTES,
};
use crate::sync::documents::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::documents::tail_settlement::extract_span_peer_ids;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_records::{DocumentUpdateRecordMeta, encrypt_document_loro_update};
use crate::sync::mutations::ContainerMutationAuthor;
use crate::sync::transport::remote_reset_plans::is_recovery_outbox_row_id;

impl crate::sync::documents::document_push::DocumentPushOutcome {
    /// Short variant label for diagnostics without formatting nested wire payloads.
    #[must_use]
    pub const fn kind_name(&self) -> &'static str {
        match self {
            Self::NothingQueued => "NothingQueued",
            Self::Synced { .. } => "Synced",
            Self::RekeyedForRetry { .. } => "RekeyedForRetry",
            Self::PeerRefusal { .. } => "PeerRefusal",
            Self::StateStale { .. } => "StateStale",
            Self::Conflict(_) => "Conflict",
            Self::ContentKeyEpochAhead => "ContentKeyEpochAhead",
            Self::AuthoritativeNotFound => "AuthoritativeNotFound",
        }
    }
}

/// Verified header metadata carried by a prepared initial seed update so
/// `settle_committed_initial_seed_update` can persist its attribution span.
pub(crate) struct CommittedSeedAttribution {
    pub(crate) partial_start_vv: String,
    pub(crate) writer_user_id: String,
    pub(crate) writer_device_id: String,
    pub(crate) writer_key_fingerprint: String,
    pub(crate) writer_public_key: Vec<u8>,
    pub(crate) signed_at: String,
    pub(crate) server_created_at: String,
    pub(crate) transparency: TransparencyProofCoords,
}

/// Prepared single initial seed update ready to attach as `initialSync` /
/// `initialMetadataSync` on a create request.
pub(crate) struct PreparedInitialSeedUpdate {
    pub(crate) update_id: String,
    pub(crate) partial_start_vv: String,
    pub(crate) frontier_vv: String,
    pub(crate) writer_user_id: String,
    pub(crate) writer_device_id: String,
    pub(crate) writer_key_fingerprint: String,
    pub(crate) writer_public_key: Vec<u8>,
    pub(crate) signed_at: String,
    pub(crate) recovery_republish: bool,
    pub(crate) wire_json: Value,
}

impl PreparedInitialSeedUpdate {
    pub(crate) fn to_initial_sync_json(&self) -> Value {
        let mut obj = crate::json_obj! { "outgoingUpdates": crate::json_arr![&self.wire_json] };
        if self.recovery_republish
            && let Some(map) = obj.as_object_mut()
        {
            map.insert("recoveryRepublish".to_owned(), Value::Bool(true));
        }
        obj
    }

    pub(crate) fn to_committed_attribution(
        &self,
        server_created_at: &str,
        transparency: TransparencyProofCoords,
    ) -> CommittedSeedAttribution {
        CommittedSeedAttribution {
            partial_start_vv: self.partial_start_vv.clone(),
            writer_user_id: self.writer_user_id.clone(),
            writer_device_id: self.writer_device_id.clone(),
            writer_key_fingerprint: self.writer_key_fingerprint.clone(),
            writer_public_key: self.writer_public_key.clone(),
            signed_at: self.signed_at.clone(),
            server_created_at: server_created_at.to_owned(),
            transparency,
        }
    }
}

/// Immutable snapshot of the sole queued local update captured when a
/// tape-replayed document promotion starts, preventing concurrent edits during
/// the in-flight `POST /documents` HTTP call from causing tape divergence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenInitialSeed {
    /// Queued history update ID.
    pub update_id: String,
    /// Base64-encoded Loro update payload.
    pub update_data_base64: String,
    /// Whether this queued seed is a pre-purge billing-recovery republish.
    pub recovery_republish: bool,
}

/// Captures the sole queued local history update eligible to ride
/// `POST /documents` `initialSync`, or `None` when zero or multiple updates are queued.
///
/// # Errors
/// Returns [`SyncError`] on SQLite read failure.
pub fn snapshot_initial_seed_for_local_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<FrozenInitialSeed>, SyncError> {
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    if queued.len() != 1 {
        return Ok(None);
    }
    let Some(row) = queued.first() else {
        return Ok(None);
    };
    let update_id = match &row.state {
        HistoryUpdateState::QueuedLocal { update_id, .. }
        | HistoryUpdateState::Outbox { update_id, .. } => update_id.clone(),
        HistoryUpdateState::SettledTail { .. } => return Ok(None),
    };
    Ok(Some(FrozenInitialSeed {
        update_id,
        update_data_base64: row.update_data.clone(),
        recovery_republish: is_recovery_outbox_row_id(&row.id),
    }))
}

/// Frozen initial seed override captured before an in-flight create request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FrozenSeedOverride<'a> {
    /// Snapshot was captured and found no single eligible seed update.
    Empty,
    /// Snapshot captured this sole eligible seed update.
    Captured(&'a FrozenInitialSeed),
}

impl<'a> FrozenSeedOverride<'a> {
    pub(crate) const fn from_option(seed: Option<&'a FrozenInitialSeed>) -> Self {
        match seed {
            Some(frozen) => Self::Captured(frozen),
            None => Self::Empty,
        }
    }
}

pub(crate) struct InitialSeedUpdateInput<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) document_dek: &'a [u8; 32],
    pub(crate) link_set_manifest_hash: &'a str,
    pub(crate) target_hash: &'a str,
    pub(crate) dependency_manifest_hashes: &'a [String],
    pub(crate) author: &'a ContainerMutationAuthor,
    pub(crate) now_iso: &'a str,
    pub(crate) create_request_bytes: usize,
    pub(crate) frozen_seed: Option<FrozenSeedOverride<'a>>,
}

/// Encrypts and signs the sole queued local update for `(app_kind, local_id)`
/// so it can ride the document or container+metadata create request. Returns
/// `Ok(None)` when zero or multiple updates are queued or when the seeded
/// request would approach `MAX_DOCUMENT_SYNC_REQUEST_BYTES`.
pub(crate) fn build_initial_seed_update_for_local_doc<S, C, R>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    input: &InitialSeedUpdateInput<'_>,
) -> Result<Option<PreparedInitialSeedUpdate>, SyncError>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let live_snapshot;
    let snap = match input.frozen_seed {
        Some(FrozenSeedOverride::Captured(frozen)) => frozen,
        Some(FrozenSeedOverride::Empty) => return Ok(None),
        None => {
            live_snapshot =
                snapshot_initial_seed_for_local_doc(storage, input.app_kind, input.local_id)?;
            let Some(s) = live_snapshot.as_ref() else {
                return Ok(None);
            };
            s
        }
    };
    let update_id = snap.update_id.clone();
    let raw_bytes = Zeroizing::new(decode_base64(&snap.update_data_base64)?);
    let blob_meta = get_import_blob_metadata(&raw_bytes)?;
    let enc = encrypt_document_loro_update(
        crypto,
        rng,
        input.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: input.organization_id,
            document_id: input.document_id,
            content_key_epoch: 1,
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
            organization_id: input.organization_id,
            object_kind: "document",
            object_id: input.document_id,
            access_manifest_hash: input.link_set_manifest_hash,
            content_key_epoch: 1,
            target_hash: input.target_hash,
            content_record_id: &update_id,
            nonce_domain_hash: &enc.nonce_domain_hash,
            metadata_hash: &enc.metadata_hash,
            ciphertext_hash: &enc.ciphertext_hash,
            dependency_manifest_hashes: input.dependency_manifest_hashes,
            writer_user_id: &input.author.signer_user_id,
            writer_device_id: &input.author.signer_device_id,
            writer_public_key: &input.author.signer_public_key,
            signed_at: input.now_iso,
        },
        &input.author.signer_secret_key,
    )?;
    let writer_key_fingerprint = signed_hdr
        .header_json
        .get("writerKeyFingerprint")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let wire = DocumentOutgoingUpdateWire {
        id: update_id.clone(),
        dependency_version_vector: blob_meta.dependency_version_vector,
        partial_start_version_vector: blob_meta.partial_start_version_vector.clone(),
        partial_end_version_vector: blob_meta.partial_end_version_vector.clone(),
        plaintext_hash: enc.plaintext_hash,
        encrypted_data: enc.encrypted_data,
        write_header: signed_hdr.header_json,
    };
    let wire_json = wire.to_json();
    let wire_bytes = serde_json::to_vec(&wire_json)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize seed update: {e}")))?
        .len();
    if input
        .create_request_bytes
        .saturating_add(wire_bytes)
        .saturating_add(8_192)
        > MAX_DOCUMENT_SYNC_REQUEST_BYTES
    {
        return Ok(None);
    }
    mark_queued_history_updates_push_attempted(
        storage,
        input.app_kind,
        input.local_id,
        std::slice::from_ref(&update_id),
    )?;
    Ok(Some(PreparedInitialSeedUpdate {
        update_id,
        partial_start_vv: blob_meta.partial_start_version_vector,
        frontier_vv: blob_meta.partial_end_version_vector,
        writer_user_id: input.author.signer_user_id.clone(),
        writer_device_id: input.author.signer_device_id.clone(),
        writer_key_fingerprint,
        writer_public_key: input.author.signer_public_key.clone(),
        signed_at: input.now_iso.to_owned(),
        recovery_republish: snap.recovery_republish,
        wire_json,
    }))
}

/// Parameters for settling an acknowledged initial seed update in SQLite.
pub(crate) struct CommittedSeedSettlement<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: DocumentId<'a>,
    pub(crate) seed_update_id: &'a str,
    pub(crate) frontier_vv: &'a str,
    pub(crate) commit_lsn: Option<&'a str>,
    pub(crate) attribution: Option<&'a CommittedSeedAttribution>,
    pub(crate) record_own_peers: bool,
    pub(crate) now_iso: &'a str,
}

impl<'a> CommittedSeedSettlement<'a> {
    #[inline]
    pub(crate) fn for_seed(
        app_kind: &'a str,
        local_id: &'a str,
        document_id: DocumentId<'a>,
        seed: &'a PreparedInitialSeedUpdate,
        commit_lsn: Option<&'a str>,
        attribution: Option<&'a CommittedSeedAttribution>,
        now_iso: &'a str,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            seed_update_id: &seed.update_id,
            frontier_vv: &seed.frontier_vv,
            commit_lsn,
            attribution,
            record_own_peers: !seed.recovery_republish,
            now_iso,
        }
    }
}

/// Settles an acknowledged initial seed update in SQLite (`document_sync_progress`,
/// `document_history_updates`, `document_verified_attribution`, and
/// `documents.committed_version` / `last_commit_lsn`).
pub(crate) fn settle_committed_initial_seed_update<S: StoragePort + ?Sized>(
    storage: &mut S,
    s: &CommittedSeedSettlement<'_>,
) -> Result<(), SyncError> {
    let document_id = s.document_id.as_str();
    run_in_savepoint(storage, "settle_initial_seed_update", |tx| {
        record_committed_seed_progress(
            tx,
            s.app_kind,
            s.local_id,
            document_id,
            s.seed_update_id,
            s.frontier_vv,
            DOCUMENT_VERDICT_JUDGE,
        )?;
        if s.record_own_peers {
            let seed_peers = extract_span_peer_ids(&empty_version_vector(), s.frontier_vv);
            if !seed_peers.is_empty() {
                record_document_own_peers(tx, s.app_kind, s.local_id, document_id, &seed_peers)?;
            }
        }
        let _ = settle_queued_history_update(tx, s.app_kind, s.local_id, s.seed_update_id)?;
        if let Some(attr) = s.attribution {
            let verified_claims =
                resolve_seed_peer_claims(tx, s.app_kind, s.local_id, document_id, attr);
            let incoming = build_verified_incoming_update(&VerifiedSpanUpdateInput {
                update_id: s.seed_update_id,
                partial_start_vv: &attr.partial_start_vv,
                partial_end_vv: s.frontier_vv,
                writer_user_id: &attr.writer_user_id,
                writer_device_id: &attr.writer_device_id,
                writer_key_fingerprint: &attr.writer_key_fingerprint,
                signed_at: &attr.signed_at,
                server_created_at: &attr.server_created_at,
                transparency: Some(&attr.transparency),
                peer_claims: verified_claims.as_ref(),
            })?;
            let _ = record_document_verified_attribution(tx, s.app_kind, s.local_id, &[incoming])?;
        }
        if let Some(mut doc_row) = get_document(tx, s.app_kind, s.local_id)? {
            if let Some(lsn) = s.commit_lsn {
                doc_row.last_commit_lsn = Some(lsn.to_owned());
            }
            let merged = if let Some(prev) = doc_row.committed_version.as_deref() {
                merge_version_vectors(&[prev, s.frontier_vv]).map_err(|err| {
                    RepoError::corrupt_row("documents", "committed_version", err.to_string())
                })?
            } else {
                s.frontier_vv.to_owned()
            };
            doc_row.committed_version = Some(merged);
            s.now_iso.clone_into(&mut doc_row.updated_at);
            let _ = upsert_document(tx, &doc_row)?;
        }
        Ok(())
    })?;
    Ok(())
}

#[inline(never)]
fn resolve_seed_peer_claims<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    attr: &CommittedSeedAttribution,
) -> Option<
    tearleads_core::canonical::StringMap<tearleads_core::keying::document::SignedDocumentPeerClaim>,
> {
    if attr.writer_public_key.len() != tearleads_core::pqc::ML_DSA87_PUBLIC_KEY_BYTES {
        return None;
    }
    let recon =
        super::tail_settlement::reconstruct_document_from_storage(tx, app_kind, local_id, 1)
            .ok()?;
    let peers: Vec<String> = recon
        .doc
        .oplog_vv()
        .keys()
        .map(ToString::to_string)
        .collect();
    if peers.is_empty() {
        return None;
    }
    let peer_refs: Vec<&str> = peers.iter().map(String::as_str).collect();
    let mut keys = crate::sync::WriterKeyMap::new();
    let _ = keys.insert(
        super::document_sync_wire::WriterKeyIdentity::new(
            &attr.writer_user_id,
            &attr.writer_device_id,
            &attr.writer_key_fingerprint,
        ),
        attr.writer_public_key.clone(),
    );
    let verified = super::peer_claim::resolve_verified_peer_claims_in_doc(
        &recon.doc,
        document_id,
        &peer_refs,
        &keys,
    );
    (!verified.is_empty()).then_some(verified)
}
