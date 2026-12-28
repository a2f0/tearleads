//! Three-way merge and post-seed edit replay helpers for
//! [`super::step_doc_seed_reconcile`].
//!
//! Positional CRDT `carry_edits` is ONLY used when the remote `signed` doc still
//! matches the local seed checkpoint's text and row order verbatim; whenever the
//! remote copy diverged (or a nested seeded container was edited), edits are
//! merged by three-way line diff (text), row ID (per-field), field key, and
//! attachment slot ID so neither device's offline work is lost or mispositioned.

use loro::LoroDoc;
use tearleads_client::repos::history::DocumentHistoryCheckpoint;
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    DocumentRowAttribution, RawFieldValue, add_document_attachments, delete_document_row,
    list_document_attachments, list_document_rows, read_document_text, read_raw_structured_fields,
    remove_document_attachments, set_document_text, upsert_document_row, write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, carry_edits, create_document_with_peer_id, decode_base64,
    decode_version_vector, encode_version_vector, export_full_history_snapshot, import_snapshot,
    satisfies_version_vector,
};
use crate::editing::{read_stored_document_icon, write_stored_document_icon};

use super::super::super::SyncError;

const MAX_LCS_CELLS: usize = 250_000;

pub(super) fn clone_doc_with_peer(src: &LoroDoc, peer_id: u64) -> Result<LoroDoc, SyncError> {
    let snap = Zeroizing::new(export_full_history_snapshot(src)?);
    let cloned = create_document_with_peer_id(peer_id)?;
    import_snapshot(&cloned, &snap)?;
    Ok(cloned)
}

fn split_lines(s: &str) -> Vec<&str> {
    if s.is_empty() {
        Vec::new()
    } else {
        s.split('\n').collect()
    }
}

/// Computes LCS anchor index pairs `(left_idx, right_idx)` where
/// `left[left_idx] == right[right_idx]`, panic-free without raw indexing.
fn lcs_anchors(left: &[&str], right: &[&str]) -> Option<Vec<(usize, usize)>> {
    let (rows, cols_inner) = (left.len(), right.len());
    if rows.saturating_mul(cols_inner) > MAX_LCS_CELLS {
        return None;
    }
    let stride = cols_inner + 1;
    let mut table = vec![0_u32; (rows + 1) * stride];
    for row in (0..rows).rev() {
        let Some(&left_line) = left.get(row) else {
            continue;
        };
        for col in (0..cols_inner).rev() {
            let val = if right.get(col).copied() == Some(left_line) {
                table
                    .get((row + 1) * stride + (col + 1))
                    .copied()
                    .unwrap_or(0)
                    + 1
            } else {
                let down = table.get((row + 1) * stride + col).copied().unwrap_or(0);
                let across = table.get(row * stride + (col + 1)).copied().unwrap_or(0);
                down.max(across)
            };
            if let Some(cell) = table.get_mut(row * stride + col) {
                *cell = val;
            }
        }
    }
    let mut pairs = Vec::new();
    let (mut row, mut col) = (0, 0);
    while row < rows && col < cols_inner {
        if left.get(row) == right.get(col) {
            pairs.push((row, col));
            row += 1;
            col += 1;
        } else {
            let down = table.get((row + 1) * stride + col).copied().unwrap_or(0);
            let across = table.get(row * stride + (col + 1)).copied().unwrap_or(0);
            if down >= across {
                row += 1;
            } else {
                col += 1;
            }
        }
    }
    Some(pairs)
}

fn merge_mid_lines<'a>(
    base_mid: &[&'a str],
    remote_mid: &[&'a str],
    local_mid: &[&'a str],
    out: &mut Vec<&'a str>,
) {
    let (Some(base_remote), Some(base_local)) = (
        lcs_anchors(base_mid, remote_mid),
        lcs_anchors(base_mid, local_mid),
    ) else {
        out.extend_from_slice(remote_mid);
        out.extend_from_slice(local_mid);
        return;
    };
    let mut remote_by_base = vec![None; base_mid.len()];
    for (base_idx, remote_idx) in base_remote {
        if let Some(slot) = remote_by_base.get_mut(base_idx) {
            *slot = Some(remote_idx);
        }
    }
    let mut local_by_base = vec![None; base_mid.len()];
    for (base_idx, local_idx) in base_local {
        if let Some(slot) = local_by_base.get_mut(base_idx) {
            *slot = Some(local_idx);
        }
    }
    let (mut prev_base, mut prev_remote, mut prev_local) = (0, 0, 0);
    for base_idx in 0..=base_mid.len() {
        let next_anchor = if base_idx == base_mid.len() {
            Some((remote_mid.len(), local_mid.len()))
        } else {
            remote_by_base
                .get(base_idx)
                .copied()
                .flatten()
                .zip(local_by_base.get(base_idx).copied().flatten())
        };
        let Some((remote_idx, local_idx)) = next_anchor else {
            continue;
        };
        let base_chunk = base_mid.get(prev_base..base_idx).unwrap_or(&[]);
        let remote_chunk = remote_mid.get(prev_remote..remote_idx).unwrap_or(&[]);
        let local_chunk = local_mid.get(prev_local..local_idx).unwrap_or(&[]);
        if remote_chunk == local_chunk || local_chunk == base_chunk {
            out.extend_from_slice(remote_chunk);
        } else if remote_chunk == base_chunk {
            out.extend_from_slice(local_chunk);
        } else {
            out.extend_from_slice(remote_chunk);
            out.extend_from_slice(local_chunk);
        }
        if let Some(&anchor_line) = base_mid.get(base_idx) {
            out.push(anchor_line);
        }
        (prev_base, prev_remote, prev_local) = (base_idx + 1, remote_idx + 1, local_idx + 1);
    }
}

/// Deterministic three-way line merge of `(base, remote, local)` preserving
/// non-overlapping edits from both sides and never silently dropping either
/// side on a same-region conflict.
pub(super) fn merge_three_way_text(base: &str, remote: &str, local: &str) -> String {
    if local == base {
        return remote.to_owned();
    }
    if remote == base {
        return local.to_owned();
    }
    if remote == local {
        return remote.to_owned();
    }
    let (base_all, remote_all, local_all) =
        (split_lines(base), split_lines(remote), split_lines(local));
    let min_len = base_all.len().min(remote_all.len()).min(local_all.len());
    let mut pre = 0;
    while pre < min_len
        && base_all.get(pre) == remote_all.get(pre)
        && base_all.get(pre) == local_all.get(pre)
    {
        pre += 1;
    }
    let mut suf = 0;
    while pre + suf < min_len
        && base_all.get(base_all.len() - 1 - suf) == remote_all.get(remote_all.len() - 1 - suf)
        && base_all.get(base_all.len() - 1 - suf) == local_all.get(local_all.len() - 1 - suf)
    {
        suf += 1;
    }
    let base_mid = base_all.get(pre..base_all.len() - suf).unwrap_or(&[]);
    let remote_mid = remote_all.get(pre..remote_all.len() - suf).unwrap_or(&[]);
    let local_mid = local_all.get(pre..local_all.len() - suf).unwrap_or(&[]);

    let mut out: Vec<&str> = Vec::with_capacity(remote_all.len() + local_all.len());
    out.extend_from_slice(base_all.get(..pre).unwrap_or(&[]));
    merge_mid_lines(base_mid, remote_mid, local_mid, &mut out);
    out.extend_from_slice(base_all.get(base_all.len() - suf..).unwrap_or(&[]));
    out.join("\n")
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
            upsert_document_row(target, &row.id, &merged, &attr)?;
        } else if !target_rows.contains_key(row.id.as_str()) {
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
    let merged_text = merge_three_way_text(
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
