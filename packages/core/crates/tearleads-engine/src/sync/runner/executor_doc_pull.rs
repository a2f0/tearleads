//! Multi-page document pull, durable per-document peer-salt resolution,
//! `409` peer-refusal rebase/relay recovery, DEK/KEK log recovery, writer
//! authorization verification, and transactional projection materialization
//! for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use loro::LoroDoc;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::document_attribution::{
    IncomingAttributionUpdate, delete_local_uncommitted_attribution,
    replace_document_verified_attribution,
};
use tearleads_client::repos::documents::{DocumentRecord, get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState,
    append_reemitted_history_updates, delete_history_updates_by_id, list_queued_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::{encode_base64, encode_version_vector, export_full_history_snapshot};
use crate::sync::SyncError;
use crate::sync::documents::document_sync_wire::DocumentPeerFrontier;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::peer_claim::{
    PeerClaimSigner, PeerIdDerivationInput, RebasePeerClaim, derive_peer_id_with_optional_key,
    resolve_peer_claim_document_id,
};
use crate::sync::documents::peer_rebase::{
    PeerRefusalBounds, PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds,
    plan_peer_refusal_recovery_with_claim, split_recovery_and_live_peers,
};
pub(in crate::sync) use crate::sync::documents::record_writer::{
    apply_recovery_frontier_override, draw_new_row_salt,
};
#[cfg(test)]
pub(in crate::sync) use crate::sync::documents::record_writer::{
    derive_record_peer_id, resolve_record_writer,
};
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::remote_reset_plans::RECOVERY_OUTBOX_ID_PREFIX;

pub(in crate::sync) fn resolve_document_peer_id_with_seed<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    runtime_peer_seed: Option<&str>,
    base_peer_id: u64,
    user_id: &str,
    device_signing_public_key: Option<&[u8]>,
) -> Result<u64, SyncError> {
    let row = get_document(storage, app_kind, local_id)?;
    let r = row.as_ref();
    derive_peer_id_with_optional_key(&PeerIdDerivationInput {
        runtime_seed: runtime_peer_seed,
        base_peer_id,
        user_id: Some(user_id),
        app_kind,
        local_id,
        document_id: r.and_then(|d| d.document_id.as_deref()),
        recovery_document_id: r.and_then(|d| d.recovery_document_id.as_deref()),
        peer_salt: r.and_then(|d| d.peer_salt.as_deref()),
        device_signing_public_key,
    })
}

#[cfg(test)]
pub(in crate::sync) fn resolve_document_peer_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    base_peer_id: u64,
    user_id: &str,
) -> Result<u64, SyncError> {
    resolve_document_peer_id_with_seed(
        storage,
        app_kind,
        local_id,
        None,
        base_peer_id,
        user_id,
        None,
    )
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

fn collect_consumed_row_ids(
    tail_rows: &[DocumentHistoryUpdate],
    queued: &[DocumentHistoryUpdate],
) -> Vec<String> {
    tearleads_core::canonical::StringSet::from_iter(
        tail_rows.iter().chain(queued).map(|row| row.id.clone()),
    )
    .into_iter()
    .collect()
}

fn build_rebase_peer_claim<'a, R: RngPort + ?Sized>(
    rng: &mut R,
    signer: Option<&'a PeerClaimSigner>,
    scope_doc_id: Option<&'a str>,
    new_salt: &'a str,
    now_iso: &'a str,
) -> Result<Option<RebasePeerClaim<'a>>, SyncError> {
    let Some((s, doc_id)) = signer.zip(scope_doc_id) else {
        return Ok(None);
    };
    let mut hedge = zeroize::Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    Ok(Some(RebasePeerClaim {
        document_id: doc_id,
        peer_salt: new_salt,
        signer: s,
        signed_at: now_iso,
        hedge,
    }))
}

/// Inputs for [`apply_peer_refusal_recovery`].
pub(in crate::sync) struct PeerRefusalRecoveryInput<'a> {
    pub(in crate::sync) runtime_peer_seed: Option<&'a str>,
    pub(in crate::sync) base_peer_id: u64,
    pub(in crate::sync) user_id: &'a str,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) kind: PeerRefusalKind,
    pub(in crate::sync) frontiers: &'a [DocumentPeerFrontier],
    pub(in crate::sync) signer: Option<&'a PeerClaimSigner>,
    pub(in crate::sync) now_iso: &'a str,
}

/// Runs [`plan_peer_refusal_recovery`] with a CSPRNG-sampled per-document
/// `peer_salt` (persisted atomically in `documents.peer_salt` only when the
/// history checkpoint CAS succeeds) and commits either a `Rebase` or `Relay`.
pub(in crate::sync) fn apply_peer_refusal_recovery<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &PeerRefusalRecoveryInput<'_>,
) -> Result<bool, SyncError> {
    let (app_kind, local_id, now_iso) = (input.app_kind, input.local_id, input.now_iso);
    let pk = input.signer.map(|s| s.public_key.as_slice());
    let current_peer = resolve_document_peer_id_with_seed(
        storage,
        app_kind,
        local_id,
        input.runtime_peer_seed,
        input.base_peer_id,
        input.user_id,
        pk,
    )?;
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, current_peer)?;
    let Some(mut doc_row) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    let queued_bounds = collect_queued_range_bounds(&queued);
    let prev_rev = recon.checkpoint.as_ref().map(|c| c.revision.clone());
    let consumed_row_ids = collect_consumed_row_ids(&recon.tail_rows, &queued);
    let scope_doc_id = resolve_peer_claim_document_id(
        app_kind,
        local_id,
        doc_row.document_id.as_deref(),
        doc_row.recovery_document_id.as_deref(),
    );
    let (new_salt, new_peer) = sample_fresh_peer_salt(
        rng,
        &recon.doc,
        current_peer,
        &PeerIdDerivationInput {
            runtime_seed: input.runtime_peer_seed,
            base_peer_id: input.base_peer_id,
            user_id: Some(input.user_id),
            app_kind,
            local_id,
            document_id: scope_doc_id.as_deref(),
            recovery_document_id: None,
            peer_salt: None,
            device_signing_public_key: pk,
        },
    )?;
    let rebase_claim = build_rebase_peer_claim(
        rng,
        input.signer,
        scope_doc_id.as_deref(),
        &new_salt,
        now_iso,
    )?;
    let pending_bases = [doc_row.pending_base_version.as_deref()];
    let plan = plan_peer_refusal_recovery_with_claim(
        &recon.doc,
        new_peer,
        input.kind,
        input.frontiers,
        &PeerRefusalBounds {
            committed_version: doc_row.committed_version.as_deref(),
            pending_bases: &pending_bases,
            queued: &queued_bounds,
        },
        rebase_claim,
    )?;
    let (committed_version, update_bytes, excluded_peer, salt_opt, rebased_fork) = match plan {
        PeerRefusalRecovery::Rebase {
            committed_version,
            fork,
            update_bytes,
        } => (
            committed_version,
            update_bytes,
            new_peer,
            Some(new_salt.as_str()),
            Some(fork),
        ),
        PeerRefusalRecovery::Relay {
            committed_version,
            update_bytes,
        } => (committed_version, update_bytes, current_peer, None, None),
        PeerRefusalRecovery::NothingToCut | PeerRefusalRecovery::NothingToRelay => {
            return Ok(false);
        }
    };
    let active_doc = rebased_fork.as_ref().unwrap_or(&recon.doc);
    commit_planned_recovery(
        storage,
        rng,
        &mut doc_row,
        input,
        &PlannedRecovery {
            active_doc,
            queued: &queued,
            excluded_peer,
            update_bytes: &update_bytes,
            committed_version: &committed_version,
            salt_opt,
            prev_rev: prev_rev.as_deref(),
            consumed_row_ids: &consumed_row_ids,
        },
    )
}

struct PlannedRecovery<'a> {
    active_doc: &'a LoroDoc,
    queued: &'a [DocumentHistoryUpdate],
    excluded_peer: u64,
    update_bytes: &'a [u8],
    committed_version: &'a str,
    salt_opt: Option<&'a str>,
    prev_rev: Option<&'a str>,
    consumed_row_ids: &'a [String],
}

fn commit_planned_recovery<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    doc_row: &mut DocumentRecord,
    input: &PeerRefusalRecoveryInput<'_>,
    plan: &PlannedRecovery<'_>,
) -> Result<bool, SyncError> {
    let (recovery_bytes, live_bytes) = split_recovery_and_live_peers(
        plan.active_doc,
        plan.update_bytes,
        plan.queued,
        plan.excluded_peer,
    )?;
    let (snap, end_vv) = (
        export_full_history_snapshot(plan.active_doc)?,
        encode_version_vector(plan.active_doc),
    );
    let (new_rev, outbox_uid) = (random_uuid_v4(rng)?, random_uuid_v4(rng)?);
    let rec_uid = recovery_bytes
        .as_ref()
        .map(|_| random_uuid_v4(rng))
        .transpose()?;
    commit_peer_recovery_cas(
        storage,
        doc_row,
        &PeerRecoveryCommit {
            app_kind: input.app_kind,
            local_id: input.local_id,
            expected_prev_rev: plan.prev_rev,
            new_rev: &new_rev,
            snap: &snap,
            end_vv: &end_vv,
            recovery_outbox: rec_uid.as_deref().zip(recovery_bytes.as_deref()),
            outbox_uid: &outbox_uid,
            update_bytes: &live_bytes,
            committed_version: plan.committed_version,
            new_salt: plan.salt_opt,
            consumed_row_ids: plan.consumed_row_ids,
            now_iso: input.now_iso,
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
    pub(in crate::sync) replacement_attribution: Option<&'a [IncomingAttributionUpdate]>,
}

pub(in crate::sync) fn apply_peer_recovery_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc_row: &mut DocumentRecord,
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
        let _ = replace_document_verified_attribution(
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
    doc_row: &mut DocumentRecord,
    input: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    Ok(run_in_savepoint(storage, "exec_peer_recovery", |tx| {
        apply_peer_recovery_in_tx(tx, doc_row, input)
    })?)
}

pub(in crate::sync) fn sample_fresh_peer_salt_for_step<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &LoroDoc,
    old_peer: u64,
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
) -> Result<(String, u64), SyncError> {
    let pk = PeerClaimSigner::from_mutation_author(deps.exec.author())
        .map(|_| deps.exec.author().signer_public_key.as_slice());
    sample_fresh_peer_salt(
        deps.rng,
        doc,
        old_peer,
        &PeerIdDerivationInput {
            runtime_seed: deps.exec.runtime_peer_seed(),
            base_peer_id: deps.exec.peer_id(),
            user_id: Some(&deps.exec.author().signer_user_id),
            app_kind,
            local_id,
            document_id,
            recovery_document_id: None,
            peer_salt: None,
            device_signing_public_key: pk,
        },
    )
}

pub(in crate::sync) fn sample_fresh_peer_salt<R: RngPort + ?Sized>(
    rng: &mut R,
    doc: &LoroDoc,
    current_peer: u64,
    base: &PeerIdDerivationInput<'_>,
) -> Result<(String, u64), SyncError> {
    let vv = doc.oplog_vv();
    for _ in 0..32_u8 {
        let salt = random_uuid_v4(rng)?;
        let candidate = derive_peer_id_with_optional_key(&PeerIdDerivationInput {
            peer_salt: Some(&salt),
            ..*base
        })?;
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
