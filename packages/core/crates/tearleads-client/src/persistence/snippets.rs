//! Diacritic-folded search match highlighting and windowed snippet extraction.

use unicode_normalization::UnicodeNormalization as _;

use super::search::{fold_search_text, is_nonspacing_combining_mark};

const SNIPPET_MAX_CHARS: usize = 140;
const SNIPPET_LEADING_CONTEXT_CHARS: usize = 40;
const WORD_SNAP_LIMIT: usize = 16;

/// One highlighted or plain segment of a search snippet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchSnippetSegment {
    /// Segment text slice.
    pub text: String,
    /// Whether this segment matched a query term.
    pub highlighted: bool,
}

/// Which secondary field a document search snippet was drawn from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMatchField {
    /// Structured metadata fields.
    Structured,
    /// Attachment names.
    Attachment,
    /// Document body text.
    Body,
}

/// Selected secondary search snippet with highlighted segments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSearchSnippet {
    /// Winning field kind.
    pub field: SearchMatchField,
    /// Ordered snippet segments.
    pub segments: Vec<SearchSnippetSegment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MatchSpan {
    start: usize,
    end: usize,
}

fn fold_with_char_map(chars: &[char]) -> (Vec<char>, Vec<usize>) {
    let mut folded = Vec::with_capacity(chars.len());
    let mut orig_by_folded = Vec::with_capacity(chars.len());
    for (orig_idx, &ch) in chars.iter().enumerate() {
        let buf = ch.to_string();
        for decomposed in buf.nfd() {
            if !is_nonspacing_combining_mark(decomposed) {
                for lower in decomposed.to_lowercase() {
                    folded.push(lower);
                    orig_by_folded.push(orig_idx);
                }
            }
        }
    }
    (folded, orig_by_folded)
}

fn find_match_spans(chars: &[char], terms: &[String]) -> Vec<MatchSpan> {
    if chars.is_empty() || terms.is_empty() {
        return Vec::new();
    }
    let (folded, orig_by_folded) = fold_with_char_map(chars);
    let mut raw_spans = Vec::new();

    for term in terms {
        let needle: Vec<char> = fold_search_text(term).trim().chars().collect();
        if needle.is_empty() || needle.len() > folded.len() {
            continue;
        }
        let mut pos = 0;
        while pos + needle.len() <= folded.len() {
            if folded.get(pos..pos + needle.len()) == Some(needle.as_slice()) {
                let start = orig_by_folded.get(pos).copied().unwrap_or(0);
                let last_orig = orig_by_folded
                    .get(pos + needle.len() - 1)
                    .copied()
                    .unwrap_or(chars.len().saturating_sub(1));
                let mut end = last_orig + 1;
                while chars
                    .get(end)
                    .is_some_and(|&ch| is_nonspacing_combining_mark(ch))
                {
                    end += 1;
                }
                raw_spans.push(MatchSpan { start, end });
                pos += needle.len();
            } else {
                pos += 1;
            }
        }
    }

    if raw_spans.is_empty() {
        return raw_spans;
    }
    tearleads_core::canonical::sort_stable_by_key(&mut raw_spans, |span| span.start);
    let mut merged: Vec<MatchSpan> = Vec::with_capacity(raw_spans.len());
    for span in raw_spans {
        if let Some(prev) = merged.last_mut()
            && span.start <= prev.end
        {
            if span.end > prev.end {
                prev.end = span.end;
            }
            continue;
        }
        merged.push(span);
    }
    merged
}

fn build_segments_from_spans(chars: &[char], spans: &[MatchSpan]) -> Vec<SearchSnippetSegment> {
    if chars.is_empty() {
        return Vec::new();
    }
    if spans.is_empty() {
        return vec![SearchSnippetSegment {
            highlighted: false,
            text: chars.iter().collect(),
        }];
    }
    let mut segments = Vec::new();
    let mut cursor = 0;
    for span in spans {
        if span.start > cursor
            && let Some(plain) = chars.get(cursor..span.start)
        {
            segments.push(SearchSnippetSegment {
                highlighted: false,
                text: plain.iter().collect(),
            });
        }
        if span.end > span.start
            && let Some(hit) = chars.get(span.start..span.end)
        {
            segments.push(SearchSnippetSegment {
                highlighted: true,
                text: hit.iter().collect(),
            });
        }
        cursor = span.end;
    }
    if cursor < chars.len()
        && let Some(tail) = chars.get(cursor..)
    {
        segments.push(SearchSnippetSegment {
            highlighted: false,
            text: tail.iter().collect(),
        });
    }
    segments
}

/// Highlights case- and diacritic-folded matches inside `text`.
#[must_use]
pub fn highlight_search_text(text: &str, terms: &[String]) -> Vec<SearchSnippetSegment> {
    let chars: Vec<char> = text.chars().collect();
    let spans = find_match_spans(&chars, terms);
    build_segments_from_spans(&chars, &spans)
}

fn snap_window_start(chars: &[char], start: usize) -> usize {
    if start == 0 {
        return 0;
    }
    let end = (start + WORD_SNAP_LIMIT).min(chars.len());
    if let Some(rel) = chars
        .get(start..=end.min(chars.len().saturating_sub(1)))
        .and_then(|slice| slice.iter().position(|&ch| ch == ' '))
    {
        return start + rel + 1;
    }
    start
}

fn snap_window_end(chars: &[char], end: usize) -> usize {
    if end >= chars.len() {
        return chars.len();
    }
    let low = end.saturating_sub(WORD_SNAP_LIMIT);
    if let Some(rel) = chars
        .get(low..=end.min(chars.len().saturating_sub(1)))
        .and_then(|slice| slice.iter().rposition(|&ch| ch == ' '))
    {
        return low + rel;
    }
    end
}

fn build_windowed_from_spans(chars: &[char], spans: &[MatchSpan]) -> Vec<SearchSnippetSegment> {
    let Some(&first) = spans.first() else {
        let text: String = if chars.len() <= SNIPPET_MAX_CHARS {
            chars.iter().collect()
        } else {
            let cut = snap_window_end(chars, SNIPPET_MAX_CHARS);
            let prefix: String = chars.get(..cut).unwrap_or(&[]).iter().collect();
            format!("{}…", prefix.trim_end())
        };
        return vec![SearchSnippetSegment {
            highlighted: false,
            text,
        }];
    };

    let raw_start = first.start.saturating_sub(SNIPPET_LEADING_CONTEXT_CHARS);
    let window_start = if raw_start > 0 {
        first.start.min(snap_window_start(chars, raw_start))
    } else {
        0
    };
    let raw_end = (window_start + SNIPPET_MAX_CHARS).min(chars.len());
    let window_end = if raw_end < chars.len() {
        first.end.max(snap_window_end(chars, raw_end))
    } else {
        chars.len()
    };

    let slice = chars.get(window_start..window_end).unwrap_or(&[]);
    let adjusted: Vec<MatchSpan> = spans
        .iter()
        .filter_map(|span| {
            let start = span.start.max(window_start).saturating_sub(window_start);
            let end = span.end.min(window_end).saturating_sub(window_start);
            (end > start).then_some(MatchSpan { start, end })
        })
        .collect();
    let mut segments = build_segments_from_spans(slice, &adjusted);
    if window_start > 0 {
        segments.insert(
            0,
            SearchSnippetSegment {
                highlighted: false,
                text: "…".to_owned(),
            },
        );
    }
    if window_end < chars.len() {
        segments.push(SearchSnippetSegment {
            highlighted: false,
            text: "…".to_owned(),
        });
    }
    segments
}

/// Builds windowed highlight segments around the first match in `text`.
#[must_use]
pub fn build_windowed_search_segments(
    text: &str,
    terms: &[String],
    require_match: bool,
) -> Option<Vec<SearchSnippetSegment>> {
    if text.is_empty() {
        return None;
    }
    let chars: Vec<char> = text.chars().collect();
    let spans = find_match_spans(&chars, terms);
    if spans.is_empty() && require_match {
        return None;
    }
    Some(build_windowed_from_spans(&chars, &spans))
}

/// Picks the highest-priority secondary search snippet (`structured`,
/// `attachment`, or `body`) with windowed highlight spans.
#[must_use]
pub fn build_document_search_snippet(
    structured_text: &str,
    attachment_text: &str,
    body_text: &str,
    terms: &[String],
) -> Option<DocumentSearchSnippet> {
    let candidates = [
        (SearchMatchField::Structured, structured_text),
        (SearchMatchField::Attachment, attachment_text),
        (SearchMatchField::Body, body_text),
    ];

    for (field, text) in candidates {
        if text.is_empty() {
            continue;
        }
        let chars: Vec<char> = text.chars().collect();
        let spans = find_match_spans(&chars, terms);
        if !spans.is_empty() {
            return Some(DocumentSearchSnippet {
                field,
                segments: build_windowed_from_spans(&chars, &spans),
            });
        }
    }

    for (field, text) in candidates {
        if !text.is_empty() {
            let chars: Vec<char> = text.chars().collect();
            return Some(DocumentSearchSnippet {
                field,
                segments: build_windowed_from_spans(&chars, &[]),
            });
        }
    }

    None
}
