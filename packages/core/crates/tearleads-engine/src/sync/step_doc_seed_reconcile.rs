//! Pull-before-push seed-tag reconciliation for adopted device-first Continuity
//! seeded documents so two devices seeding offline with different clocks/peers
//! never duplicate `LoroText` body content or `LoroList` rows on `409` adoption,
//! while faithfully carrying forward any local `seed-add:` additions or offline
//! user edits made after seeding.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{DocumentRecord, get_document, get_document_projection};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, get_history_checkpoint,
    list_history_tail_updates, list_queued_history_updates,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentRowAttribution, RawFieldValue, add_document_attachments, delete_document_row,
    list_document_attachments, list_document_rows, read_document_text, read_raw_structured_fields,
    read_seed_tag, remove_document_attachments, set_document_text, upsert_document_row,
    write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, carry_edits, create_document_with_peer_id, decode_base64,
    decode_version_vector, encode_encoded_version_vector, encode_version_vector,
    export_full_history_snapshot, export_updates_since, import_snapshot, import_updates,
    satisfies_version_vector,
};
use crate::editing::{DOCUMENTS_APP_KIND, read_stored_document_icon, write_stored_document_icon};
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

struct AdoptedSeedState {
    row: DocumentRecord,
    cp: DocumentHistoryCheckpoint,
    tail: Vec<DocumentHistoryUpdate>,
}

/// Loads local Continuity seed state when the document has never synced
/// (`last_commit_lsn` and `committed_version` absent), its durable checkpoint
/// carries a `seed-*` revision, and queued outbound updates exist.
fn load_adopted_seed_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    expected_doc_id: Option<&str>,
) -> Result<Option<AdoptedSeedState>, SyncError> {
    let Some(row) = get_document(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    if let Some(doc_id) = expected_doc_id
        && row.document_id.as_deref() != Some(doc_id)
    {
        return Ok(None);
    }
    if row.last_commit_lsn.is_some() || row.committed_version.is_some() {
        return Ok(None);
    }
    let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    if !cp.revision.starts_with("seed-") {
        return Ok(None);
    }
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    if queued.is_empty() {
        return Ok(None);
    }
    let tail = list_history_tail_updates(storage, app_kind, local_id)?;
    Ok(Some(AdoptedSeedState { row, cp, tail }))
}

fn clone_doc_with_peer(src: &LoroDoc, peer_id: u64) -> Result<LoroDoc, SyncError> {
    let snap = Zeroizing::new(export_full_history_snapshot(src)?);
    let cloned = create_document_with_peer_id(peer_id)?;
    import_snapshot(&cloned, &snap)?;
    Ok(cloned)
}

/// Re-applies any `seed-add:` additions (note text suffix, structured field
/// updates, or new rows) that were baked into a `seed-*+add` checkpoint and are
/// absent from `target`, without duplicating founding content.
fn reapply_missing_seed_additions(
    target: &LoroDoc,
    tail: &[DocumentHistoryUpdate],
) -> Result<(), SyncError> {
    let mut init_blobs = Vec::new();
    let mut add_blobs = Vec::new();
    for u in tail {
        if u.id.starts_with("seed-init:") {
            init_blobs.push(Zeroizing::new(decode_base64(&u.update_data)?));
        } else if u.id.starts_with("seed-add:") {
            add_blobs.push(Zeroizing::new(decode_base64(&u.update_data)?));
        }
    }
    if init_blobs.is_empty() || add_blobs.is_empty() {
        return Ok(());
    }
    let local_base = LoroDoc::new();
    import_updates(&local_base, &init_blobs)?;
    let local_full = LoroDoc::new();
    import_updates(&local_full, &init_blobs)?;
    import_updates(&local_full, &add_blobs)?;

    let (base_text, full_text) = (
        read_document_text(&local_base),
        read_document_text(&local_full),
    );
    if full_text != base_text
        && let Some(addition) = full_text
            .strip_prefix(&base_text)
            .map(|s| s.trim_start_matches('\n'))
            .filter(|s| !s.is_empty())
        && let Some(next) = append_note_addition(&read_document_text(target), addition)
    {
        set_document_text(target, &next)?;
    }
    let base_fields = read_raw_structured_fields(&local_base);
    let target_fields = read_raw_structured_fields(target);
    let mut patch = StringMap::new();
    for (key, val) in read_raw_structured_fields(&local_full) {
        if base_fields.get(key.as_str()) != Some(&val)
            && target_fields.get(key.as_str()) == base_fields.get(key.as_str())
            && let RawFieldValue::String(s) = val
        {
            let _ = patch.insert(key, Some(s));
        }
    }
    if !patch.is_empty() {
        write_structured_fields(target, &patch)?;
    }
    let base_rows: StringSet = list_document_rows(&local_base)
        .into_iter()
        .map(|r| r.id)
        .collect();
    let target_rows: StringSet = list_document_rows(target)
        .into_iter()
        .map(|r| r.id)
        .collect();
    for row in list_document_rows(&local_full) {
        if !base_rows.contains(row.id.as_str()) && !target_rows.contains(row.id.as_str()) {
            let attr = DocumentRowAttribution {
                user_id: row.updated_by,
                at: row.updated_at,
            };
            upsert_document_row(target, &row.id, &row.fields, &attr)?;
        }
    }
    Ok(())
}

/// Semantic fallback when an offline post-seed edit mutated a nested container
/// created by the discarded local seed peer (e.g., editing an existing seeded
/// row or attachment map whose Loro `ContainerID` differs from `signed`).
fn replay_post_seed_semantic(
    target: &LoroDoc,
    cp: &DocumentHistoryCheckpoint,
    local_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let seed_doc = LoroDoc::new();
    if !cp.snapshot.is_empty() {
        import_snapshot(&seed_doc, &Zeroizing::new(decode_base64(&cp.snapshot)?))?;
    }
    let (seed_text, local_text) = (read_document_text(&seed_doc), read_document_text(local_doc));
    if local_text != seed_text {
        set_document_text(target, &local_text)?;
    }
    let (seed_icon, local_icon) = (
        read_stored_document_icon(&seed_doc),
        read_stored_document_icon(local_doc),
    );
    if local_icon != seed_icon {
        let _ = write_stored_document_icon(target, local_icon.as_deref())?;
    }
    let seed_fields = read_raw_structured_fields(&seed_doc);
    let local_fields = read_raw_structured_fields(local_doc);
    let mut patch = StringMap::new();
    for (k, v) in &local_fields {
        if seed_fields.get(k.as_str()) != Some(v)
            && let RawFieldValue::String(s) = v
        {
            let _ = patch.insert(k.clone(), Some(s.clone()));
        }
    }
    for (k, _) in &seed_fields {
        if !local_fields.contains_key(k.as_str()) {
            let _ = patch.insert(k.clone(), None);
        }
    }
    if !patch.is_empty() {
        write_structured_fields(target, &patch)?;
    }
    let seed_rows: StringMap<_> = StringMap::from_pairs(
        list_document_rows(&seed_doc)
            .into_iter()
            .map(|r| (r.id.clone(), r)),
    );
    let local_rows = list_document_rows(local_doc);
    let local_row_ids: StringSet = local_rows.iter().map(|r| r.id.clone()).collect();
    for (id, _) in &seed_rows {
        if !local_row_ids.contains(id.as_str()) {
            let _ = delete_document_row(target, id)?;
        }
    }
    for row in local_rows {
        let changed = seed_rows
            .get(row.id.as_str())
            .is_none_or(|prev| prev.fields != row.fields);
        if changed {
            let attr = DocumentRowAttribution {
                user_id: row.updated_by,
                at: row.updated_at,
            };
            upsert_document_row(target, &row.id, &row.fields, &attr)?;
        }
    }
    let seed_atts: StringMap<_> = StringMap::from_pairs(
        list_document_attachments(&seed_doc)
            .into_iter()
            .map(|a| (a.slot_id.clone(), a)),
    );
    let local_atts = list_document_attachments(local_doc);
    let local_slots: StringSet = local_atts.iter().map(|a| a.slot_id.clone()).collect();
    let removed_slots: Vec<&str> = seed_atts
        .iter()
        .filter(|(slot, _)| !local_slots.contains(slot.as_str()))
        .map(|(slot, _)| slot.as_str())
        .collect();
    if !removed_slots.is_empty() {
        remove_document_attachments(target, &removed_slots)?;
    }
    let changed_atts: Vec<_> = local_atts
        .into_iter()
        .filter(|a| seed_atts.get(a.slot_id.as_str()) != Some(a))
        .collect();
    if !changed_atts.is_empty() {
        add_document_attachments(target, &changed_atts)?;
    }
    target.commit();
    Ok(())
}

/// Replays ONLY the edits made after `cp.end_version_vector` onto `working`,
/// leaving out all discarded local `seed-init:` operations. Tries exact CRDT
/// `carry_edits` on a scratch copy first and falls back to semantic diffing if
/// an edit mutated a nested container born under the discarded local seed peer.
fn replay_post_seed_edits(
    working: &mut LoroDoc,
    cp: &DocumentHistoryCheckpoint,
    local_doc: &LoroDoc,
    write_peer: u64,
) -> Result<(), SyncError> {
    local_doc.commit();
    let local_end_vv = encode_version_vector(local_doc);
    if satisfies_version_vector(Some(&cp.end_version_vector), &local_end_vv)? {
        return Ok(());
    }
    let seed_vv = decode_version_vector(Some(&cp.end_version_vector))?;
    let from = local_doc.vv_to_frontiers(&seed_vv);
    let diff = local_doc
        .diff(&from, &local_doc.oplog_frontiers())
        .map_err(EngineCrdtError::from)?;
    let candidate = clone_doc_with_peer(working, write_peer)?;
    if carry_edits(&candidate, &diff).is_ok() {
        candidate.commit();
        *working = candidate;
    } else {
        replay_post_seed_semantic(working, cp, local_doc)?;
    }
    Ok(())
}

fn commit_adopted_seed_replacement_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    expected_local_end_vv: &str,
    doc: &LoroDoc,
    commit: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    let icon = read_stored_document_icon(doc);
    let consumed_set: StringSet = commit.consumed_row_ids.iter().map(String::as_str).collect();
    run_in_savepoint(storage, "replace_adopted_seed_history", |tx| {
        let Some(mut live) =
            load_adopted_seed_state(tx, commit.app_kind, commit.local_id, Some(document_id))
                .map_err(|err| RepoError::InvalidInput(err.to_string()))?
        else {
            return Ok(false);
        };
        if Some(live.cp.revision.as_str()) != commit.expected_prev_rev
            || live.row.snapshot_end_version != expected_local_end_vv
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
            || load_adopted_seed_state(deps.storage, &self.app_kind, &self.local_id, None)?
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

    /// Completes the read-only remote `seedTag` check. Refuses to push duplicate
    /// local seed ops if verification was incomplete. When the server already
    /// holds the matching Continuity `seedTag`, atomically CAS-installs the
    /// verified signed history while carrying forward ONLY missing `seed-add:`
    /// additions and post-seed local user edits onto it.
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
        if verify.is_incomplete {
            return Err(SyncError::Protocol(format!(
                "adopted seed verification for {} hit page limit before confirming remote seedTag",
                self.document_id
            )));
        }
        let signed_ops = verify.signed.oplog_vv();
        if signed_ops.is_empty()
            || read_seed_tag(&verify.signed).as_deref() != Some(expected_seed_tag)
        {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let Some(state) = load_adopted_seed_state(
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
        let mut working = clone_doc_with_peer(&verify.signed, write_peer)?;
        if state.cp.revision.ends_with("+add") {
            reapply_missing_seed_additions(&working, &state.tail)?;
        }
        replay_post_seed_edits(&mut working, &state.cp, &local_recon.doc, write_peer)?;

        let signed_vv = encode_encoded_version_vector(&signed_ops);
        let unsent = if working.oplog_vv() == signed_ops {
            Zeroizing::new(Vec::new())
        } else {
            Zeroizing::new(export_updates_since(&working, Some(&signed_vv))?)
        };
        let snapshot = Zeroizing::new(export_full_history_snapshot(&working)?);
        let end_vv = encode_version_vector(&working);
        let consumed_row_ids: Vec<String> = state.tail.into_iter().map(|u| u.id).collect();
        let (new_rev, outbox_uid) = (random_uuid_v4(deps.rng)?, random_uuid_v4(deps.rng)?);
        let replaced = commit_adopted_seed_replacement_cas(
            deps.storage,
            &self.document_id,
            &state.row.snapshot_end_version,
            &working,
            &PeerRecoveryCommit {
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                expected_prev_rev: Some(&state.cp.revision),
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
        if !replaced {
            return Err(SyncError::Protocol(format!(
                "concurrent local write during adopted seed reconciliation for {}",
                self.document_id
            )));
        }
        if unsent.is_empty() {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
        } else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
        }
        Ok(None)
    }
}
