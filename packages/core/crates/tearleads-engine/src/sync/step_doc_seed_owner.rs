//! Owner self-contact (`isSelf`) 409 reconciliation helpers for
//! [`super::step_doc_seed_reconcile`]: causal tail ordering across peers,
//! segment-by-segment owner-merge replay, and cross-version (`v1`/`v2`
//! `seedTag` mismatch) owner-seed merging without row duplication.

use loro::LoroDoc;
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, DocumentHistoryUpdate};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentRowAttribution, RawFieldValue, add_document_attachments, list_document_attachments,
    list_document_rows, read_document_text, read_raw_structured_fields, set_document_text,
    upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    decode_base64, encode_version_vector, get_import_blob_metadata, import_snapshot,
    import_updates, satisfies_version_vector,
};
use crate::editing::{read_stored_document_icon, write_stored_document_icon};
use crate::seed::documents::AVATAR_PHOTO_FIELD;
use crate::seed::owner_merge::{
    OWNER_SEEDED_FIELDS_KEY, OWNER_SEEDED_ROWS_KEY, OWNER_SEEDED_SLOTS_KEY, read_owner_seeded_set,
    write_owner_seeded_set,
};

use super::super::super::super::SyncError;
use super::text_merge;
use super::{clone_doc_with_peer, replay_post_seed_semantic};

/// Returns `true` when `doc` is an owner self-contact (`fields["isSelf"]`).
pub(in crate::sync::step_doc_finalize::seed_reconcile) fn is_owner_self_contact(
    doc: &LoroDoc,
) -> bool {
    matches!(
        read_raw_structured_fields(doc).get("isSelf"),
        Some(RawFieldValue::String(s)) if s == "1" || s == "true"
    )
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
    /// Three-way semantic replay of one contiguous non-`seed-*` user edit run.
    UserEditSegment { before: LoroDoc, after: LoroDoc },
}

/// Ordered replay plan for an unsynced owner self-contact containing one or
/// more `seed-owner:` updates.
pub(in crate::sync::step_doc_finalize::seed_reconcile) struct OwnerMergeReplayPlan {
    segments: Vec<OwnerReplaySegment>,
    pub(in crate::sync::step_doc_finalize::seed_reconcile) lineage_vv: String,
    pub(in crate::sync::step_doc_finalize::seed_reconcile) latest_seed_doc: LoroDoc,
}

fn import_row_into(doc: &LoroDoc, row: &DocumentHistoryUpdate) -> Result<(), SyncError> {
    let blob = Zeroizing::new(decode_base64(&row.update_data)?);
    import_updates(doc, &[blob])?;
    Ok(())
}

/// Orders `tail` rows causally using each blob's `dependency_version_vector`
/// (cross-peer `start_frontiers`), so backward clock jumps in `created_at`
/// across distinct device/seed peers never trigger `UnresolvedDependencies`.
fn order_tail_causally<'a>(
    cp: Option<&DocumentHistoryCheckpoint>,
    tail: &'a [DocumentHistoryUpdate],
) -> Result<Vec<&'a DocumentHistoryUpdate>, SyncError> {
    let mut decoded = Vec::with_capacity(tail.len());
    for row in tail {
        let blob = Zeroizing::new(decode_base64(&row.update_data)?);
        let dep_vv = get_import_blob_metadata(&blob)?.dependency_version_vector;
        decoded.push((row, blob, dep_vv));
    }
    let mut ordered = Vec::with_capacity(tail.len());
    let acc = LoroDoc::new();
    if let Some(c) = cp.filter(|c| !c.snapshot.is_empty()) {
        import_snapshot(&acc, &Zeroizing::new(decode_base64(&c.snapshot)?))?;
    }
    while !decoded.is_empty() {
        let cur_vv = encode_version_vector(&acc);
        let Some(idx) = decoded.iter().position(|(_, _, dep_vv)| {
            satisfies_version_vector(Some(&cur_vv), dep_vv).unwrap_or(false)
        }) else {
            return Err(SyncError::Protocol(
                "owner-merge history tail has unresolved causal dependencies".to_owned(),
            ));
        };
        let (row, blob, _) = decoded.remove(idx);
        import_updates(&acc, &[blob])?;
        ordered.push(row);
    }
    Ok(ordered)
}

pub(in crate::sync::step_doc_finalize::seed_reconcile) fn build_owner_merge_plan(
    cp: Option<&DocumentHistoryCheckpoint>,
    tail: &[DocumentHistoryUpdate],
) -> Result<Option<OwnerMergeReplayPlan>, SyncError> {
    let tail = order_tail_causally(cp, tail)?;
    let Some(first_owner) = tail.iter().position(|u| {
        crate::seed::deterministic::SeedProvenance::parse_update_id(&u.id)
            == Some(crate::seed::deterministic::SeedProvenance::OwnerMerge)
    }) else {
        return Ok(None);
    };
    let Some(last_owner) = tail.iter().rposition(|u| {
        crate::seed::deterministic::SeedProvenance::parse_update_id(&u.id)
            == Some(crate::seed::deterministic::SeedProvenance::OwnerMerge)
    }) else {
        return Ok(None);
    };
    let has_pure_seed_cp = cp.is_some_and(|c| {
        c.revision.starts_with("seed-")
            && tail.get(..first_owner).unwrap_or(&[]).iter().any(|u| {
                crate::seed::deterministic::SeedProvenance::parse_update_id(&u.id)
                    == Some(crate::seed::deterministic::SeedProvenance::Initial)
            })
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
    let mut latest_seed_doc = clone_doc_with_peer(&cur, 1)?;
    let mut idx = start_idx;
    while idx < tail.len() {
        let Some(&row) = tail.get(idx) else {
            break;
        };
        if crate::seed::deterministic::SeedProvenance::parse_update_id(&row.id).is_some() {
            import_row_into(&cur, row)?;
            if idx == last_owner {
                lineage_vv = encode_version_vector(&cur);
                latest_seed_doc = clone_doc_with_peer(&cur, 1)?;
            }
            idx += 1;
            continue;
        }
        let before = clone_doc_with_peer(&cur, 1)?;
        while let Some(&edit_row) = tail.get(idx).filter(|r| {
            crate::seed::deterministic::SeedProvenance::parse_update_id(&r.id).is_none()
        }) {
            import_row_into(&cur, edit_row)?;
            idx += 1;
        }
        let after = clone_doc_with_peer(&cur, 1)?;
        segments.push(OwnerReplaySegment::UserEditSegment { before, after });
    }
    Ok(Some(OwnerMergeReplayPlan {
        segments,
        lineage_vv,
        latest_seed_doc,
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
pub(in crate::sync::step_doc_finalize::seed_reconcile) fn replay_owner_merge_plan(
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

/// Merges brand-new seeded fields, rows, and attachment slots from a different
/// Continuity dataset version (`local_seed_doc`) onto `target` (remote `signed`
/// owner contact) using the synced `seededOwner*` markers so unchanged rows are
/// never duplicated and remote user customizations/deletions are never clobbered.
pub(in crate::sync::step_doc_finalize::seed_reconcile) fn merge_owner_seed_version_onto(
    target: &LoroDoc,
    local_seed_doc: &LoroDoc,
    expected_seed_tag: &str,
) -> Result<(), SyncError> {
    let mut remote_slots = read_owner_seeded_set(target, OWNER_SEEDED_SLOTS_KEY);
    let local_seeded_slots = read_owner_seeded_set(local_seed_doc, OWNER_SEEDED_SLOTS_KEY);
    let mut live_slots: StringSet = list_document_attachments(target)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let mut missing_atts = Vec::new();
    for att in list_document_attachments(local_seed_doc) {
        if !local_seeded_slots.contains(att.slot_id.as_str()) {
            continue;
        }
        if remote_slots.contains(att.slot_id.as_str()) || live_slots.contains(att.slot_id.as_str())
        {
            remote_slots.insert(att.slot_id);
            continue;
        }
        live_slots.insert(att.slot_id.clone());
        remote_slots.insert(att.slot_id.clone());
        missing_atts.push(att);
    }
    let mut changed = !missing_atts.is_empty();
    if !missing_atts.is_empty() {
        add_document_attachments(target, &missing_atts)?;
    }

    let mut remote_fields = read_owner_seeded_set(target, OWNER_SEEDED_FIELDS_KEY);
    let local_seeded_fields = read_owner_seeded_set(local_seed_doc, OWNER_SEEDED_FIELDS_KEY);
    let target_fields = read_raw_structured_fields(target);
    let mut patch = StringMap::new();
    for (k, val) in read_raw_structured_fields(local_seed_doc) {
        if k == "isSelf" || !local_seeded_fields.contains(k.as_str()) {
            continue;
        }
        if remote_fields.contains(k.as_str()) {
            continue;
        }
        let RawFieldValue::String(v) = val else {
            continue;
        };
        if k == AVATAR_PHOTO_FIELD && !live_slots.contains(v.as_str()) {
            remote_fields.insert(k);
            continue;
        }
        let current = match target_fields.get(k.as_str()) {
            Some(RawFieldValue::String(s)) => s.trim(),
            _ => "",
        };
        if (current.is_empty() || (k == "firstName" && current == "You")) && current != v {
            patch.insert(k.clone(), Some(v));
        }
        remote_fields.insert(k);
    }
    if !patch.is_empty() {
        write_structured_fields(target, &patch)?;
        changed = true;
    }

    let mut remote_rows = read_owner_seeded_set(target, OWNER_SEEDED_ROWS_KEY);
    let local_seeded_rows = read_owner_seeded_set(local_seed_doc, OWNER_SEEDED_ROWS_KEY);
    let target_rows = list_document_rows(target);
    let mut target_row_ids: StringSet = target_rows.iter().map(|r| r.id.clone()).collect();
    for row in list_document_rows(local_seed_doc) {
        if !local_seeded_rows.contains(row.id.as_str()) {
            continue;
        }
        if remote_rows.contains(row.id.as_str())
            || target_row_ids.contains(row.id.as_str())
            || target_rows.iter().any(|r| r.fields == row.fields)
        {
            remote_rows.insert(row.id);
            continue;
        }
        let attr = DocumentRowAttribution {
            user_id: row.updated_by,
            at: row.updated_at,
        };
        upsert_document_row(target, &row.id, &row.fields, &attr)?;
        target_row_ids.insert(row.id.clone());
        remote_rows.insert(row.id);
        changed = true;
    }

    if changed {
        write_owner_seeded_set(target, OWNER_SEEDED_FIELDS_KEY, &remote_fields)
            .map_err(|e| SyncError::Protocol(e.to_string()))?;
        write_owner_seeded_set(target, OWNER_SEEDED_ROWS_KEY, &remote_rows)
            .map_err(|e| SyncError::Protocol(e.to_string()))?;
        write_owner_seeded_set(target, OWNER_SEEDED_SLOTS_KEY, &remote_slots)
            .map_err(|e| SyncError::Protocol(e.to_string()))?;
        write_seed_tag(target, expected_seed_tag)?;
        target.commit();
    }
    Ok(())
}
