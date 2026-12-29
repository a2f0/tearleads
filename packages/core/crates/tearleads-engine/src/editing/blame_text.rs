//! Span-based `LoroText` blame over `LoroText::iter` leaf chunks in
//! `O(chunks + intervals)` time without artificial character caps.

use loro::cursor::Side;
use loro::{LoroDoc, LoroText, PeerID};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::crdt::document_shape::DOCUMENT_TEXT_KEY;

use super::blame::OpIdResolver;
use super::blame_types::{
    CharacterOpId, DocumentAttributionInterval, DocumentBlameRange, DocumentCharacterBlame,
    DocumentCharacterBlameSummary, DocumentTextBlameSummary, OpIdAttribution, TextCharBlameSource,
};
use super::error::EditingError;

struct TextChunkSlice {
    unicode_start: usize,
    char_len: usize,
    byte_start: usize,
    byte_end: usize,
}

fn collect_text_chunks(text: &LoroText) -> (String, Vec<TextChunkSlice>) {
    let mut full = String::with_capacity(text.len_utf8());
    let mut chunks = Vec::new();
    let mut unicode_pos = 0_usize;
    text.iter(|chunk| {
        let char_len = chunk.chars().count();
        if char_len > 0 {
            let byte_start = full.len();
            full.push_str(chunk);
            let byte_end = full.len();
            chunks.push(TextChunkSlice {
                unicode_start: unicode_pos,
                char_len,
                byte_start,
                byte_end,
            });
            unicode_pos += char_len;
        }
        true
    });
    (full, chunks)
}

fn cursor_op_id(text: &LoroText, unicode_idx: usize) -> Result<(PeerID, i32), EditingError> {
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
    Ok((op_id.peer, op_id.counter))
}

fn split_str_at_char(slice: &str, char_index: usize) -> (&str, &str) {
    if char_index == 0 {
        return ("", slice);
    }
    if let Some((byte_idx, _)) = slice.char_indices().nth(char_index) {
        slice.split_at(byte_idx)
    } else {
        (slice, "")
    }
}

pub(super) struct TextBlameAccumulator {
    by_writer: StringMap<DocumentCharacterBlame>,
    blame_ranges: Vec<DocumentBlameRange>,
    total_character_count: usize,
    unattributed_character_count: usize,
}

impl TextBlameAccumulator {
    pub(super) fn new() -> Self {
        Self {
            by_writer: StringMap::new(),
            blame_ranges: Vec::new(),
            total_character_count: 0,
            unattributed_character_count: 0,
        }
    }

    pub(super) fn push_span(
        &mut self,
        start_index: usize,
        char_len: usize,
        slice: &str,
        attr: Option<OpIdAttribution>,
    ) {
        if char_len == 0 {
            return;
        }
        self.total_character_count += char_len;
        if let Some(ref resolved) = attr {
            let key = format!(
                "{}\0{}",
                resolved.writer_user_id, resolved.writer_key_fingerprint
            );
            if let Some(entry) = self.by_writer.get_mut(&key) {
                entry.character_count += char_len;
            } else {
                let _ = self.by_writer.insert(
                    key,
                    DocumentCharacterBlame {
                        writer_user_id: resolved.writer_user_id.clone(),
                        writer_key_fingerprint: resolved.writer_key_fingerprint.clone(),
                        character_count: char_len,
                    },
                );
            }
        } else {
            self.unattributed_character_count += char_len;
        }

        let writer_uid = attr.as_ref().map(|a| a.writer_user_id.as_str());
        let writer_fp = attr.as_ref().map(|a| a.writer_key_fingerprint.as_str());
        let auth_kind = attr.as_ref().map(|a| a.authority_kind.as_str());
        if let Some(last) = self.blame_ranges.last_mut()
            && last.writer_user_id.as_deref() == writer_uid
            && last.writer_key_fingerprint.as_deref() == writer_fp
            && last.authority_kind.as_deref() == auth_kind
        {
            last.end_index = start_index + char_len;
            last.text.push_str(slice);
        } else {
            self.blame_ranges.push(DocumentBlameRange {
                start_index,
                end_index: start_index + char_len,
                text: slice.to_owned(),
                writer_user_id: attr.as_ref().map(|a| a.writer_user_id.clone()),
                writer_key_fingerprint: attr.as_ref().map(|a| a.writer_key_fingerprint.clone()),
                authority_kind: attr.map(|a| a.authority_kind),
            });
        }
    }

    pub(super) fn finish(self) -> DocumentTextBlameSummary {
        let mut writers: Vec<DocumentCharacterBlame> = self.by_writer.into_values_vec();
        tearleads_core::canonical::sort_stable_by(&mut writers, |left, right| {
            right
                .character_count
                .cmp(&left.character_count)
                .then_with(|| {
                    compare_canonical_strings(&left.writer_user_id, &right.writer_user_id)
                })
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
                total_character_count: self.total_character_count,
                unattributed_character_count: self.unattributed_character_count,
            },
            blame_ranges: self.blame_ranges,
        }
    }
}

fn push_contiguous_text_run(
    slice: &str,
    unicode_start: usize,
    peer_str: &str,
    start_counter: i32,
    char_len: usize,
    resolver: &OpIdResolver<'_>,
    acc: &mut TextBlameAccumulator,
) {
    let end_counter = start_counter.saturating_add(i32::try_from(char_len).unwrap_or(i32::MAX));
    let mut remaining = slice;
    let mut consumed_chars = 0_usize;
    for (seg_start, seg_end, attr) in
        resolver.split_counter_range(peer_str, start_counter, end_counter)
    {
        let seg_chars = usize::try_from(seg_end - seg_start).unwrap_or(0);
        let (head, tail) = split_str_at_char(remaining, seg_chars);
        acc.push_span(unicode_start + consumed_chars, seg_chars, head, attr);
        consumed_chars += seg_chars;
        remaining = tail;
    }
}

fn resolve_chunk_spans(
    text: &LoroText,
    slice: &str,
    unicode_start: usize,
    char_len: usize,
    resolver: &OpIdResolver<'_>,
    acc: &mut TextBlameAccumulator,
) -> Result<(), EditingError> {
    if char_len == 0 {
        return Ok(());
    }
    let (start_peer, start_counter) = cursor_op_id(text, unicode_start)?;
    if char_len == 1 {
        let peer_str = start_peer.to_string();
        let attr = resolver.resolve(&peer_str, start_counter);
        acc.push_span(unicode_start, 1, slice, attr);
        return Ok(());
    }
    let (end_peer, end_counter) = cursor_op_id(text, unicode_start + char_len - 1)?;
    let expected_end = i64::from(start_counter) + i64::try_from(char_len - 1).unwrap_or(i64::MAX);
    if end_peer == start_peer && i64::from(end_counter) == expected_end {
        let peer_str = start_peer.to_string();
        push_contiguous_text_run(
            slice,
            unicode_start,
            &peer_str,
            start_counter,
            char_len,
            resolver,
            acc,
        );
        return Ok(());
    }
    let mid = char_len / 2;
    let (left, right) = split_str_at_char(slice, mid);
    resolve_chunk_spans(text, left, unicode_start, mid, resolver, acc)?;
    resolve_chunk_spans(
        text,
        right,
        unicode_start + mid,
        char_len - mid,
        resolver,
        acc,
    )
}

/// Computes span-based prose blame directly over `LoroText::iter` leaf chunks
/// in `O(chunks + intervals)` time, with no artificial character cap unless
/// `max_utf16_chars` is explicitly supplied by the caller.
///
/// # Errors
/// Returns [`EditingError::InvalidInput`] if a live chunk boundary has no op ID.
pub fn summarize_text_blame_from_doc(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
    max_utf16_chars: Option<usize>,
) -> Result<Option<DocumentTextBlameSummary>, EditingError> {
    let text = doc.get_text(DOCUMENT_TEXT_KEY);
    if let Some(limit) = max_utf16_chars
        && text.len_utf16() > limit
    {
        return Ok(None);
    }
    let (full, chunks) = collect_text_chunks(&text);
    let resolver = OpIdResolver::new(segments);
    let mut acc = TextBlameAccumulator::new();
    for chunk in chunks {
        let slice = full.get(chunk.byte_start..chunk.byte_end).unwrap_or("");
        resolve_chunk_spans(
            &text,
            slice,
            chunk.unicode_start,
            chunk.char_len,
            &resolver,
            &mut acc,
        )?;
    }
    Ok(Some(acc.finish()))
}

fn append_chunk_char_op_ids(
    text: &LoroText,
    slice: &str,
    unicode_start: usize,
    char_len: usize,
    code_points: &mut Vec<char>,
    op_ids: &mut Vec<CharacterOpId>,
) -> Result<(), EditingError> {
    if char_len == 0 {
        return Ok(());
    }
    let (start_peer, start_counter) = cursor_op_id(text, unicode_start)?;
    if char_len == 1 {
        let peer_id = start_peer.to_string();
        for ch in slice.chars() {
            code_points.push(ch);
            op_ids.push(CharacterOpId {
                peer_id: peer_id.clone(),
                counter: start_counter,
            });
        }
        return Ok(());
    }
    let (end_peer, end_counter) = cursor_op_id(text, unicode_start + char_len - 1)?;
    let expected_end = i64::from(start_counter) + i64::try_from(char_len - 1).unwrap_or(i64::MAX);
    if end_peer == start_peer && i64::from(end_counter) == expected_end {
        let peer_id = start_peer.to_string();
        for (offset, ch) in slice.chars().enumerate() {
            code_points.push(ch);
            op_ids.push(CharacterOpId {
                peer_id: peer_id.clone(),
                counter: start_counter.saturating_add(i32::try_from(offset).unwrap_or(0)),
            });
        }
        return Ok(());
    }
    let mid = char_len / 2;
    let (left, right) = split_str_at_char(slice, mid);
    append_chunk_char_op_ids(text, left, unicode_start, mid, code_points, op_ids)?;
    append_chunk_char_op_ids(
        text,
        right,
        unicode_start + mid,
        char_len - mid,
        code_points,
        op_ids,
    )
}

/// Extracts per-code-point `(peer_id, counter)` op IDs from `doc.get_text("text")`
/// using span-based chunk cursor extraction. Returns `Ok(None)` only when an
/// explicit `max_utf16_chars` bound is exceeded.
///
/// # Errors
/// Returns [`EditingError::InvalidInput`] if a live code point has no op ID.
pub fn extract_text_char_blame_source(
    doc: &LoroDoc,
    max_utf16_chars: Option<usize>,
) -> Result<Option<TextCharBlameSource>, EditingError> {
    let text = doc.get_text(DOCUMENT_TEXT_KEY);
    if let Some(limit) = max_utf16_chars
        && text.len_utf16() > limit
    {
        return Ok(None);
    }
    let (full, chunks) = collect_text_chunks(&text);
    let mut code_points = Vec::with_capacity(full.chars().count());
    let mut op_ids = Vec::with_capacity(code_points.capacity());
    for chunk in chunks {
        let slice = full.get(chunk.byte_start..chunk.byte_end).unwrap_or("");
        append_chunk_char_op_ids(
            &text,
            slice,
            chunk.unicode_start,
            chunk.char_len,
            &mut code_points,
            &mut op_ids,
        )?;
    }
    Ok(Some(TextCharBlameSource {
        code_points,
        op_ids,
    }))
}

/// Derives per-writer character counts and coalesced prose blame ranges in one
/// pass (`summarizeDocumentBlame`).
#[must_use]
pub fn summarize_document_blame(
    source: &TextCharBlameSource,
    segments: &[DocumentAttributionInterval],
) -> DocumentTextBlameSummary {
    let resolver = OpIdResolver::new(segments);
    let mut acc = TextBlameAccumulator::new();
    let mut buf = [0u8; 4];
    for (idx, &ch) in source.code_points.iter().enumerate() {
        let attr = source
            .op_ids
            .get(idx)
            .and_then(|op| resolver.resolve(&op.peer_id, op.counter));
        let ch_str = ch.encode_utf8(&mut buf);
        acc.push_span(idx, 1, ch_str, attr);
    }
    acc.finish()
}
