//! Oplog-native deleted text region and deleted row tombstone recovery with
//! both creator/author and deleter counter-exact attribution.

use loro::{ContainerType, JsonListOp, JsonOpContent, JsonTextOp, LoroDoc, PeerID};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::crdt::document_shape::{DOCUMENT_ROWS_LIST_KEY, DOCUMENT_TEXT_KEY};

use super::blame::OpIdResolver;
use super::blame_oplog::{
    MapKeyWinner, ROW_CREATED_AT_KEY, build_row_container_index, collect_map_winners, elem_key,
    export_oplog, is_root_container, op_lamport,
};
use super::blame_types::{DeletedRowTombstone, DeletedTextRegion, DocumentAttributionInterval};
use super::error::EditingError;

struct TextInsertRun {
    peer: PeerID,
    start_counter: i32,
    end_counter: i32,
    text: String,
}

fn slice_chars_range(text: &str, start_char: usize, end_char: usize) -> &str {
    if start_char >= end_char {
        return "";
    }
    let mut byte_start = text.len();
    let mut byte_end = text.len();
    for (idx, (byte_idx, _)) in text.char_indices().enumerate() {
        if idx == start_char {
            byte_start = byte_idx;
        }
        if idx == end_char {
            byte_end = byte_idx;
            break;
        }
    }
    text.get(byte_start..byte_end).unwrap_or("")
}

struct DeleteOpRange<'a> {
    change: &'a loro::JsonChange,
    op_counter: i32,
    author_peer: PeerID,
    del_start: i32,
    del_end: i32,
    backward: bool,
}

fn push_deleted_op_regions(
    del: &DeleteOpRange<'_>,
    inserts: &[TextInsertRun],
    resolver: &OpIdResolver<'_>,
    keyed_regions: &mut Vec<(u32, DeletedTextRegion)>,
) {
    let first = inserts.partition_point(|run| {
        run.peer < del.author_peer
            || (run.peer == del.author_peer && run.end_counter <= del.del_start)
    });
    let author_peer_str = del.author_peer.to_string();
    let deleter_peer_str = del.change.id.peer.to_string();

    for run in inserts.get(first..).unwrap_or(&[]) {
        if run.peer != del.author_peer || run.start_counter >= del.del_end {
            break;
        }
        if run.end_counter <= del.del_start {
            continue;
        }
        let ov_start = del.del_start.max(run.start_counter);
        let ov_end = del.del_end.min(run.end_counter);
        let rel_start = usize::try_from(ov_start - run.start_counter).unwrap_or(0);
        let rel_end = usize::try_from(ov_end - run.start_counter).unwrap_or(0);
        let slice = slice_chars_range(&run.text, rel_start, rel_end);
        if slice.is_empty() {
            continue;
        }
        for (seg_start, seg_end, author) in
            resolver.split_counter_range(&author_peer_str, ov_start, ov_end)
        {
            let (del_lo, del_hi) = if del.backward {
                (
                    del.op_counter
                        .saturating_add(del.del_end.saturating_sub(seg_end)),
                    del.op_counter
                        .saturating_add(del.del_end.saturating_sub(seg_start)),
                )
            } else {
                (
                    del.op_counter
                        .saturating_add(seg_start.saturating_sub(del.del_start)),
                    del.op_counter
                        .saturating_add(seg_end.saturating_sub(del.del_start)),
                )
            };
            for (ds, de, deleter) in resolver.split_counter_range(&deleter_peer_str, del_lo, del_hi)
            {
                let (sub_author_start, sub_author_end) = if del.backward {
                    (
                        del.del_end
                            .saturating_sub(de.saturating_sub(del.op_counter)),
                        del.del_end
                            .saturating_sub(ds.saturating_sub(del.op_counter)),
                    )
                } else {
                    (
                        del.del_start
                            .saturating_add(ds.saturating_sub(del.op_counter)),
                        del.del_start
                            .saturating_add(de.saturating_sub(del.op_counter)),
                    )
                };
                let sub_start = usize::try_from(sub_author_start - ov_start).unwrap_or(0);
                let sub_end = usize::try_from(sub_author_end - ov_start).unwrap_or(0);
                let sub_text = slice_chars_range(slice, sub_start, sub_end);
                if sub_text.is_empty() {
                    continue;
                }
                let piece_lamp = op_lamport(del.change.lamport, del.change.id.counter, ds);
                keyed_regions.push((
                    piece_lamp,
                    DeletedTextRegion {
                        text: sub_text.to_owned(),
                        author_peer_id: author_peer_str.clone(),
                        author_start_counter: sub_author_start,
                        author_end_counter: sub_author_end,
                        author: author.clone(),
                        deleter_peer_id: deleter_peer_str.clone(),
                        deleter_counter: ds,
                        deleter_committed_at: del.change.timestamp,
                        deleter,
                    },
                ));
            }
        }
    }
}

/// Recovers deleted text regions from `doc.get_text("text")` oplog tombstones,
/// resolving both original-author and deleter counter-exact attribution.
///
/// # Errors
/// Returns [`EditingError`] if exporting the document oplog fails.
pub fn inspect_deleted_regions(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
) -> Result<Vec<DeletedTextRegion>, EditingError> {
    let schema = export_oplog(doc)?;
    let resolver = OpIdResolver::new(segments);
    let mut inserts: Vec<TextInsertRun> = Vec::new();

    for change in &schema.changes {
        for op in &change.ops {
            if !is_root_container(&op.container, DOCUMENT_TEXT_KEY, ContainerType::Text) {
                continue;
            }
            if let JsonOpContent::Text(JsonTextOp::Insert { text, .. }) = &op.content {
                let char_len = i32::try_from(text.chars().count()).unwrap_or(0);
                if char_len > 0 {
                    inserts.push(TextInsertRun {
                        peer: change.id.peer,
                        start_counter: op.counter,
                        end_counter: op.counter.saturating_add(char_len),
                        text: text.clone(),
                    });
                }
            }
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut inserts, |l, r| {
        l.peer
            .cmp(&r.peer)
            .then_with(|| l.start_counter.cmp(&r.start_counter))
    });

    let mut keyed_regions: Vec<(u32, DeletedTextRegion)> = Vec::new();
    for change in &schema.changes {
        for op in &change.ops {
            if !is_root_container(&op.container, DOCUMENT_TEXT_KEY, ContainerType::Text) {
                continue;
            }
            let JsonOpContent::Text(JsonTextOp::Delete { start_id, len, .. }) = &op.content else {
                continue;
            };
            let del_len = i32::try_from(len.unsigned_abs()).unwrap_or(0);
            if del_len <= 0 {
                continue;
            }
            let del = DeleteOpRange {
                change,
                op_counter: op.counter,
                author_peer: start_id.peer,
                del_start: start_id.counter,
                del_end: start_id.counter.saturating_add(del_len),
                backward: *len < 0,
            };
            push_deleted_op_regions(&del, &inserts, &resolver, &mut keyed_regions);
        }
    }

    tearleads_core::canonical::sort_stable_by(&mut keyed_regions, |(ll, lr), (rl, rr)| {
        ll.cmp(rl)
            .then_with(|| compare_canonical_strings(&lr.deleter_peer_id, &rr.deleter_peer_id))
            .then_with(|| lr.deleter_counter.cmp(&rr.deleter_counter))
            .then_with(|| compare_canonical_strings(&lr.author_peer_id, &rr.author_peer_id))
            .then_with(|| lr.author_start_counter.cmp(&rr.author_start_counter))
    });
    Ok(keyed_regions.into_iter().map(|(_, r)| r).collect())
}

/// Recovers deleted row tombstones from `doc.get_list("rows")` with last cell
/// values, creator attribution, and deleter attribution.
///
/// Concurrent deletes of the same row by multiple peers emit one tombstone
/// entry per delete op so every deleter's verified identity, counter, and
/// timestamp are preserved.
///
/// # Errors
/// Returns [`EditingError`] if exporting the document oplog fails.
pub fn inspect_deleted_rows(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
) -> Result<Vec<DeletedRowTombstone>, EditingError> {
    let schema = export_oplog(doc)?;
    let resolver = OpIdResolver::new(segments);
    let idx = build_row_container_index(&schema);
    let winners = collect_map_winners(&schema);
    let mut winners_by_container: StringMap<Vec<(&str, &MapKeyWinner)>> = StringMap::new();
    for (composite, winner) in &winners {
        if let Some((cid, key)) = composite.split_once('\0')
            && !cid.is_empty()
        {
            if let Some(list) = winners_by_container.get_mut(cid) {
                list.push((key, winner));
            } else {
                let _ = winners_by_container.insert(cid.to_owned(), vec![(key, winner)]);
            }
        }
    }

    let mut keyed: Vec<(u32, DeletedRowTombstone)> = Vec::new();
    for change in &schema.changes {
        let deleter_peer = change.id.peer.to_string();
        for op in &change.ops {
            if !is_root_container(&op.container, DOCUMENT_ROWS_LIST_KEY, ContainerType::List) {
                continue;
            }
            let JsonOpContent::List(JsonListOp::Delete { start_id, len, .. }) = &op.content else {
                continue;
            };
            let count = i32::try_from(len.unsigned_abs()).unwrap_or(0);
            let lamp = op_lamport(change.lamport, change.id.counter, op.counter);
            let deleted_by = resolver.resolve(&deleter_peer, op.counter);
            for offset in 0..count {
                let elem_counter = start_id.counter.saturating_add(offset);
                let Some(cid_key) = idx.elem_to_cid.get(&elem_key(start_id.peer, elem_counter))
                else {
                    continue;
                };
                let row_id = idx.cid_to_row_id.get(cid_key).cloned().unwrap_or_default();
                let mut fields = StringMap::new();
                let mut created_by = None;
                if let Some(entries) = winners_by_container.get(cid_key) {
                    for &(k, w) in entries {
                        if k == ROW_CREATED_AT_KEY {
                            created_by = resolver.resolve(&w.peer.to_string(), w.counter);
                        } else if !k.starts_with('@')
                            && let Some(val) = &w.value
                        {
                            let _ = fields.insert(k.to_owned(), val.clone());
                        }
                    }
                }
                if created_by.is_none() {
                    created_by = resolver.resolve(&start_id.peer.to_string(), elem_counter);
                }
                keyed.push((
                    lamp,
                    DeletedRowTombstone {
                        row_id,
                        fields,
                        created_by,
                        deleted_by: deleted_by.clone(),
                        delete_peer_id: deleter_peer.clone(),
                        delete_counter: op.counter,
                        deleted_at: change.timestamp,
                    },
                ));
            }
        }
    }

    tearleads_core::canonical::sort_stable_by(&mut keyed, |(ll, lr), (rl, rr)| {
        ll.cmp(rl)
            .then_with(|| compare_canonical_strings(&lr.delete_peer_id, &rr.delete_peer_id))
            .then_with(|| lr.delete_counter.cmp(&rr.delete_counter))
            .then_with(|| compare_canonical_strings(&lr.row_id, &rr.row_id))
    });
    Ok(keyed.into_iter().map(|(_, t)| t).collect())
}
