//! Oplog-native counter-exact field/row-cell blame winners and chronological
//! per-field / per-row revision history derived from
//! `LoroDoc::export_json_updates_without_peer_compression`.

use std::cmp::Ordering;

use loro::{
    ContainerID, ContainerType, JsonListOp, JsonMapOp, JsonOpContent, JsonSchema, LoroDoc,
    LoroValue, PeerID, VersionVector,
};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::crdt::document_shape::{DOCUMENT_FIELDS_MAP_KEY, DOCUMENT_ROWS_LIST_KEY};

use super::blame::OpIdResolver;
use super::blame_types::{
    DocumentAttributionInterval, FieldHistoryEntry, RowCellChange, RowHistoryEntry,
};
use super::error::EditingError;

pub(super) const ROW_ID_KEY: &str = "@id";
pub(super) const ROW_CREATED_AT_KEY: &str = "@createdAt";
pub(super) const ROW_UPDATED_AT_KEY: &str = "@updatedAt";

pub(super) struct MapKeyWinner {
    pub(super) lamport: u32,
    pub(super) peer: PeerID,
    pub(super) counter: i32,
    pub(super) value: Option<String>,
}

impl MapKeyWinner {
    fn beats(&self, other: &Self) -> bool {
        (self.lamport, self.peer) > (other.lamport, other.peer)
    }
}

pub(super) fn map_winner_key(prefix: &str, key: &str) -> String {
    format!("{prefix}\0{key}")
}

pub(super) fn export_oplog(doc: &LoroDoc) -> Result<JsonSchema, EditingError> {
    doc.export_json_updates_without_peer_compression(&VersionVector::new(), &doc.state_vv())
        .map_err(|err| EditingError::InvalidInput(format!("failed to export Loro oplog: {err}")))
}

pub(super) fn op_lamport(change_lamport: u32, change_counter: i32, op_counter: i32) -> u32 {
    let delta = u32::try_from(op_counter.saturating_sub(change_counter)).unwrap_or(0);
    change_lamport.saturating_add(delta)
}

pub(super) fn is_root_container(
    cid: &ContainerID,
    expected_name: &str,
    expected_type: ContainerType,
) -> bool {
    matches!(
        cid,
        ContainerID::Root { name, container_type }
            if name.as_str() == expected_name && *container_type == expected_type
    )
}

pub(super) fn format_loro_value_string(value: &LoroValue) -> Option<String> {
    match value {
        LoroValue::String(s) => Some((**s).clone()),
        LoroValue::Bool(b) => Some(if *b { "true" } else { "false" }.to_owned()),
        LoroValue::I64(n) => Some(n.to_string()),
        LoroValue::Double(f) => Some(tearleads_core::canonical::format_js_number(*f)),
        _ => None,
    }
}

pub(super) fn record_lww_winner(
    map: &mut StringMap<MapKeyWinner>,
    key: &str,
    candidate: MapKeyWinner,
) {
    match map.get_mut(key) {
        Some(existing) => {
            if candidate.beats(existing) {
                *existing = candidate;
            }
        }
        None => {
            let _ = map.insert(key.to_owned(), candidate);
        }
    }
}

/// Extracts exact LWW winning `(lamport, peer, counter, value)` entries for
/// every root `fields` key (`prefix = ""`) and every nested map container
/// (`prefix = cid.to_string()`), keyed by `"{prefix}\0{key}"`.
#[inline(never)]
pub(super) fn collect_map_winners(schema: &JsonSchema) -> StringMap<MapKeyWinner> {
    let mut winners: StringMap<MapKeyWinner> = StringMap::new();

    for change in &schema.changes {
        let peer = change.id.peer;
        for op in &change.ops {
            let JsonOpContent::Map(map_op) = &op.content else {
                continue;
            };
            let prefix =
                if is_root_container(&op.container, DOCUMENT_FIELDS_MAP_KEY, ContainerType::Map) {
                    String::new()
                } else if matches!(
                    op.container,
                    ContainerID::Normal {
                        container_type: ContainerType::Map,
                        ..
                    }
                ) {
                    op.container.to_string()
                } else {
                    continue;
                };
            let (key, value) = match map_op {
                JsonMapOp::Insert { key, value } => (key.as_str(), format_loro_value_string(value)),
                JsonMapOp::Delete { key } => (key.as_str(), None),
            };
            let composite = map_winner_key(&prefix, key);
            record_lww_winner(
                &mut winners,
                &composite,
                MapKeyWinner {
                    lamport: op_lamport(change.lamport, change.id.counter, op.counter),
                    peer,
                    counter: op.counter,
                    value,
                },
            );
        }
    }

    winners
}

/// Compares two operations by Lamport time, peer and counter.
fn in_op_order(left: (u32, &str, i32), right: (u32, &str, i32)) -> Ordering {
    left.0
        .cmp(&right.0)
        .then_with(|| compare_canonical_strings(left.1, right.1))
        .then_with(|| left.2.cmp(&right.2))
}

/// Returns chronological revisions of structured field `field_key` in `fields`,
/// ordered by `(lamport, op_peer_id, op_counter)` with counter-exact attribution.
///
/// # Errors
/// Returns [`EditingError`] if exporting the document oplog fails.
pub fn inspect_field_history(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
    field_key: &str,
) -> Result<Vec<FieldHistoryEntry>, EditingError> {
    let schema = export_oplog(doc)?;
    let resolver = OpIdResolver::new(segments);
    let mut entries = Vec::new();

    for change in &schema.changes {
        let peer_str = change.id.peer.to_string();
        for op in &change.ops {
            if !is_root_container(&op.container, DOCUMENT_FIELDS_MAP_KEY, ContainerType::Map) {
                continue;
            }
            let JsonOpContent::Map(map_op) = &op.content else {
                continue;
            };
            let (key, deleted, value) = match map_op {
                JsonMapOp::Insert { key, value } => {
                    (key.as_str(), false, format_loro_value_string(value))
                }
                JsonMapOp::Delete { key } => (key.as_str(), true, None),
            };
            if key != field_key {
                continue;
            }
            let writer = resolver.resolve(&peer_str, op.counter);
            entries.push(FieldHistoryEntry {
                op_peer_id: peer_str.clone(),
                op_counter: op.counter,
                lamport: op_lamport(change.lamport, change.id.counter, op.counter),
                committed_at: change.timestamp,
                deleted,
                value,
                writer,
            });
        }
    }

    tearleads_core::canonical::sort_stable_by(&mut entries, |l, r| {
        in_op_order(
            (l.lamport, &l.op_peer_id, l.op_counter),
            (r.lamport, &r.op_peer_id, r.op_counter),
        )
    });
    Ok(entries)
}

pub(super) struct RowContainerIndex {
    pub(super) elem_to_cid: StringMap<String>,
    pub(super) cid_to_row_id: StringMap<String>,
}

pub(super) fn elem_key(peer: PeerID, counter: i32) -> String {
    format!("{peer}:{counter}")
}

pub(super) fn build_row_container_index(schema: &JsonSchema) -> RowContainerIndex {
    let mut elem_to_cid: StringMap<String> = StringMap::new();
    let mut cid_to_row_id: StringMap<String> = StringMap::new();

    for change in &schema.changes {
        for op in &change.ops {
            if is_root_container(&op.container, DOCUMENT_ROWS_LIST_KEY, ContainerType::List)
                && let JsonOpContent::List(JsonListOp::Insert { value, .. }) = &op.content
            {
                for (offset, item) in value.iter().enumerate() {
                    if let LoroValue::Container(cid) = item {
                        let elem_counter = op
                            .counter
                            .saturating_add(i32::try_from(offset).unwrap_or(0));
                        let _ = elem_to_cid
                            .insert(elem_key(change.id.peer, elem_counter), cid.to_string());
                    }
                }
            } else if matches!(
                op.container,
                ContainerID::Normal {
                    container_type: ContainerType::Map,
                    ..
                }
            ) && let JsonOpContent::Map(JsonMapOp::Insert { key, value }) = &op.content
                && key == ROW_ID_KEY
                && let Some(row_id) = format_loro_value_string(value)
                && !row_id.is_empty()
            {
                let _ = cid_to_row_id.insert(op.container.to_string(), row_id);
            }
        }
    }

    RowContainerIndex {
        elem_to_cid,
        cid_to_row_id,
    }
}

struct PendingRowEntry {
    cid: String,
    action: &'static str,
    op_counter: i32,
    lamport: u32,
    cell_changes: Vec<RowCellChange>,
}

struct RowHistoryChangeCtx<'a> {
    peer_str: &'a str,
    committed_at: i64,
    resolver: &'a OpIdResolver<'a>,
}

fn flush_pending_row_entry(
    pending: &mut Option<PendingRowEntry>,
    ctx: &RowHistoryChangeCtx<'_>,
    entries: &mut Vec<RowHistoryEntry>,
) {
    let Some(mut entry) = pending.take() else {
        return;
    };
    tearleads_core::canonical::sort_stable_by(&mut entry.cell_changes, |l, r| {
        compare_canonical_strings(&l.field_key, &r.field_key)
    });
    entries.push(RowHistoryEntry {
        op_peer_id: ctx.peer_str.to_owned(),
        op_counter: entry.op_counter,
        lamport: entry.lamport,
        committed_at: ctx.committed_at,
        action: entry.action.to_owned(),
        cell_changes: entry.cell_changes,
        writer: ctx.resolver.resolve(ctx.peer_str, entry.op_counter),
    });
}

fn apply_row_map_op(
    pending: &mut Option<PendingRowEntry>,
    ctx: &RowHistoryChangeCtx<'_>,
    op_counter: i32,
    lamport: u32,
    cid_str: String,
    map_op: &JsonMapOp,
    entries: &mut Vec<RowHistoryEntry>,
) {
    if pending.as_ref().is_some_and(|p| p.cid != cid_str) {
        flush_pending_row_entry(pending, ctx, entries);
    }
    let (key, deleted, value) = match map_op {
        JsonMapOp::Insert { key, value } => (key.as_str(), false, format_loro_value_string(value)),
        JsonMapOp::Delete { key } => (key.as_str(), true, None),
    };
    if key == ROW_CREATED_AT_KEY {
        if pending.is_none() {
            *pending = Some(PendingRowEntry {
                cid: cid_str,
                action: "created",
                op_counter,
                lamport,
                cell_changes: Vec::new(),
            });
        }
    } else if key == ROW_UPDATED_AT_KEY {
        flush_pending_row_entry(pending, ctx, entries);
    } else if !key.starts_with('@') {
        if pending
            .as_ref()
            .is_some_and(|p| p.cell_changes.iter().any(|c| c.field_key == key))
        {
            flush_pending_row_entry(pending, ctx, entries);
        }
        let entry = pending.get_or_insert_with(|| PendingRowEntry {
            cid: cid_str,
            action: "updated",
            op_counter,
            lamport,
            cell_changes: Vec::new(),
        });
        entry.cell_changes.push(RowCellChange {
            field_key: key.to_owned(),
            deleted,
            value,
        });
    }
}

fn collect_row_history_for_change(
    change: &loro::JsonChange,
    idx: &RowContainerIndex,
    resolver: &OpIdResolver<'_>,
    row_id: &str,
    entries: &mut Vec<RowHistoryEntry>,
) {
    let peer_str = change.id.peer.to_string();
    let ctx = RowHistoryChangeCtx {
        peer_str: &peer_str,
        committed_at: change.timestamp,
        resolver,
    };
    let mut pending: Option<PendingRowEntry> = None;

    for op in &change.ops {
        let lamp = op_lamport(change.lamport, change.id.counter, op.counter);
        if is_root_container(&op.container, DOCUMENT_ROWS_LIST_KEY, ContainerType::List) {
            match &op.content {
                JsonOpContent::List(JsonListOp::Insert { value, .. }) => {
                    for (offset, item) in value.iter().enumerate() {
                        if let LoroValue::Container(cid) = item {
                            let cid_str = cid.to_string();
                            if idx.cid_to_row_id.get(&cid_str).map(String::as_str) == Some(row_id) {
                                flush_pending_row_entry(&mut pending, &ctx, entries);
                                let c = op
                                    .counter
                                    .saturating_add(i32::try_from(offset).unwrap_or(0));
                                pending = Some(PendingRowEntry {
                                    cid: cid_str,
                                    action: "created",
                                    op_counter: c,
                                    lamport: op_lamport(change.lamport, change.id.counter, c),
                                    cell_changes: Vec::new(),
                                });
                            }
                        }
                    }
                }
                JsonOpContent::List(JsonListOp::Delete { start_id, len, .. }) => {
                    let count = i32::try_from(len.unsigned_abs()).unwrap_or(0);
                    for offset in 0..count {
                        let key = elem_key(start_id.peer, start_id.counter.saturating_add(offset));
                        if idx
                            .elem_to_cid
                            .get(&key)
                            .and_then(|cid| idx.cid_to_row_id.get(cid))
                            .map(String::as_str)
                            == Some(row_id)
                        {
                            flush_pending_row_entry(&mut pending, &ctx, entries);
                            entries.push(RowHistoryEntry {
                                op_peer_id: peer_str.clone(),
                                op_counter: op.counter,
                                lamport: lamp,
                                committed_at: change.timestamp,
                                action: "deleted".to_owned(),
                                cell_changes: Vec::new(),
                                writer: resolver.resolve(&peer_str, op.counter),
                            });
                        }
                    }
                }
                _ => {}
            }
            continue;
        }

        let cid_str = op.container.to_string();
        if idx.cid_to_row_id.get(&cid_str).map(String::as_str) == Some(row_id)
            && let JsonOpContent::Map(map_op) = &op.content
        {
            apply_row_map_op(
                &mut pending,
                &ctx,
                op.counter,
                lamp,
                cid_str,
                map_op,
                entries,
            );
        }
    }

    flush_pending_row_entry(&mut pending, &ctx, entries);
}

/// Returns chronological revisions (creation, cell updates, deletion) for row
/// `row_id` in `rows`, ordered by `(lamport, op_peer_id, op_counter)`.
///
/// # Errors
/// Returns [`EditingError`] if exporting the document oplog fails.
pub fn inspect_row_history(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
    row_id: &str,
) -> Result<Vec<RowHistoryEntry>, EditingError> {
    let schema = export_oplog(doc)?;
    let resolver = OpIdResolver::new(segments);
    let idx = build_row_container_index(&schema);
    let mut entries = Vec::new();
    for change in &schema.changes {
        collect_row_history_for_change(change, &idx, &resolver, row_id, &mut entries);
    }
    tearleads_core::canonical::sort_stable_by(&mut entries, |l, r| {
        in_op_order(
            (l.lamport, &l.op_peer_id, l.op_counter),
            (r.lamport, &r.op_peer_id, r.op_counter),
        )
    });
    Ok(entries)
}
