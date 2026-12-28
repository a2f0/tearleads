//! Pull-before-push seed-tag reconciliation for adopted device-first Continuity
//! seeded documents so two devices seeding offline with different clocks/peers
//! never duplicate `LoroText` body content or `LoroList` rows on `409` adoption.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{DocumentRecord, get_document, get_document_projection};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, get_history_checkpoint,
    list_history_tail_updates, list_queued_history_updates,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentRowAttribution, RawFieldValue, list_document_rows, read_document_text,
    read_raw_structured_fields, read_seed_tag, set_document_text, upsert_document_row,
    write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, decode_base64, encode_encoded_version_vector, encode_version_vector,
    export_full_history_snapshot, export_updates_since, import_updates, satisfies_version_vector,
    version_vectors_equal,
};
use crate::editing::{DOCUMENTS_APP_KIND, read_stored_document_icon};
use crate::materializer::{DocumentMaterializationInput, materialize_pulled_document_projections};
use crate::seed::documents::append_note_addition;

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::super::executor_doc_pull::{
    PeerRecoveryCommit, apply_peer_recovery_in_tx, sample_fresh_peer_salt_for_step,
};
use super::super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use super::super::step_doc_pull::DrainPullPagesStep;
use super::super::step_doc_push::AdoptedSeedCheckState;
use super::super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::super::tail_settlement::reconstruct_document_from_storage;

pub(super) fn is_seeded_history_update_id(id: &str) -> bool {
    id.starts_with("seed-init:") || id.starts_with("seed-add:")
}

struct PureSeedState {
    row: DocumentRecord,
    cp: DocumentHistoryCheckpoint,
    queued: Vec<DocumentHistoryUpdate>,
    tail: Vec<DocumentHistoryUpdate>,
}

/// Loads storage state only when it holds strictly unmodified local Continuity
/// seed data: never synced (`last_commit_lsn` and `committed_version` absent),
/// seed-tagged checkpoint, zero non-seed history rows, `snapshot_end_version`
/// equal to the seed checkpoint VV, and every queued row's partial end VV
/// covered by the seed checkpoint VV.
fn load_pure_unmodified_seed_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    expected_doc_id: Option<&str>,
) -> Result<Option<PureSeedState>, SyncError> {
    let Some(row) = get_document(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    if let Some(doc_id) = expected_doc_id
        && row.document_id.as_deref() != Some(doc_id)
    {
        return Ok(None);
    }
    let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    let tail = list_history_tail_updates(storage, app_kind, local_id)?;
    if row.last_commit_lsn.is_some()
        || row.committed_version.is_some()
        || !cp.revision.starts_with("seed-")
        || queued.is_empty()
        || !tail.iter().all(|u| is_seeded_history_update_id(&u.id))
        || !queued.iter().all(|u| is_seeded_history_update_id(&u.id))
        || !version_vectors_equal(
            Some(&row.snapshot_end_version),
            Some(&cp.end_version_vector),
        )?
    {
        return Ok(None);
    }
    for u in &queued {
        let HistoryUpdateState::QueuedLocal {
            partial: Some(partial),
            ..
        } = &u.state
        else {
            return Ok(None);
        };
        if !satisfies_version_vector(Some(&cp.end_version_vector), &partial.end_version_vector)? {
            return Ok(None);
        }
    }
    Ok(Some(PureSeedState {
        row,
        cp,
        queued,
        tail,
    }))
}

/// Re-applies any local `seed-add:` additions (note text suffix, structured
/// field updates, or new rows) absent from `signed`, preserving asymmetric
/// `applyMemberAdditions` runs across devices without duplicating base content.
fn reapply_missing_seed_additions(
    signed: &LoroDoc,
    queued: &[DocumentHistoryUpdate],
    write_peer: u64,
) -> Result<bool, SyncError> {
    if !queued.iter().any(|u| u.id.starts_with("seed-add:")) {
        return Ok(false);
    }
    let mut init_blobs = Vec::new();
    let mut add_blobs = Vec::new();
    for u in queued {
        let raw = Zeroizing::new(decode_base64(&u.update_data)?);
        if u.id.starts_with("seed-init:") {
            init_blobs.push(raw);
        } else if u.id.starts_with("seed-add:") {
            add_blobs.push(raw);
        }
    }
    if init_blobs.is_empty() || add_blobs.is_empty() {
        return Ok(false);
    }
    let local_base = LoroDoc::new();
    import_updates(&local_base, &init_blobs)?;
    let local_full = LoroDoc::new();
    import_updates(&local_full, &init_blobs)?;
    import_updates(&local_full, &add_blobs)?;

    let before_ops = signed.oplog_vv();
    signed
        .set_peer_id(write_peer)
        .map_err(EngineCrdtError::from)?;

    let (base_text, full_text) = (
        read_document_text(&local_base),
        read_document_text(&local_full),
    );
    if full_text != base_text
        && let Some(addition) = full_text
            .strip_prefix(&base_text)
            .map(|s| s.trim_start_matches('\n'))
            .filter(|s| !s.is_empty())
        && let Some(next) = append_note_addition(&read_document_text(signed), addition)
    {
        set_document_text(signed, &next)?;
    }

    let base_fields = read_raw_structured_fields(&local_base);
    let signed_fields = read_raw_structured_fields(signed);
    let mut patch = StringMap::new();
    for (key, val) in read_raw_structured_fields(&local_full) {
        if base_fields.get(key.as_str()) != Some(&val)
            && signed_fields.get(key.as_str()) == base_fields.get(key.as_str())
            && let RawFieldValue::String(s) = val
        {
            let _ = patch.insert(key, Some(s));
        }
    }
    if !patch.is_empty() {
        write_structured_fields(signed, &patch)?;
    }

    let base_rows: StringSet = list_document_rows(&local_base)
        .into_iter()
        .map(|r| r.id)
        .collect();
    let signed_rows: StringSet = list_document_rows(signed)
        .into_iter()
        .map(|r| r.id)
        .collect();
    for row in list_document_rows(&local_full) {
        if !base_rows.contains(row.id.as_str()) && !signed_rows.contains(row.id.as_str()) {
            let attr = DocumentRowAttribution {
                user_id: row.updated_by,
                at: row.updated_at,
            };
            upsert_document_row(signed, &row.id, &row.fields, &attr)?;
        }
    }
    Ok(signed.oplog_vv() != before_ops)
}

fn commit_adopted_seed_replacement_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    doc: &LoroDoc,
    commit: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    let icon = read_stored_document_icon(doc);
    let consumed_set: StringSet = commit.consumed_row_ids.iter().map(String::as_str).collect();
    run_in_savepoint(storage, "replace_adopted_seed_history", |tx| {
        let Some(mut live) = load_pure_unmodified_seed_state(
            tx,
            commit.app_kind,
            commit.local_id,
            Some(document_id),
        )
        .map_err(|err| RepoError::InvalidInput(err.to_string()))?
        else {
            return Ok(false);
        };
        if Some(live.cp.revision.as_str()) != commit.expected_prev_rev
            || live.tail.len() != consumed_set.len()
            || !live
                .tail
                .iter()
                .all(|u| consumed_set.contains(u.id.as_str()))
        {
            return Ok(false);
        }
        live.row.pending_base_version = Some(commit.end_vv.to_owned());
        live.row.last_commit_lsn = None;
        live.row.pull_continuation = None;
        if !apply_peer_recovery_in_tx(tx, &mut live.row, commit)? {
            return Ok(false);
        }
        let existing_proj = get_document_projection(tx, commit.local_id)?;
        let _ = materialize_pulled_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id: commit.local_id,
                document_id: Some(document_id),
                container_id: existing_proj
                    .as_ref()
                    .and_then(|p| p.container_id.as_deref()),
                organization_id: existing_proj
                    .as_ref()
                    .and_then(|p| p.organization_id.as_deref()),
                icon: icon.as_deref(),
                updated_at: commit.now_iso,
            },
        )?;
        Ok(true)
    })
    .map_err(SyncError::from)
}

impl DocumentSyncStepMachine {
    /// Before pushing unsent Continuity seed updates on a document that has
    /// never pulled from the server (`last_commit_lsn` and `committed_version`
    /// both `None`, e.g., after `409 document_manifest_already_exists` adoption),
    /// pulls the server history into a read-only scratch doc to check whether
    /// another device already uploaded the matching `seedTag`.
    pub(in crate::sync) fn try_start_adopted_seed_check<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        queued: &[DocumentHistoryUpdate],
    ) -> Result<bool, SyncError> {
        self.budget.seed_pull_check = AdoptedSeedCheckState::Checked;
        if self.app_kind != DOCUMENTS_APP_KIND
            || queued.is_empty()
            || load_pure_unmodified_seed_state(deps.storage, &self.app_kind, &self.local_id, None)?
                .is_none()
        {
            return Ok(false);
        }
        let recon =
            reconstruct_document_from_storage(deps.storage, &self.app_kind, &self.local_id, 1)?;
        let Some(seed_tag) = read_seed_tag(&recon.doc).filter(|s| !s.is_empty()) else {
            return Ok(false);
        };
        let proj = self.current_projection()?.clone();
        let sub = DrainPullPagesStep::verify_raw(
            self.app_kind.clone(),
            self.local_id.clone(),
            self.document_id.clone(),
            proj,
        );
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(sub),
            after: PullFinishAction::ReconcileAdoptedSeed {
                expected_seed_tag: seed_tag,
            },
        };
        Ok(true)
    }

    /// Completes the read-only remote `seedTag` check. When the server already
    /// holds the matching Continuity `seedTag` and storage still holds strictly
    /// unmodified local seed state, atomically CAS-installs the verified signed
    /// history (re-applying any missing local `seed-add:` additions onto it as a
    /// clean outbox delta) without any empty-history window.
    pub(in crate::sync) fn finish_adopted_seed_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        sub: &mut DrainPullPagesStep,
        expected_seed_tag: &str,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some(verify) = sub.take_verify_scratch() else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        };
        let signed_ops = verify.signed.oplog_vv();
        if verify.is_incomplete
            || signed_ops.is_empty()
            || read_seed_tag(&verify.signed).as_deref() != Some(expected_seed_tag)
        {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let Some(pure) = load_pure_unmodified_seed_state(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            Some(&self.document_id),
        )?
        else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        };
        let local_recon =
            reconstruct_document_from_storage(deps.storage, &self.app_kind, &self.local_id, 1)?;
        let old_peer =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let (new_salt, write_peer) = if !signed_ops.contains_key(&old_peer)
            && !local_recon.doc.oplog_vv().contains_key(&old_peer)
        {
            (None, old_peer)
        } else {
            let (salt, peer) =
                sample_fresh_peer_salt_for_step(deps, &verify.signed, old_peer, &self.local_id)?;
            (Some(salt), peer)
        };
        let signed_vv = encode_encoded_version_vector(&signed_ops);
        let mut unsent = Zeroizing::new(Vec::new());
        if reapply_missing_seed_additions(&verify.signed, &pure.queued, write_peer)? {
            unsent = Zeroizing::new(export_updates_since(&verify.signed, Some(&signed_vv))?);
        }
        let snapshot = Zeroizing::new(export_full_history_snapshot(&verify.signed)?);
        let end_vv = encode_version_vector(&verify.signed);
        let consumed_row_ids: Vec<String> = pure.tail.into_iter().map(|u| u.id).collect();
        let (new_rev, outbox_uid) = (random_uuid_v4(deps.rng)?, random_uuid_v4(deps.rng)?);
        let replaced = commit_adopted_seed_replacement_cas(
            deps.storage,
            &self.document_id,
            &verify.signed,
            &PeerRecoveryCommit {
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                expected_prev_rev: Some(&pure.cp.revision),
                new_rev: &new_rev,
                snap: &snapshot,
                end_vv: &end_vv,
                outbox_uid: &outbox_uid,
                update_bytes: &unsent,
                committed_version: &signed_vv,
                new_salt: new_salt.as_deref(),
                consumed_row_ids: &consumed_row_ids,
                now_iso: deps.env.now_iso,
            },
        )?;
        if replaced && unsent.is_empty() {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
        } else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
        }
        Ok(None)
    }
}
