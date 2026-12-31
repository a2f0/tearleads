//! Per-document CRDT peer ID derivation and salt sampling (`documents.peer_salt`),
//! using HKDF-SHA256 bound to the device's ML-DSA-87 signing public key when
//! enrolled and deriving from the device-local runtime peer seed otherwise.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::get_document;
use zeroize::Zeroize as _;

use crate::crdt::derive_peer_id;

use super::document_write::random_uuid_v4;
use super::peer_claim::{PeerIdDerivationInput, derive_peer_id_with_optional_key};
use crate::sync::SyncError;

/// Derives a runtime-seed CRDT peer ID using the `recordPeerSeed` JSON array layout
/// (`JSON.stringify([runtimeSeed, userId ?? "", localId, ...optionalPeerSalt])`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if JSON serialization fails.
pub fn derive_record_peer_id(
    runtime_seed: &str,
    user_id: Option<&str>,
    local_id: &str,
    peer_salt: Option<&str>,
) -> Result<u64, SyncError> {
    let mut parts = Vec::with_capacity(4);
    parts.push(runtime_seed);
    parts.push(user_id.unwrap_or(""));
    parts.push(local_id);
    if let Some(salt) = peer_salt.filter(|s| !s.is_empty()) {
        parts.push(salt);
    }
    let mut seed_json = serde_json::to_string(&parts)
        .map_err(|err| SyncError::Protocol(format!("failed to encode peer seed: {err}")))?;
    let peer_id = derive_peer_id(seed_json.as_bytes());
    seed_json.zeroize();
    Ok(peer_id)
}

pub(super) fn derive_salted_peer_id(
    base_peer_id: u64,
    user_id: &str,
    local_id: &str,
    peer_salt: &str,
) -> Result<u64, SyncError> {
    let base_str = base_peer_id.to_string();
    let seed = serde_json::to_string(&[base_str.as_str(), user_id, local_id, peer_salt])
        .map_err(|err| SyncError::Protocol(format!("failed to encode peer salt seed: {err}")))?;
    Ok(derive_peer_id(seed.as_bytes()))
}

/// The writer number and salt of a local edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordWriter {
    /// The Loro peer ID that the edit is written under.
    pub peer_id: u64,
    /// Salt behind `peer_id` for the row that the edit creates (`None` if the row already exists).
    pub new_row_salt: Option<String>,
    /// Effective `peer_salt` (existing row's salt or newly drawn salt) bound into HKDF / `PeerClaim`.
    pub peer_salt: Option<String>,
}

/// Returns a fresh unused peer ID + random `peer_salt` for a new local document history.
///
/// # Errors
/// Returns [`SyncError`] if there are no random bytes.
pub(crate) fn new_record_writer(
    rng: &mut dyn RngPort,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<RecordWriter, SyncError> {
    new_record_writer_for_signer(
        rng,
        crate::editing::DOCUMENTS_APP_KIND,
        local_id,
        None,
        runtime_seed,
        user_id,
        None,
    )
}

/// Scope parameters for [`resolve_record_writer_for_signer`].
#[derive(Debug, Clone, Copy)]
pub struct RecordWriterScope<'a> {
    /// Application kind (`"documents"` or `"container-metadata"`).
    pub app_kind: &'a str,
    /// Local record identifier.
    pub local_id: &'a str,
    /// Optional server document ID hint before the row exists.
    pub document_id_hint: Option<&'a str>,
    /// Runtime peer seed used when no enrolled signing key or server document scope is available.
    pub runtime_seed: &'a str,
    /// Authenticated user ID, if known.
    pub user_id: Option<&'a str>,
    /// Full ML-DSA-87 public key when enrolled.
    pub device_signing_public_key: Option<&'a [u8]>,
}

/// Like [`new_record_writer`], deriving the peer ID via HKDF-SHA256 bound to
/// `device_signing_public_key` when an enrolled ML-DSA-87 public key is supplied.
///
/// # Errors
/// Returns [`SyncError`] if there are no random bytes or key derivation fails.
#[inline(never)]
pub(crate) fn new_record_writer_for_signer(
    rng: &mut dyn RngPort,
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
    runtime_seed: &str,
    user_id: Option<&str>,
    device_signing_public_key: Option<&[u8]>,
) -> Result<RecordWriter, SyncError> {
    let salt = random_uuid_v4(rng)?;
    let peer_id = derive_peer_id_with_optional_key(&PeerIdDerivationInput {
        runtime_seed: Some(runtime_seed),
        base_peer_id: 1,
        user_id,
        app_kind,
        local_id,
        document_id,
        recovery_document_id: None,
        peer_salt: Some(&salt),
        device_signing_public_key,
    })?;
    Ok(RecordWriter {
        peer_id,
        new_row_salt: Some(salt.clone()),
        peer_salt: Some(salt),
    })
}

/// Returns the Loro peer ID under which this device edits a record (runtime-seed path).
///
/// # Errors
/// Returns [`SyncError`] if the row cannot be read or there are no random bytes.
pub(crate) fn resolve_record_writer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    app_kind: &str,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<RecordWriter, SyncError> {
    resolve_record_writer_for_signer(
        storage,
        rng,
        &RecordWriterScope {
            app_kind,
            local_id,
            document_id_hint: None,
            runtime_seed,
            user_id,
            device_signing_public_key: None,
        },
    )
}

/// Like [`resolve_record_writer`], using HKDF-SHA256 bound to
/// `scope.device_signing_public_key` whenever an enrolled ML-DSA-87 key and salt exist.
///
/// # Errors
/// Returns [`SyncError`] if the row cannot be read or there are no random bytes.
#[inline(never)]
pub fn resolve_record_writer_for_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    scope: &RecordWriterScope<'_>,
) -> Result<RecordWriter, SyncError> {
    let Some(row) = get_document(storage, scope.app_kind, scope.local_id)? else {
        return new_record_writer_for_signer(
            rng,
            scope.app_kind,
            scope.local_id,
            scope.document_id_hint,
            scope.runtime_seed,
            scope.user_id,
            scope.device_signing_public_key,
        );
    };
    let doc_id = row.document_id.as_deref().or(scope.document_id_hint);
    let peer_id = derive_peer_id_with_optional_key(&PeerIdDerivationInput {
        runtime_seed: Some(scope.runtime_seed),
        base_peer_id: 1,
        user_id: scope.user_id,
        app_kind: scope.app_kind,
        local_id: scope.local_id,
        document_id: doc_id,
        recovery_document_id: row.recovery_document_id.as_deref(),
        peer_salt: row.peer_salt.as_deref(),
        device_signing_public_key: scope.device_signing_public_key,
    })?;
    Ok(RecordWriter {
        peer_id,
        new_row_salt: None,
        peer_salt: row.peer_salt.filter(|s| !s.is_empty()),
    })
}

/// Draws the salt for the row that the first page of a pull creates. `None` if the
/// record already has a row.
///
/// # Errors
/// Returns [`SyncError`] if the row cannot be read or there are no random bytes.
pub(crate) fn draw_new_row_salt<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<String>, SyncError> {
    if get_document(storage, app_kind, local_id)?.is_some() {
        return Ok(None);
    }
    random_uuid_v4(rng).map(Some)
}

/// Splits a recovery/rebase update blob into an optional pre-purge recovery
/// outbox update (carrying peers from prior `recovery:*` rows) and the live
/// outbox update (carrying all remaining peers, including `excluded_live_peer`).
///
/// Fails closed to `(None, update_bytes.to_vec())` if no recovery row was
/// queued or if the range cannot be cleanly separated.
#[inline(never)]
pub(in crate::sync) fn split_recovery_and_live_peers(
    doc: &loro::LoroDoc,
    update_bytes: &[u8],
    queued: &[tearleads_client::repos::history::DocumentHistoryUpdate],
    excluded_live_peer: loro::PeerID,
) -> Result<(Option<Vec<u8>>, Vec<u8>), SyncError> {
    use crate::crdt::{
        decode_version_vector, encode_encoded_version_vector, export_updates_in_range,
        get_import_blob_metadata,
    };

    let mut recovery_peers: Vec<loro::PeerID> = Vec::new();
    for row in queued {
        if crate::sync::transport::remote_reset_plans::is_recovery_outbox_row_id(&row.id) {
            for pid in super::tail_settlement::extract_update_peer_ids(&row.update_data) {
                if let Ok(p) = pid.parse::<loro::PeerID>()
                    && p != excluded_live_peer
                    && !recovery_peers.contains(&p)
                {
                    recovery_peers.push(p);
                }
            }
        }
    }
    if recovery_peers.is_empty() {
        return Ok((None, update_bytes.to_vec()));
    }
    let meta = get_import_blob_metadata(update_bytes)?;
    let start_vv = decode_version_vector(Some(&meta.partial_start_version_vector))?;
    let end_vv = decode_version_vector(Some(&meta.partial_end_version_vector))?;
    let mut split_vv = start_vv.clone();
    for (&peer, &end_ctr) in end_vv.iter() {
        if recovery_peers.contains(&peer) && end_ctr > start_vv.get(&peer).copied().unwrap_or(0) {
            split_vv.insert(peer, end_ctr);
        }
    }
    let split_b64 = encode_encoded_version_vector(&split_vv);
    let has_recovery = split_vv
        .iter()
        .any(|(&p, &e)| e > start_vv.get(&p).copied().unwrap_or(0));
    let has_live = end_vv
        .iter()
        .any(|(&p, &e)| e > split_vv.get(&p).copied().unwrap_or(0));
    if !has_recovery {
        return Ok((None, update_bytes.to_vec()));
    }
    if !has_live {
        return Ok((Some(update_bytes.to_vec()), Vec::new()));
    }
    let Some(rec) = export_updates_in_range(doc, &meta.partial_start_version_vector, &split_b64)?
    else {
        return Ok((None, update_bytes.to_vec()));
    };
    let Some(live) = export_updates_in_range(doc, &split_b64, &meta.partial_end_version_vector)?
    else {
        return Ok((None, update_bytes.to_vec()));
    };
    Ok((Some(rec), live))
}

pub(in crate::sync) fn apply_recovery_frontier_override(
    frontier: &mut super::document_sync_wire::DocumentPullFrontier,
    sent_cursor: &mut Option<String>,
    recovery_start_vvs: &[String],
) -> Result<(), SyncError> {
    if let Some(ref local_vv) = frontier.local_version_vector {
        let mut all_vvs: Vec<&str> = Vec::with_capacity(1 + recovery_start_vvs.len());
        all_vvs.push(local_vv.as_str());
        for vv in recovery_start_vvs {
            all_vvs.push(vv.as_str());
        }
        let lowered = crate::crdt::minimum_version_vectors(&all_vvs)?;
        frontier.local_version_vector = Some(lowered);
    }
    frontier.processed_through_update_id = None;
    *sent_cursor = None;
    Ok(())
}
