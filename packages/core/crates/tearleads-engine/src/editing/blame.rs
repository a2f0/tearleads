//! Structured field-level, row-level, and per-character text-span writer
//! attribution/blame algorithms across all 26 Tearleads document kinds.

use loro::cursor::Side;
use loro::{LoroDoc, PeerID};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::crdt::document_shape::{
    DOCUMENT_FIELDS_MAP_KEY, DOCUMENT_TEXT_KEY, list_document_rows, read_document_kind,
};

pub use super::blame_types::{
    CharacterOpId, DocumentAttributionInterval, DocumentBlameRange, DocumentBlameReport,
    DocumentCharacterBlame, DocumentCharacterBlameSummary, DocumentContributor, DocumentFieldBlame,
    DocumentRowBlame, DocumentTextBlameSummary, FieldEditor, MAX_BLAME_CHARACTER_COUNT,
    OpIdAttribution, PeerWriterAttribution, TextCharBlameSource,
};
use super::error::EditingError;

struct OpIdResolver<'a> {
    by_peer: StringMap<Vec<&'a DocumentAttributionInterval>>,
}

impl<'a> OpIdResolver<'a> {
    fn new(segments: &'a [DocumentAttributionInterval]) -> Self {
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

    fn resolve(&self, peer_id: &str, counter: i32) -> Option<OpIdAttribution> {
        let list = self.by_peer.get(peer_id)?;
        let mut low = 0_usize;
        let mut high = list.len();
        while low < high {
            let mid = low + (high - low) / 2;
            let seg = list.get(mid)?;
            if seg.start_counter > counter {
                high = mid;
            } else {
                low = mid + 1;
            }
        }
        if low == 0 {
            return None;
        }
        let seg = list.get(low - 1)?;
        if counter >= seg.end_counter {
            return None;
        }
        Some(OpIdAttribution {
            writer_user_id: seg.writer_user_id.clone(),
            writer_key_fingerprint: seg.writer_key_fingerprint.clone(),
            authority_kind: seg.authority_kind.clone(),
        })
    }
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
) -> tearleads_core::canonical::StringMap<Option<PeerWriterAttribution>> {
    let mut by_peer: tearleads_core::canonical::StringMap<Option<PeerWriterAttribution>> =
        tearleads_core::canonical::StringMap::new();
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

/// Extracts per-code-point `(peer_id, counter)` op IDs from `doc.get_text("text")`.
/// Returns `Ok(None)` when the text's UTF-16 length exceeds `max_utf16_chars`.
///
/// # Errors
/// Returns [`EditingError::InvalidInput`] if a live code point has no op ID.
pub fn extract_text_char_blame_source(
    doc: &LoroDoc,
    max_utf16_chars: usize,
) -> Result<Option<TextCharBlameSource>, EditingError> {
    let text = doc.get_text(DOCUMENT_TEXT_KEY);
    if text.len_utf16() > max_utf16_chars {
        return Ok(None);
    }
    let content = text.to_string();
    let mut code_points = Vec::new();
    let mut op_ids = Vec::new();
    for (unicode_idx, ch) in content.chars().enumerate() {
        let Some(cursor) = text.get_cursor(unicode_idx, Side::Right) else {
            return Err(EditingError::InvalidInput(format!(
                "LoroText code point at Unicode index {unicode_idx} has no cursor"
            )));
        };
        let Some(op_id) = cursor.id else {
            return Err(EditingError::InvalidInput(format!(
                "LoroText code point at Unicode index {unicode_idx} has no op id"
            )));
        };
        code_points.push(ch);
        op_ids.push(CharacterOpId {
            peer_id: op_id.peer.to_string(),
            counter: op_id.counter,
        });
    }
    Ok(Some(TextCharBlameSource {
        code_points,
        op_ids,
    }))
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

/// Derives per-writer character counts and coalesced prose blame ranges in one
/// pass (`summarizeDocumentBlame`).
#[must_use]
pub fn summarize_document_blame(
    source: &TextCharBlameSource,
    segments: &[DocumentAttributionInterval],
) -> DocumentTextBlameSummary {
    let resolver = OpIdResolver::new(segments);
    let mut by_writer: StringMap<DocumentCharacterBlame> = StringMap::new();
    let mut blame_ranges: Vec<DocumentBlameRange> = Vec::new();
    let mut unattributed_character_count = 0_usize;

    for (idx, &ch) in source.code_points.iter().enumerate() {
        let attr = source
            .op_ids
            .get(idx)
            .and_then(|op| resolver.resolve(&op.peer_id, op.counter));
        if let Some(ref resolved) = attr {
            let key = format!(
                "{}\0{}",
                resolved.writer_user_id, resolved.writer_key_fingerprint
            );
            if let Some(entry) = by_writer.get_mut(&key) {
                entry.character_count += 1;
            } else {
                let _ = by_writer.insert(
                    key,
                    DocumentCharacterBlame {
                        writer_user_id: resolved.writer_user_id.clone(),
                        writer_key_fingerprint: resolved.writer_key_fingerprint.clone(),
                        character_count: 1,
                    },
                );
            }
        } else {
            unattributed_character_count += 1;
        }

        let writer_uid = attr.as_ref().map(|a| a.writer_user_id.as_str());
        let writer_fp = attr.as_ref().map(|a| a.writer_key_fingerprint.as_str());
        let auth_kind = attr.as_ref().map(|a| a.authority_kind.as_str());
        if let Some(last) = blame_ranges.last_mut()
            && last.writer_user_id.as_deref() == writer_uid
            && last.writer_key_fingerprint.as_deref() == writer_fp
            && last.authority_kind.as_deref() == auth_kind
        {
            last.end_index = idx + 1;
            last.text.push(ch);
        } else {
            let mut text = String::new();
            text.push(ch);
            blame_ranges.push(DocumentBlameRange {
                start_index: idx,
                end_index: idx + 1,
                text,
                writer_user_id: attr.as_ref().map(|a| a.writer_user_id.clone()),
                writer_key_fingerprint: attr.as_ref().map(|a| a.writer_key_fingerprint.clone()),
                authority_kind: attr.map(|a| a.authority_kind),
            });
        }
    }

    let mut writers: Vec<DocumentCharacterBlame> = by_writer.into_values_vec();
    tearleads_core::canonical::sort_stable_by(&mut writers, |left, right| {
        right
            .character_count
            .cmp(&left.character_count)
            .then_with(|| compare_canonical_strings(&left.writer_user_id, &right.writer_user_id))
            .then_with(|| {
                compare_canonical_strings(
                    &left.writer_key_fingerprint,
                    &right.writer_key_fingerprint,
                )
            })
    });

    DocumentTextBlameSummary {
        character_blame: DocumentCharacterBlameSummary {
            writers,
            total_character_count: source.code_points.len(),
            unattributed_character_count,
        },
        blame_ranges,
    }
}

fn summarize_field_blame_from_map(
    field_editors: &[FieldEditor],
    by_peer: &StringMap<Option<PeerWriterAttribution>>,
) -> Vec<DocumentFieldBlame> {
    let mut out: Vec<DocumentFieldBlame> = field_editors
        .iter()
        .map(|editor| {
            let resolved = editor
                .peer_id
                .as_deref()
                .and_then(|peer| by_peer.get(peer))
                .and_then(Option::as_ref);
            DocumentFieldBlame {
                field_key: editor.key.clone(),
                writer_user_id: resolved.map(|w| w.writer_user_id.clone()),
                writer_key_fingerprint: resolved.map(|w| w.writer_key_fingerprint.clone()),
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
    let by_peer = writer_by_peer_id(segments);
    summarize_field_blame_from_map(field_editors, &by_peer)
}

/// Computes full text, field, and row blame across all 26 document kinds from `doc`.
///
/// Peers listed in `baseline_peers` hold pre-v36 unindexed counters and are
/// excluded from peer-only `field_blame` and `row_blame` attribution even when
/// post-v36 verified spans exist for the same peer. Counter-exact `contributors`
/// and `text_blame` continue to resolve against `segments`.
///
/// # Errors
/// Returns [`EditingError`] if character cursor extraction fails unexpectedly.
pub fn compute_document_blame_report(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
    baseline_peers: &[String],
    max_utf16_chars: usize,
) -> Result<DocumentBlameReport, EditingError> {
    let document_kind = read_document_kind(doc);
    let contributors = summarize_document_contributors(segments);
    let text_blame = extract_text_char_blame_source(doc, max_utf16_chars)?
        .map(|source| summarize_document_blame(&source, segments));
    let mut by_peer = writer_by_peer_id(segments);
    for peer in baseline_peers {
        let _ = by_peer.insert(peer.clone(), None);
    }
    let field_editors = extract_field_editors(doc);
    let field_blame = summarize_field_blame_from_map(&field_editors, &by_peer);

    let resolve_peer = |peer: Option<PeerID>| -> Option<PeerWriterAttribution> {
        let peer_str = peer?.to_string();
        by_peer.get(&peer_str).and_then(Option::as_ref).cloned()
    };

    let rows = list_document_rows(doc);
    let row_blame = rows
        .into_iter()
        .map(|row| {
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
                created_by: resolve_peer(row.created_by_peer),
                updated_by: resolve_peer(row.updated_by_peer),
                field_blame: summarize_field_blame_from_map(&cell_editors, &by_peer),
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
