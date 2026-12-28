//! Three-way merge and post-seed edit replay helpers for
//! [`super::step_doc_seed_reconcile`].
//!
//! Positional CRDT `carry_edits` is ONLY used when the remote `signed` doc still
//! matches the local seed checkpoint's text and row order verbatim; whenever the
//! remote copy diverged (or a nested seeded container was edited), edits are
//! merged by three-way line diff (text), row ID (per-field, including deletions),
//! field key, and attachment slot ID so neither device's offline work is lost.

use std::ops::ControlFlow;

use loro::{ContainerID, ContainerType, Frontiers, ID, LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState,
};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DOCUMENT_FIELDS_MAP_KEY, DOCUMENT_TEXT_KEY, DocumentRowAttribution, RawFieldValue,
    add_document_attachments, delete_document_row, list_document_attachments, list_document_rows,
    read_document_text, read_raw_structured_fields, remove_document_attachments,
    replace_document_row, set_document_text, upsert_document_row, write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, carry_edits, create_document_with_peer_id, decode_base64,
    decode_version_vector, encode_version_vector, export_full_history_snapshot,
    get_import_blob_metadata, import_snapshot, import_updates, satisfies_version_vector,
};
use crate::editing::{read_stored_document_icon, write_stored_document_icon};
use crate::seed::deterministic::SeedProvenance;
use crate::seed::documents::append_note_addition;

use super::super::super::SyncError;

#[path = "step_doc_seed_owner.rs"]
pub(super) mod owner;
#[path = "step_doc_text_merge.rs"]
mod text_merge;

pub(super) fn clone_doc_with_peer(src: &LoroDoc, peer_id: u64) -> Result<LoroDoc, SyncError> {
    let snap = Zeroizing::new(export_full_history_snapshot(src)?);
    let cloned = create_document_with_peer_id(peer_id)?;
    import_snapshot(&cloned, &snap)?;
    Ok(cloned)
}

/// Collects every row `@id` that is currently present OR ever existed in `doc`'s
/// Loro history (including rows later removed by `delete_document_row`), so an
/// untouched `seed-add:` on another device never resurrects a deleted addition row.
fn historical_row_ids(doc: &LoroDoc) -> StringSet {
    let mut ids: StringSet = list_document_rows(doc).into_iter().map(|r| r.id).collect();
    let frontiers: Vec<_> = doc.oplog_frontiers().iter().collect();
    let mut map_cids = Vec::new();
    let _ = doc.travel_change_ancestors(&frontiers, &mut |meta| {
        for cid in doc.get_changed_containers_in(meta.id, meta.len) {
            if matches!(
                cid,
                ContainerID::Normal {
                    container_type: ContainerType::Map,
                    ..
                }
            ) {
                map_cids.push(cid);
            }
        }
        ControlFlow::Continue(())
    });
    for cid in map_cids {
        let map = doc.get_map(cid);
        if let Some(ValueOrContainer::Value(LoroValue::String(row_id))) = map.get("@id")
            && !row_id.is_empty()
        {
            ids.insert(row_id.as_ref().to_owned());
        }
    }
    ids
}

const MAX_HISTORICAL_TEXT_CHECKOUTS: usize = 512;

/// Returns `true` when `addition` is present in `doc`'s current text OR
/// appeared in any historical text state of `doc`, so an untouched `seed-add:`
/// on another device never resurrects a remotely edited or deleted note line.
fn historical_text_contained(doc: &LoroDoc, addition: &str) -> Result<bool, SyncError> {
    if append_note_addition(&read_document_text(doc), addition).is_none() {
        return Ok(true);
    }
    let text_cid = ContainerID::new_root(DOCUMENT_TEXT_KEY, ContainerType::Text);
    let frontiers: Vec<_> = doc.oplog_frontiers().iter().collect();
    let mut text_ends = Vec::new();
    let _ = doc.travel_change_ancestors(&frontiers, &mut |meta| {
        if meta.len > 0
            && doc
                .get_changed_containers_in(meta.id, meta.len)
                .contains(&text_cid)
        {
            let offset = i32::try_from(meta.len.saturating_sub(1)).unwrap_or(i32::MAX);
            text_ends.push(ID::new(
                meta.id.peer,
                meta.id.counter.saturating_add(offset),
            ));
        }
        ControlFlow::Continue(())
    });
    if text_ends.is_empty() {
        return Ok(false);
    }
    text_ends.reverse();
    let scratch = clone_doc_with_peer(doc, 1)?;
    let sampled: Vec<ID> = if text_ends.len() <= MAX_HISTORICAL_TEXT_CHECKOUTS {
        text_ends
    } else {
        let half = MAX_HISTORICAL_TEXT_CHECKOUTS / 2;
        let mut s = text_ends.get(..half).unwrap_or(&[]).to_vec();
        s.extend_from_slice(text_ends.get(text_ends.len() - half..).unwrap_or(&[]));
        s
    };
    for end_id in sampled {
        if scratch.checkout(&Frontiers::from_id(end_id)).is_ok()
            && append_note_addition(&read_document_text(&scratch), addition).is_none()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Applies ONLY genuinely missing deterministic seed additions (`base_doc` ->
/// `full_doc`) onto `target`, never overwriting remote edits or resurrecting
/// remote deletions of note text, addition fields, or rows.
fn reapply_seed_addition_diff(
    target: &LoroDoc,
    base_doc: &LoroDoc,
    full_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let (base_text, full_text) = (read_document_text(base_doc), read_document_text(full_doc));
    if full_text != base_text
        && let Some(addition) = full_text
            .strip_prefix(&base_text)
            .map(|s| s.trim_start_matches('\n'))
            .filter(|s| !s.is_empty())
        && !historical_text_contained(target, addition)?
        && let Some(next) = append_note_addition(&read_document_text(target), addition)
    {
        set_document_text(target, &next)?;
    }
    let base_fields = read_raw_structured_fields(base_doc);
    let target_fields = read_raw_structured_fields(target);
    let target_fields_map = target.get_map(DOCUMENT_FIELDS_MAP_KEY);
    let mut patch = StringMap::new();
    for (key, val) in read_raw_structured_fields(full_doc) {
        if base_fields.get(key.as_str()) == Some(&val) {
            continue;
        }
        let target_untouched = if base_fields.contains_key(key.as_str()) {
            target_fields.get(key.as_str()) == base_fields.get(key.as_str())
        } else {
            target_fields_map.get_last_editor(key.as_str()).is_none()
        };
        if target_untouched && let RawFieldValue::String(s) = val {
            let _ = patch.insert(key, Some(s));
        }
    }
    if !patch.is_empty() {
        write_structured_fields(target, &patch)?;
    }
    let base_rows: StringSet = list_document_rows(base_doc)
        .into_iter()
        .map(|r| r.id)
        .collect();
    let seen_target_rows = historical_row_ids(target);
    for row in list_document_rows(full_doc) {
        if !base_rows.contains(row.id.as_str()) && !seen_target_rows.contains(row.id.as_str()) {
            let attr = DocumentRowAttribution {
                user_id: row.updated_by,
                at: row.updated_at,
            };
            upsert_document_row(target, &row.id, &row.fields, &attr)?;
        }
    }
    target.commit();
    Ok(())
}

/// Re-applies any `seed-add:` additions (note text suffix, structured field
/// updates, or new rows) that were baked into a `seed-*+add` checkpoint (i.e.
/// covered by `cp_end_vv`) and are absent from `target`, without duplicating
/// founding content or resurrecting remote edits/deletions.
pub(super) fn reapply_missing_seed_additions(
    target: &LoroDoc,
    cp_end_vv: &str,
    tail: &[DocumentHistoryUpdate],
) -> Result<(), SyncError> {
    let mut init_blobs = Vec::new();
    let mut add_blobs = Vec::new();
    for u in tail {
        match SeedProvenance::parse_update_id(&u.id) {
            Some(SeedProvenance::Initial) => {
                init_blobs.push(Zeroizing::new(decode_base64(&u.update_data)?));
            }
            Some(SeedProvenance::Addition)
                if let HistoryUpdateState::QueuedLocal {
                    partial: Some(ref range),
                    ..
                } = u.state
                    && satisfies_version_vector(Some(cp_end_vv), &range.end_version_vector)? =>
            {
                add_blobs.push(Zeroizing::new(decode_base64(&u.update_data)?));
            }
            _ => {}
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
    reapply_seed_addition_diff(target, &local_base, &local_full)
}

fn merge_fields_three_way(
    target: &LoroDoc,
    seed_doc: &LoroDoc,
    local_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let seed_fields = read_raw_structured_fields(seed_doc);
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
    Ok(())
}

fn merge_rows_by_id_three_way(
    target: &LoroDoc,
    seed_doc: &LoroDoc,
    local_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let seed_rows: StringMap<_> = StringMap::from_pairs(
        list_document_rows(seed_doc)
            .into_iter()
            .map(|r| (r.id.clone(), r)),
    );
    let target_rows: StringMap<_> = StringMap::from_pairs(
        list_document_rows(target)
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
        let attr = DocumentRowAttribution {
            user_id: row.updated_by,
            at: row.updated_at,
        };
        if let Some(seed_row) = seed_rows.get(row.id.as_str()) {
            if seed_row.fields == row.fields {
                continue;
            }
            let mut merged = target_rows
                .get(row.id.as_str())
                .map_or_else(|| seed_row.fields.clone(), |r| r.fields.clone());
            for (k, v) in &row.fields {
                if seed_row.fields.get(k.as_str()) != Some(v) {
                    let _ = merged.insert(k.clone(), v.clone());
                }
            }
            for (k, _) in &seed_row.fields {
                if !row.fields.contains_key(k.as_str()) {
                    let _ = merged.remove(k.as_str());
                }
            }
            replace_document_row(target, &row.id, &merged, &attr)?;
        } else if let Some(target_row) = target_rows.get(row.id.as_str()) {
            if target_row.fields != row.fields {
                let mut merged = target_row.fields.clone();
                for (k, v) in &row.fields {
                    let _ = merged.insert(k.clone(), v.clone());
                }
                replace_document_row(target, &row.id, &merged, &attr)?;
            }
        } else {
            upsert_document_row(target, &row.id, &row.fields, &attr)?;
        }
    }
    Ok(())
}

fn merge_attachments_three_way(
    target: &LoroDoc,
    seed_doc: &LoroDoc,
    local_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let seed_atts: StringMap<_> = StringMap::from_pairs(
        list_document_attachments(seed_doc)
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
    Ok(())
}

fn replay_post_seed_semantic(
    target: &LoroDoc,
    seed_doc: &LoroDoc,
    local_doc: &LoroDoc,
) -> Result<(), SyncError> {
    let merged_text = text_merge::merge_three_way_text(
        &read_document_text(seed_doc),
        &read_document_text(target),
        &read_document_text(local_doc),
    );
    if merged_text != read_document_text(target) {
        set_document_text(target, &merged_text)?;
    }
    let (seed_icon, local_icon) = (
        read_stored_document_icon(seed_doc),
        read_stored_document_icon(local_doc),
    );
    if local_icon != seed_icon {
        let _ = write_stored_document_icon(target, local_icon.as_deref())?;
    }
    merge_fields_three_way(target, seed_doc, local_doc)?;
    merge_rows_by_id_three_way(target, seed_doc, local_doc)?;
    merge_attachments_three_way(target, seed_doc, local_doc)?;
    target.commit();
    Ok(())
}

/// Carries local edits (`base_doc` -> `local_doc`, starting at `from`) onto
/// `working`, using positional Loro `carry_edits` ONLY when `working`'s text
/// and row ID order match `base_doc` verbatim and container IDs still align;
/// otherwise merges semantically by diff3 text, icon, fields, row ID, and
/// attachment slot ID.
pub(crate) fn carry_or_merge_doc_edits(
    working: &mut LoroDoc,
    base_doc: &LoroDoc,
    local_doc: &LoroDoc,
    from: &Frontiers,
    write_peer: u64,
) -> Result<(), SyncError> {
    let same_text = read_document_text(working) == read_document_text(base_doc);
    let working_row_ids: Vec<String> = list_document_rows(working)
        .into_iter()
        .map(|r| r.id)
        .collect();
    let base_row_ids: Vec<String> = list_document_rows(base_doc)
        .into_iter()
        .map(|r| r.id)
        .collect();
    if same_text && working_row_ids == base_row_ids {
        let diff = local_doc
            .diff(from, &local_doc.oplog_frontiers())
            .map_err(EngineCrdtError::from)?;
        let candidate = clone_doc_with_peer(working, write_peer)?;
        if carry_edits(&candidate, &diff).is_ok() {
            candidate.commit();
            *working = candidate;
            return Ok(());
        }
    }
    replay_post_seed_semantic(working, base_doc, local_doc)
}

/// Replays ONLY post-checkpoint edits onto `working`, separating uncompacted
/// `seed-add:` tail rows (applied via `reapply_seed_addition_diff` so untouched
/// additions never overwrite or resurrect remote edits/deletions) from user
/// edit segments (merged via `carry_or_merge_doc_edits`).
pub(super) fn replay_post_seed_edits(
    working: &mut LoroDoc,
    cp: &DocumentHistoryCheckpoint,
    tail: &[DocumentHistoryUpdate],
    local_doc: &LoroDoc,
    write_peer: u64,
) -> Result<(), SyncError> {
    local_doc.commit();
    let local_end_vv = encode_version_vector(local_doc);
    if satisfies_version_vector(Some(&cp.end_version_vector), &local_end_vv)? {
        return Ok(());
    }
    let cur = LoroDoc::new();
    if !cp.snapshot.is_empty() {
        import_snapshot(&cur, &Zeroizing::new(decode_base64(&cp.snapshot)?))?;
    }
    let ordered = owner::order_tail_causally(Some(cp), tail)?;
    let mut post_cp: Vec<&DocumentHistoryUpdate> = Vec::new();
    for row in ordered {
        if SeedProvenance::Initial.matches_update_id(&row.id) {
            continue;
        }
        let covered = if let HistoryUpdateState::QueuedLocal {
            partial: Some(range),
            ..
        } = &row.state
        {
            satisfies_version_vector(Some(&cp.end_version_vector), &range.end_version_vector)?
        } else {
            let blob = Zeroizing::new(decode_base64(&row.update_data)?);
            let meta = get_import_blob_metadata(&blob)?;
            satisfies_version_vector(
                Some(&cp.end_version_vector),
                &meta.partial_end_version_vector,
            )?
        };
        if !covered {
            post_cp.push(row);
        }
    }
    if post_cp.is_empty() {
        let seed_vv = decode_version_vector(Some(&cp.end_version_vector))?;
        let from = local_doc.vv_to_frontiers(&seed_vv);
        return carry_or_merge_doc_edits(working, &cur, local_doc, &from, write_peer);
    }
    let mut idx = 0;
    while idx < post_cp.len() {
        let Some(&row) = post_cp.get(idx) else {
            break;
        };
        if SeedProvenance::Addition.matches_update_id(&row.id) {
            let before_add = clone_doc_with_peer(&cur, 1)?;
            owner::import_row_into(&cur, row)?;
            reapply_seed_addition_diff(working, &before_add, &cur)?;
            idx += 1;
            continue;
        }
        if SeedProvenance::is_seed_update(&row.id) {
            owner::import_row_into(&cur, row)?;
            idx += 1;
            continue;
        }
        let before = clone_doc_with_peer(&cur, 1)?;
        let from = cur.oplog_frontiers();
        while let Some(&edit_row) = post_cp
            .get(idx)
            .filter(|r| !SeedProvenance::is_seed_update(&r.id))
        {
            owner::import_row_into(&cur, edit_row)?;
            idx += 1;
        }
        carry_or_merge_doc_edits(working, &before, &cur, &from, write_peer)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "step_doc_seed_merge_tests.rs"]
mod tests;
