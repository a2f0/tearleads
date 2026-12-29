//! Oplog-native span-based text blame and counter-exact structured field &
//! row-level writer attribution across all 26 Tearleads document kinds.

use loro::{LoroDoc, PeerID};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::crdt::document_shape::{
    DOCUMENT_FIELDS_MAP_KEY, list_document_rows_with_container_ids, read_document_kind,
};

use super::blame_oplog::{
    MapKeyWinner, ROW_CREATED_AT_KEY, ROW_UPDATED_AT_KEY, collect_map_winners, export_oplog,
    map_winner_key,
};
pub use super::blame_oplog::{inspect_field_history, inspect_row_history};
pub use super::blame_text::{
    extract_text_char_blame_source, summarize_document_blame, summarize_text_blame_from_doc,
};
pub use super::blame_tombstones::{inspect_deleted_regions, inspect_deleted_rows};
pub use super::blame_types::{
    CharacterOpId, DeletedRowTombstone, DeletedTextRegion, DocumentAttributionInterval,
    DocumentBlameRange, DocumentBlameReport, DocumentCharacterBlame, DocumentCharacterBlameSummary,
    DocumentContributor, DocumentFieldBlame, DocumentRowBlame, DocumentTextBlameSummary,
    FieldEditor, FieldHistoryEntry, OpIdAttribution, PeerWriterAttribution, RowCellChange,
    RowHistoryEntry, TextCharBlameSource,
};
use super::error::EditingError;

pub(super) struct OpIdResolver<'a> {
    by_peer: StringMap<Vec<&'a DocumentAttributionInterval>>,
}

impl<'a> OpIdResolver<'a> {
    pub(super) fn new(segments: &'a [DocumentAttributionInterval]) -> Self {
        let mut by_peer: StringMap<Vec<&'a DocumentAttributionInterval>> = StringMap::new();
        for seg in segments {
            if seg.end_counter <= seg.start_counter {
                continue;
            }
            if let Some(list) = by_peer.get_or_insert_with(&seg.peer_id, Vec::new) {
                list.push(seg);
            }
        }
        for list in by_peer.values_mut_unordered() {
            tearleads_core::canonical::sort_stable_by_key(list, |seg| {
                (seg.start_counter, seg.end_counter)
            });
        }
        Self { by_peer }
    }

    pub(super) fn resolve(&self, peer_id: &str, counter: i32) -> Option<OpIdAttribution> {
        let list = self.by_peer.get(peer_id)?;
        let idx = upper_bound_start(list, counter);
        if idx == 0 {
            return None;
        }
        let seg = list.get(idx - 1)?;
        if counter >= seg.end_counter {
            return None;
        }
        Some(OpIdAttribution {
            writer_user_id: seg.writer_user_id.clone(),
            writer_key_fingerprint: seg.writer_key_fingerprint.clone(),
            authority_kind: seg.authority_kind.clone(),
        })
    }

    /// Splits a contiguous counter span `[start, end)` on `peer_id` into
    /// maximal sub-intervals with uniform attribution in `O(log I + k)`.
    pub(super) fn split_counter_range(
        &self,
        peer_id: &str,
        start: i32,
        end: i32,
    ) -> Vec<(i32, i32, Option<OpIdAttribution>)> {
        if end <= start {
            return Vec::new();
        }
        let Some(list) = self.by_peer.get(peer_id) else {
            return vec![(start, end, None)];
        };
        let mut out = Vec::new();
        let mut cursor = start;
        let mut idx = upper_bound_start(list, start).saturating_sub(1);
        while cursor < end {
            let Some(seg) = list.get(idx) else {
                out.push((cursor, end, None));
                break;
            };
            if seg.end_counter <= cursor {
                idx += 1;
                continue;
            }
            if seg.start_counter >= end {
                out.push((cursor, end, None));
                break;
            }
            if seg.start_counter > cursor {
                let gap_end = seg.start_counter.min(end);
                out.push((cursor, gap_end, None));
                cursor = gap_end;
                continue;
            }
            let hit_end = seg.end_counter.min(end);
            out.push((
                cursor,
                hit_end,
                Some(OpIdAttribution {
                    writer_user_id: seg.writer_user_id.clone(),
                    writer_key_fingerprint: seg.writer_key_fingerprint.clone(),
                    authority_kind: seg.authority_kind.clone(),
                }),
            ));
            cursor = hit_end;
            if seg.end_counter <= cursor {
                idx += 1;
            }
        }
        out
    }
}

fn upper_bound_start(list: &[&DocumentAttributionInterval], counter: i32) -> usize {
    let mut low = 0_usize;
    let mut high = list.len();
    while low < high {
        let mid = low + (high - low) / 2;
        if let Some(seg) = list.get(mid)
            && seg.start_counter > counter
        {
            high = mid;
        } else {
            low = mid + 1;
        }
    }
    low
}

/// Resolves a single `(peer_id, counter)` op ID against attribution intervals.
#[must_use]
pub fn resolve_op_id_attribution(
    segments: &[DocumentAttributionInterval],
    peer_id: &str,
    counter: i32,
) -> Option<OpIdAttribution> {
    OpIdResolver::new(segments).resolve(peer_id, counter)
}

/// Aggregates attribution intervals into per-signing-identity op counts,
/// ordered by `op_count DESC`, then canonical `writer_user_id` & fingerprint.
#[must_use]
pub fn summarize_document_contributors(
    segments: &[DocumentAttributionInterval],
) -> Vec<DocumentContributor> {
    let mut by_writer: StringMap<DocumentContributor> = StringMap::new();
    for seg in segments {
        let diff = i64::from(seg.end_counter) - i64::from(seg.start_counter);
        let Ok(op_count) = u64::try_from(diff) else {
            continue;
        };
        if op_count == 0 {
            continue;
        }
        let key = format!("{}\0{}", seg.writer_user_id, seg.writer_key_fingerprint);
        if let Some(entry) = by_writer.get_mut(&key) {
            entry.op_count = entry.op_count.saturating_add(op_count);
        } else {
            let _ = by_writer.insert(
                key,
                DocumentContributor {
                    writer_user_id: seg.writer_user_id.clone(),
                    writer_key_fingerprint: seg.writer_key_fingerprint.clone(),
                    op_count,
                },
            );
        }
    }
    let mut contributors: Vec<DocumentContributor> = by_writer.into_values_vec();
    tearleads_core::canonical::sort_stable_by(&mut contributors, |left, right| {
        right
            .op_count
            .cmp(&left.op_count)
            .then_with(|| compare_canonical_strings(&left.writer_user_id, &right.writer_user_id))
            .then_with(|| {
                compare_canonical_strings(
                    &left.writer_key_fingerprint,
                    &right.writer_key_fingerprint,
                )
            })
    });
    contributors
}

/// Maps each Loro peer ID to a single unambiguous signing identity; any peer
/// spanning multiple signing identities maps to `None` (`writerByPeerId`).
#[must_use]
pub fn writer_by_peer_id(
    segments: &[DocumentAttributionInterval],
) -> StringMap<Option<PeerWriterAttribution>> {
    let mut by_peer: StringMap<Option<PeerWriterAttribution>> = StringMap::new();
    for seg in segments {
        if seg.end_counter <= seg.start_counter {
            continue;
        }
        match by_peer.get_mut(&seg.peer_id) {
            None => {
                let _ = by_peer.insert(
                    seg.peer_id.clone(),
                    Some(PeerWriterAttribution {
                        writer_user_id: seg.writer_user_id.clone(),
                        writer_key_fingerprint: seg.writer_key_fingerprint.clone(),
                    }),
                );
            }
            Some(Some(existing))
                if existing.writer_user_id != seg.writer_user_id
                    || existing.writer_key_fingerprint != seg.writer_key_fingerprint =>
            {
                let _ = by_peer.insert(seg.peer_id.clone(), None);
            }
            Some(_) => {}
        }
    }
    by_peer
}

/// Extracts the last-editor peer for every key in `doc.get_map("fields")`.
#[must_use]
pub fn extract_field_editors(doc: &LoroDoc) -> Vec<FieldEditor> {
    let map = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    let mut editors = Vec::new();
    map.for_each(|key, _| {
        let peer_id = map.get_last_editor(key).map(|p: PeerID| p.to_string());
        editors.push(FieldEditor {
            key: key.to_owned(),
            peer_id,
        });
    });
    tearleads_core::canonical::sort_stable_by(&mut editors, |l, r| {
        compare_canonical_strings(&l.key, &r.key)
    });
    editors
}

fn resolve_winner_or_peer(
    winner: Option<&MapKeyWinner>,
    fallback_peer: Option<&str>,
    resolver: &OpIdResolver<'_>,
    by_peer: &StringMap<Option<PeerWriterAttribution>>,
) -> Option<PeerWriterAttribution> {
    if let Some(op) = winner {
        let peer_str = op.peer.to_string();
        return resolver
            .resolve(&peer_str, op.counter)
            .map(|a| PeerWriterAttribution {
                writer_user_id: a.writer_user_id,
                writer_key_fingerprint: a.writer_key_fingerprint,
            });
    }
    fallback_peer
        .and_then(|peer| by_peer.get(peer))
        .and_then(Option::as_ref)
        .cloned()
}

fn summarize_field_blame_with_oplog(
    field_editors: &[FieldEditor],
    winners: Option<(&StringMap<MapKeyWinner>, &str)>,
    resolver: &OpIdResolver<'_>,
    by_peer: &StringMap<Option<PeerWriterAttribution>>,
) -> Vec<DocumentFieldBlame> {
    let mut out: Vec<DocumentFieldBlame> = field_editors
        .iter()
        .map(|editor| {
            let winner =
                winners.and_then(|(map, prefix)| map.get(&map_winner_key(prefix, &editor.key)));
            let writer =
                resolve_winner_or_peer(winner, editor.peer_id.as_deref(), resolver, by_peer);
            DocumentFieldBlame {
                field_key: editor.key.clone(),
                writer_user_id: writer.as_ref().map(|w| w.writer_user_id.clone()),
                writer_key_fingerprint: writer.map(|w| w.writer_key_fingerprint),
            }
        })
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut out, |l, r| {
        compare_canonical_strings(&l.field_key, &r.field_key)
    });
    out
}

/// Resolves structured field last-editor peers against `segments`, sorted by
/// canonical field key (`summarizeFieldBlame`).
#[must_use]
pub fn summarize_field_blame(
    field_editors: &[FieldEditor],
    segments: &[DocumentAttributionInterval],
) -> Vec<DocumentFieldBlame> {
    let resolver = OpIdResolver::new(segments);
    let by_peer = writer_by_peer_id(segments);
    summarize_field_blame_with_oplog(field_editors, None, &resolver, &by_peer)
}

/// Computes full span-based text blame and counter-exact oplog field & row
/// blame across all 26 document kinds from `doc`.
///
/// `max_utf16_chars` is optional (`None` = unbounded). Counter-exact oplog
/// resolution resolves every field and row cell by exact `(peer_id, counter)`,
/// handling reused peers with multiple signers and mixed pre-/post-v36 histories
/// without peer-level ambiguity. `baseline_peers` applies only to the defensive
/// peer-only fallback if an entry has no oplog op.
///
/// # Errors
/// Returns [`EditingError`] if oplog export or chunk cursor extraction fails.
pub fn compute_document_blame_report(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
    baseline_peers: &[String],
    max_utf16_chars: Option<usize>,
) -> Result<DocumentBlameReport, EditingError> {
    let document_kind = read_document_kind(doc);
    let contributors = summarize_document_contributors(segments);
    let text_blame = summarize_text_blame_from_doc(doc, segments, max_utf16_chars)?;
    let field_editors = extract_field_editors(doc);
    let rows = list_document_rows_with_container_ids(doc);
    if field_editors.is_empty() && rows.is_empty() {
        return Ok(DocumentBlameReport {
            document_kind,
            contributors,
            text_blame,
            field_blame: Vec::new(),
            row_blame: Vec::new(),
        });
    }

    let resolver = OpIdResolver::new(segments);
    let mut by_peer = writer_by_peer_id(segments);
    for peer in baseline_peers {
        let _ = by_peer.insert(peer.clone(), None);
    }
    let schema = export_oplog(doc)?;
    let winners = collect_map_winners(&schema);

    let field_blame =
        summarize_field_blame_with_oplog(&field_editors, Some((&winners, "")), &resolver, &by_peer);

    let row_blame = rows
        .into_iter()
        .map(|(cid, row)| {
            let cid_str = cid.to_string();
            let created_peer = row.created_by_peer.map(|p| p.to_string());
            let updated_peer = row.updated_by_peer.map(|p| p.to_string());
            let cell_editors: Vec<FieldEditor> = row
                .field_editors
                .into_sorted_vec()
                .into_iter()
                .map(|(key, peer)| FieldEditor {
                    key,
                    peer_id: peer.map(|p| p.to_string()),
                })
                .collect();
            DocumentRowBlame {
                row_id: row.id,
                created_by: resolve_winner_or_peer(
                    winners.get(&map_winner_key(&cid_str, ROW_CREATED_AT_KEY)),
                    created_peer.as_deref(),
                    &resolver,
                    &by_peer,
                ),
                updated_by: resolve_winner_or_peer(
                    winners.get(&map_winner_key(&cid_str, ROW_UPDATED_AT_KEY)),
                    updated_peer.as_deref(),
                    &resolver,
                    &by_peer,
                ),
                field_blame: summarize_field_blame_with_oplog(
                    &cell_editors,
                    Some((&winners, &cid_str)),
                    &resolver,
                    &by_peer,
                ),
            }
        })
        .collect();

    Ok(DocumentBlameReport {
        document_kind,
        contributors,
        text_blame,
        field_blame,
        row_blame,
    })
}
