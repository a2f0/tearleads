//! Three-way merge and post-seed edit replay helpers for
//! [`super::step_doc_seed_reconcile`].
//!
//! Positional CRDT `carry_edits` is ONLY used when the remote `signed` doc still
//! matches the local seed checkpoint's text and row order verbatim; whenever the
//! remote copy diverged (or a nested seeded container was edited), edits are
//! merged by three-way line diff (text), row ID (per-field, including deletions),
//! field key, and attachment slot ID so neither device's offline work is lost.

use loro::LoroDoc;
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState,
};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentRowAttribution, RawFieldValue, add_document_attachments, delete_document_row,
    list_document_attachments, list_document_rows, read_document_text, read_raw_structured_fields,
    remove_document_attachments, replace_document_row, set_document_text, upsert_document_row,
    write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, carry_edits, create_document_with_peer_id, decode_base64,
    decode_version_vector, encode_version_vector, export_full_history_snapshot, import_snapshot,
    import_updates, satisfies_version_vector,
};
use crate::editing::{read_stored_document_icon, write_stored_document_icon};

use super::super::super::SyncError;

#[path = "step_doc_text_merge.rs"]
mod text_merge;

pub(super) fn clone_doc_with_peer(src: &LoroDoc, peer_id: u64) -> Result<LoroDoc, SyncError> {
    let snap = Zeroizing::new(export_full_history_snapshot(src)?);
    let cloned = create_document_with_peer_id(peer_id)?;
    import_snapshot(&cloned, &snap)?;
    Ok(cloned)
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

/// Replays ONLY the edits made after `cp.end_version_vector` onto `working`,
/// leaving out discarded local `seed-init:` operations. Uses positional Loro
/// `carry_edits` ONLY when `working`'s text and row ID order still match the
/// local seed checkpoint verbatim; otherwise merges by three-way text diff, row
/// ID, field key, and attachment slot ID.
pub(super) fn replay_post_seed_edits(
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
    let seed_doc = LoroDoc::new();
    if !cp.snapshot.is_empty() {
        import_snapshot(&seed_doc, &Zeroizing::new(decode_base64(&cp.snapshot)?))?;
    }
    let same_text = read_document_text(working) == read_document_text(&seed_doc);
    let working_row_ids: Vec<String> = list_document_rows(working)
        .into_iter()
        .map(|r| r.id)
        .collect();
    let seed_row_ids: Vec<String> = list_document_rows(&seed_doc)
        .into_iter()
        .map(|r| r.id)
        .collect();
    if same_text && working_row_ids == seed_row_ids {
        let seed_vv = decode_version_vector(Some(&cp.end_version_vector))?;
        let from = local_doc.vv_to_frontiers(&seed_vv);
        let diff = local_doc
            .diff(&from, &local_doc.oplog_frontiers())
            .map_err(EngineCrdtError::from)?;
        let candidate = clone_doc_with_peer(working, write_peer)?;
        if carry_edits(&candidate, &diff).is_ok() {
            candidate.commit();
            *working = candidate;
            return Ok(());
        }
    }
    replay_post_seed_semantic(working, &seed_doc, local_doc)
}

/// One chronological replay step derived from an unsynced owner self-contact's
/// history tail around its `seed-owner:` merge row(s).
enum OwnerReplaySegment {
    /// Additive pre-merge preservation for an app-bootstrapped contact with no
    /// `seed-init:` baseline: preserves only values present in `pre_merge` that
    /// the first `seed-owner:` kept (i.e., user customizations rather than `"You"`).
    BootstrappedPreMerge {
        pre_merge: LoroDoc,
        post_first_owner: LoroDoc,
    },
    /// Three-way semantic replay of one contiguous non-`seed-*` user edit run
    /// (covering edits, field clears, per-field row merges, row deletions,
    /// attachment additions/removals, icons, and text diffs).
    UserEditSegment { before: LoroDoc, after: LoroDoc },
}

/// Ordered replay plan for an unsynced owner self-contact containing one or
/// more `seed-owner:` updates.
pub(super) struct OwnerMergeReplayPlan {
    segments: Vec<OwnerReplaySegment>,
    pub(super) lineage_vv: String,
}

fn import_row_into(doc: &LoroDoc, row: &DocumentHistoryUpdate) -> Result<(), SyncError> {
    let blob = Zeroizing::new(decode_base64(&row.update_data)?);
    import_updates(doc, &[blob])?;
    Ok(())
}

/// Orders `tail` rows causally using their partial version ranges so backward
/// clock jumps in `created_at` never trigger `UnresolvedDependencies` during
/// segment-by-segment owner-merge replay.
fn order_tail_causally<'a>(
    cp: Option<&DocumentHistoryCheckpoint>,
    tail: &'a [DocumentHistoryUpdate],
) -> Result<Vec<&'a DocumentHistoryUpdate>, SyncError> {
    let mut ordered = Vec::with_capacity(tail.len());
    let mut remaining: Vec<&DocumentHistoryUpdate> = tail.iter().collect();
    let acc = LoroDoc::new();
    if let Some(c) = cp.filter(|c| !c.snapshot.is_empty()) {
        import_snapshot(&acc, &Zeroizing::new(decode_base64(&c.snapshot)?))?;
    }
    while !remaining.is_empty() {
        let cur_vv = encode_version_vector(&acc);
        let ready = remaining.iter().position(|row| match &row.state {
            HistoryUpdateState::QueuedLocal {
                partial: Some(p), ..
            }
            | HistoryUpdateState::Outbox {
                partial: Some(p), ..
            } => satisfies_version_vector(Some(&cur_vv), &p.start_version_vector).unwrap_or(false),
            _ => true,
        });
        let row = remaining.remove(ready.unwrap_or(0));
        let _ = import_row_into(&acc, row);
        ordered.push(row);
    }
    Ok(ordered)
}

pub(super) fn build_owner_merge_plan(
    cp: Option<&DocumentHistoryCheckpoint>,
    tail: &[DocumentHistoryUpdate],
) -> Result<Option<OwnerMergeReplayPlan>, SyncError> {
    let tail = order_tail_causally(cp, tail)?;
    let Some(first_owner) = tail.iter().position(|u| u.id.starts_with("seed-owner:")) else {
        return Ok(None);
    };
    let Some(last_owner) = tail.iter().rposition(|u| u.id.starts_with("seed-owner:")) else {
        return Ok(None);
    };
    let has_pure_seed_cp = cp.is_some_and(|c| {
        c.revision.starts_with("seed-")
            && tail
                .get(..first_owner)
                .unwrap_or(&[])
                .iter()
                .any(|u| u.id.starts_with("seed-init:"))
    });
    let cur = LoroDoc::new();
    if let Some(c) = cp.filter(|c| !c.snapshot.is_empty()) {
        import_snapshot(&cur, &Zeroizing::new(decode_base64(&c.snapshot)?))?;
    }
    let mut segments = Vec::new();
    let start_idx = if has_pure_seed_cp {
        0
    } else {
        for row in tail.get(..first_owner).unwrap_or(&[]) {
            import_row_into(&cur, row)?;
        }
        let pre_merge = clone_doc_with_peer(&cur, 1)?;
        if let Some(owner_row) = tail.get(first_owner) {
            import_row_into(&cur, owner_row)?;
        }
        let post_first_owner = clone_doc_with_peer(&cur, 1)?;
        segments.push(OwnerReplaySegment::BootstrappedPreMerge {
            pre_merge,
            post_first_owner,
        });
        first_owner + 1
    };
    let mut lineage_vv = if start_idx > last_owner {
        encode_version_vector(&cur)
    } else {
        String::new()
    };
    let mut idx = start_idx;
    while idx < tail.len() {
        let Some(&row) = tail.get(idx) else {
            break;
        };
        if row.id.starts_with("seed-") {
            import_row_into(&cur, row)?;
            if idx == last_owner {
                lineage_vv = encode_version_vector(&cur);
            }
            idx += 1;
            continue;
        }
        let before = clone_doc_with_peer(&cur, 1)?;
        while let Some(&edit_row) = tail.get(idx).filter(|r| !r.id.starts_with("seed-")) {
            import_row_into(&cur, edit_row)?;
            idx += 1;
        }
        let after = clone_doc_with_peer(&cur, 1)?;
        segments.push(OwnerReplaySegment::UserEditSegment { before, after });
    }
    Ok(Some(OwnerMergeReplayPlan {
        segments,
        lineage_vv,
    }))
}

fn replay_bootstrapped_pre_merge(
    target: &LoroDoc,
    pre_merge: &LoroDoc,
    post_first_owner: &LoroDoc,
) -> Result<(), SyncError> {
    let pre_fields = read_raw_structured_fields(pre_merge);
    let post_fields = read_raw_structured_fields(post_first_owner);
    let target_fields = read_raw_structured_fields(target);
    let mut patch = StringMap::new();
    for (k, pre_val) in &pre_fields {
        if k == "isSelf" || k == "seedTag" {
            continue;
        }
        if post_fields.get(k.as_str()) == Some(pre_val)
            && target_fields.get(k.as_str()) != Some(pre_val)
            && let RawFieldValue::String(s) = pre_val
        {
            let _ = patch.insert(k.clone(), Some(s.clone()));
        }
    }
    if !patch.is_empty() {
        write_structured_fields(target, &patch)?;
    }

    let post_rows: StringMap<_> = list_document_rows(post_first_owner)
        .into_iter()
        .map(|r| (r.id, r.fields))
        .collect();
    let target_rows: StringMap<_> = list_document_rows(target)
        .into_iter()
        .map(|r| (r.id, r.fields))
        .collect();
    for row in list_document_rows(pre_merge) {
        if post_rows.get(row.id.as_str()) == Some(&row.fields)
            && target_rows.get(row.id.as_str()) != Some(&row.fields)
        {
            let attr = DocumentRowAttribution {
                user_id: row.updated_by,
                at: row.updated_at,
            };
            upsert_document_row(target, &row.id, &row.fields, &attr)?;
        }
    }

    let post_slots: StringSet = list_document_attachments(post_first_owner)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let target_slots: StringSet = list_document_attachments(target)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let added_atts: Vec<_> = list_document_attachments(pre_merge)
        .into_iter()
        .filter(|a| {
            post_slots.contains(a.slot_id.as_str()) && !target_slots.contains(a.slot_id.as_str())
        })
        .collect();
    if !added_atts.is_empty() {
        add_document_attachments(target, &added_atts)?;
    }

    let (pre_icon, post_icon) = (
        read_stored_document_icon(pre_merge),
        read_stored_document_icon(post_first_owner),
    );
    if pre_icon.is_some() && pre_icon == post_icon && pre_icon != read_stored_document_icon(target)
    {
        let _ = write_stored_document_icon(target, pre_icon.as_deref())?;
    }

    let (pre_text, post_text) = (
        read_document_text(pre_merge),
        read_document_text(post_first_owner),
    );
    if !pre_text.is_empty() && pre_text == post_text {
        let target_text = read_document_text(target);
        let merged = text_merge::merge_three_way_text("", &target_text, &pre_text);
        if merged != target_text {
            set_document_text(target, &merged)?;
        }
    }
    target.commit();
    Ok(())
}

/// Replays every user edit segment (bootstrapped pre-merge customizations,
/// edits between multiple `seed-owner:` merges, deletions/per-field row edits
/// relative to a `seed-init:` base, and post-merge edits) onto `working`.
pub(super) fn replay_owner_merge_plan(
    working: &LoroDoc,
    plan: &OwnerMergeReplayPlan,
) -> Result<(), SyncError> {
    for segment in &plan.segments {
        match segment {
            OwnerReplaySegment::BootstrappedPreMerge {
                pre_merge,
                post_first_owner,
            } => replay_bootstrapped_pre_merge(working, pre_merge, post_first_owner)?,
            OwnerReplaySegment::UserEditSegment { before, after } => {
                replay_post_seed_semantic(working, before, after)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "step_doc_seed_merge_tests.rs"]
mod tests;
