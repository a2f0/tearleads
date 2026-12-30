//! Multi-page document pull, durable per-document peer-salt resolution,
//! `409` peer-refusal rebase/relay recovery, DEK/KEK log recovery, writer
//! authorization verification, and transactional projection materialization
//! for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use loro::LoroDoc;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::document_attribution::delete_local_uncommitted_attribution;
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState,
    append_reemitted_history_updates, delete_history_updates_by_id, list_queued_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroize as _;

use crate::crdt::{
    derive_peer_id, encode_base64, encode_version_vector, export_full_history_snapshot,
};

use crate::sync::SyncError;
use crate::sync::documents::document_sync_wire::DocumentPeerFrontier;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
    split_recovery_and_live_peers,
};
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::transport::remote_reset_plans::RECOVERY_OUTBOX_ID_PREFIX;

/// Derives the CRDT peer ID using the exact `recordPeerSeed` JSON array layout
/// from `packages/client-sdk/src/data/sync/crdtPeerSeed.ts`:
/// `JSON.stringify([runtimeSeed, userId ?? "", localId, ...optionalPeerSalt])`.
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

/// The writer number of an edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordWriter {
    /// The Loro peer ID that the edit is written under.
    pub peer_id: u64,
    /// Salt behind `peer_id` for the row that the edit creates. `None` if the
    /// record has a row, whose number stays as it is.
    pub new_row_salt: Option<String>,
}

/// Returns a number that was never used, for an edit that starts a new history.
///
/// # Errors
/// Returns [`SyncError`] if there are no random bytes.
pub fn new_record_writer(
    rng: &mut dyn RngPort,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<RecordWriter, SyncError> {
    let salt = random_uuid_v4(rng)?;
    Ok(RecordWriter {
        peer_id: derive_record_peer_id(runtime_seed, user_id, local_id, Some(&salt))?,
        new_row_salt: Some(salt),
    })
}

/// Returns the number under which this device edits a record.
///
/// A record without a row may have had an earlier local copy, whose changes the
/// server already has. It gets a new salt, and so a number that was never used.
///
/// # Errors
/// Returns [`SyncError`] if the row cannot be read or there are no random bytes.
pub fn resolve_record_writer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    app_kind: &str,
    local_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<RecordWriter, SyncError> {
    let Some(row) = get_document(storage, app_kind, local_id)? else {
        return new_record_writer(rng, local_id, runtime_seed, user_id);
    };
    let salt = row.peer_salt.as_deref();
    Ok(RecordWriter {
        peer_id: derive_record_peer_id(runtime_seed, user_id, local_id, salt)?,
        new_row_salt: None,
    })
}

/// Draws the salt for the row that the first page of a pull creates. `None` if the
/// record has a row, which keeps its salt or goes on without one.
///
/// # Errors
/// Returns [`SyncError`] if the row cannot be read or there are no random bytes.
pub fn draw_new_row_salt<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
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

/// Derives the deterministic per-document Loro peer ID.
///
/// When `runtime_peer_seed` is `Some` (non-empty), derives via
/// [`derive_record_peer_id`] matching `saveDocument` / `openDocumentSession` /
/// TypeScript `crdtPeerSeed.ts` whether or not `documents.peer_salt` is set.
/// Otherwise preserves legacy `base_peer_id` / salted derivation.
pub(in crate::sync) fn resolve_document_peer_id_with_seed<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    runtime_peer_seed: Option<&str>,
    base_peer_id: u64,
    user_id: &str,
) -> Result<u64, SyncError> {
    let salt = get_document(storage, app_kind, local_id)?
        .and_then(|row| row.peer_salt)
        .filter(|s| !s.is_empty());
    if let Some(seed) = runtime_peer_seed.filter(|s| !s.is_empty()) {
        return derive_record_peer_id(seed, Some(user_id), local_id, salt.as_deref());
    }
    match salt {
        Some(ref s) => derive_salted_peer_id(base_peer_id, user_id, local_id, s),
        None => Ok(base_peer_id),
    }
}

/// Derives the deterministic per-document Loro peer ID when `documents.peer_salt`
/// is persisted (after a `409` peer-refusal rebase), falling back to `base_peer_id`
/// while `peer_salt` is `None`.
#[cfg(test)]
pub(in crate::sync) fn resolve_document_peer_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    base_peer_id: u64,
    user_id: &str,
) -> Result<u64, SyncError> {
    resolve_document_peer_id_with_seed(storage, app_kind, local_id, None, base_peer_id, user_id)
}

pub(in crate::sync) fn derive_salted_peer_id(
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

fn collect_queued_range_bounds(queued: &[DocumentHistoryUpdate]) -> Vec<QueuedRangeBounds> {
    queued
        .iter()
        .filter_map(|row| match &row.state {
            HistoryUpdateState::QueuedLocal {
                partial: Some(p), ..
            }
            | HistoryUpdateState::Outbox {
                partial: Some(p), ..
            } => Some(QueuedRangeBounds {
                partial_start_version_vector: p.start_version_vector.clone(),
                partial_end_version_vector: p.end_version_vector.clone(),
            }),
            _ => None,
        })
        .collect()
}

/// Runs [`plan_peer_refusal_recovery`] with a CSPRNG-sampled per-document
/// `peer_salt` (persisted atomically in `documents.peer_salt` only when the
/// history checkpoint CAS succeeds) and commits either a `Rebase` or `Relay`.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn apply_peer_refusal_recovery<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    runtime_peer_seed: Option<&str>,
    base_peer_id: u64,
    user_id: &str,
    app_kind: &str,
    local_id: &str,
    kind: PeerRefusalKind,
    frontiers: &[DocumentPeerFrontier],
    now_iso: &str,
) -> Result<bool, SyncError> {
    let current_peer = resolve_document_peer_id_with_seed(
        storage,
        app_kind,
        local_id,
        runtime_peer_seed,
        base_peer_id,
        user_id,
    )?;
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, current_peer)?;
    let Some(mut doc_row) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    let queued_bounds = collect_queued_range_bounds(&queued);
    let prev_rev = recon.checkpoint.as_ref().map(|c| c.revision.clone());
    let consumed_row_ids: Vec<String> = tearleads_core::canonical::StringSet::from_iter(
        recon
            .tail_rows
            .iter()
            .chain(&queued)
            .map(|row| row.id.clone()),
    )
    .into_iter()
    .collect();
    let (new_salt, new_peer) = sample_fresh_peer_salt(
        rng,
        &recon.doc,
        runtime_peer_seed,
        base_peer_id,
        current_peer,
        user_id,
        local_id,
    )?;
    let plan = plan_peer_refusal_recovery(
        &recon.doc,
        new_peer,
        kind,
        frontiers,
        doc_row.committed_version.as_deref(),
        &[doc_row.pending_base_version.as_deref()],
        &queued_bounds,
    )?;
    let mut rebased_fork = None;
    let (committed_version, update_bytes, excluded_peer, salt_opt) = match plan {
        PeerRefusalRecovery::Rebase {
            committed_version,
            fork,
            update_bytes,
        } => {
            rebased_fork = Some(fork);
            (
                committed_version,
                update_bytes,
                new_peer,
                Some(new_salt.as_str()),
            )
        }
        PeerRefusalRecovery::Relay {
            committed_version,
            update_bytes,
        } => (committed_version, update_bytes, current_peer, None),
        PeerRefusalRecovery::NothingToCut | PeerRefusalRecovery::NothingToRelay => {
            return Ok(false);
        }
    };
    let active_doc = rebased_fork.as_ref().unwrap_or(&recon.doc);
    let (recovery_bytes, live_bytes) =
        split_recovery_and_live_peers(active_doc, &update_bytes, &queued, excluded_peer)?;
    let (snap, end_vv) = (
        export_full_history_snapshot(active_doc)?,
        encode_version_vector(active_doc),
    );
    let (new_rev, outbox_uid) = (random_uuid_v4(rng)?, random_uuid_v4(rng)?);
    let rec_uid = recovery_bytes
        .as_ref()
        .map(|_| random_uuid_v4(rng))
        .transpose()?;
    commit_peer_recovery_cas(
        storage,
        &mut doc_row,
        &PeerRecoveryCommit {
            app_kind,
            local_id,
            expected_prev_rev: prev_rev.as_deref(),
            new_rev: &new_rev,
            snap: &snap,
            end_vv: &end_vv,
            recovery_outbox: rec_uid.as_deref().zip(recovery_bytes.as_deref()),
            outbox_uid: &outbox_uid,
            update_bytes: &live_bytes,
            committed_version: &committed_version,
            new_salt: salt_opt,
            consumed_row_ids: &consumed_row_ids,
            now_iso,
            replacement_attribution: None,
        },
    )
}

/// Atomic, checkpoint-CAS-guarded history replacement (`Relay` sets `new_salt: None`).
pub(in crate::sync) struct PeerRecoveryCommit<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) expected_prev_rev: Option<&'a str>,
    pub(in crate::sync) new_rev: &'a str,
    pub(in crate::sync) snap: &'a [u8],
    pub(in crate::sync) end_vv: &'a str,
    /// Optional pre-purge recovery relay payload queued ahead of `update_bytes`.
    pub(in crate::sync) recovery_outbox: Option<(&'a str, &'a [u8])>,
    pub(in crate::sync) outbox_uid: &'a str,
    pub(in crate::sync) update_bytes: &'a [u8],
    pub(in crate::sync) committed_version: &'a str,
    pub(in crate::sync) new_salt: Option<&'a str>,
    pub(in crate::sync) consumed_row_ids: &'a [String],
    pub(in crate::sync) now_iso: &'a str,
    /// When `Some`, replaces `document_verified_attribution` atomically inside
    /// the same savepoint as the history replacement (used by damaged-name
    /// recovery); when `None`, clears only stale `local_uncommitted` spans.
    pub(in crate::sync) replacement_attribution:
        Option<&'a [tearleads_client::repos::document_attribution::IncomingAttributionUpdate]>,
}

pub(in crate::sync) fn apply_peer_recovery_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc_row: &mut tearleads_client::repos::documents::DocumentRecord,
    input: &PeerRecoveryCommit<'_>,
) -> Result<bool, RepoError> {
    let ok = save_history_checkpoint_cas(
        tx,
        &DocumentHistoryCheckpoint {
            app_kind: input.app_kind.to_owned(),
            local_id: input.local_id.to_owned(),
            snapshot: encode_base64(input.snap),
            end_version_vector: input.end_vv.to_owned(),
            revision: input.new_rev.to_owned(),
            updated_at: input.now_iso.to_owned(),
        },
        input.expected_prev_rev,
    )?;
    if !ok {
        return Ok(false);
    }
    // First, so that the change keeps the place where it was written.
    if let Some((rec_uid, rec_bytes)) = input.recovery_outbox
        && !rec_bytes.is_empty()
    {
        append_outbox_row(
            tx,
            input.app_kind,
            input.local_id,
            rec_uid,
            rec_bytes,
            true,
            input.now_iso,
        )?;
    }
    if !input.update_bytes.is_empty() {
        append_outbox_row(
            tx,
            input.app_kind,
            input.local_id,
            input.outbox_uid,
            input.update_bytes,
            false,
            input.now_iso,
        )?;
    }
    delete_history_updates_by_id(tx, input.app_kind, input.local_id, input.consumed_row_ids)?;
    if let Some(incoming_attr) = input.replacement_attribution {
        let _ =
            tearleads_client::repos::document_attribution::replace_document_verified_attribution(
                tx,
                input.app_kind,
                input.local_id,
                incoming_attr,
            )?;
    } else {
        let _ = delete_local_uncommitted_attribution(tx, input.app_kind, input.local_id)?;
    }
    if let Some(salt) = input.new_salt {
        doc_row.peer_salt = Some(salt.to_owned());
    }
    doc_row.committed_version = Some(input.committed_version.to_owned());
    input.end_vv.clone_into(&mut doc_row.snapshot_end_version);
    input.now_iso.clone_into(&mut doc_row.updated_at);
    let _ = upsert_document(tx, doc_row)?;
    Ok(true)
}

pub(in crate::sync) fn commit_peer_recovery_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_row: &mut tearleads_client::repos::documents::DocumentRecord,
    input: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    let saved = run_in_savepoint(storage, "exec_peer_recovery", |tx| {
        apply_peer_recovery_in_tx(tx, doc_row, input)
    })?;
    Ok(saved)
}

pub(in crate::sync) fn sample_fresh_peer_salt_for_step<
    P: crate::sync::steps::step_http::StepPorts,
>(
    deps: &mut crate::sync::steps::step_http::StepRuntimeDeps<'_, P>,
    doc: &LoroDoc,
    old_peer: u64,
    local_id: &str,
) -> Result<(String, u64), SyncError> {
    sample_fresh_peer_salt(
        deps.rng,
        doc,
        deps.exec.runtime_peer_seed(),
        deps.exec.peer_id(),
        old_peer,
        &deps.exec.author().signer_user_id,
        local_id,
    )
}

pub(in crate::sync) fn sample_fresh_peer_salt<R: RngPort + ?Sized>(
    rng: &mut R,
    doc: &LoroDoc,
    runtime_peer_seed: Option<&str>,
    base_peer_id: u64,
    current_peer: u64,
    user_id: &str,
    local_id: &str,
) -> Result<(String, u64), SyncError> {
    let vv = doc.oplog_vv();
    for _ in 0..32_u8 {
        let salt = random_uuid_v4(rng)?;
        let candidate = if let Some(seed) = runtime_peer_seed.filter(|s| !s.is_empty()) {
            derive_record_peer_id(seed, Some(user_id), local_id, Some(&salt))?
        } else {
            derive_salted_peer_id(base_peer_id, user_id, local_id, &salt)?
        };
        if candidate > 0 && candidate != current_peer && !vv.contains_key(&candidate) {
            return Ok((salt, candidate));
        }
    }
    Err(SyncError::protocol(
        "failed to sample unused Loro peer salt",
    ))
}

pub(in crate::sync) fn append_outbox_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    outbox_uid: &str,
    update_bytes: &[u8],
    recovery_republish: bool,
    now_iso: &str,
) -> Result<(), RepoError> {
    let id = if recovery_republish {
        format!("{RECOVERY_OUTBOX_ID_PREFIX}outbox:{outbox_uid}")
    } else {
        format!("outbox:{outbox_uid}")
    };
    append_reemitted_history_updates(
        tx,
        &[DocumentHistoryUpdate {
            id,
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(update_bytes),
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::Outbox {
                update_id: outbox_uid.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
}

#[cfg(test)]
#[path = "executor_recovery_split_tests.rs"]
mod executor_recovery_split_tests;

#[cfg(test)]
#[path = "restarted_note_number_tests.rs"]
mod restarted_note_number_tests;
