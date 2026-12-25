//! FTS5 hybrid search query parser (`unicode61` word + `trigram` substring)
//! and Unicode NFD diacritic folding.

use tearleads_core::canonical::StringSet;

use super::nfd::decompose_text;
use super::unicode_mn::is_unicode_mn;

const MAX_SEARCH_TERMS: usize = 16;
const MIN_TRIGRAM_TERM_LENGTH: usize = 3;

/// One tokenized search term (quoted phrase or bare word).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSearchTerm {
    /// Whether the user entered this term inside double quotes.
    pub phrase: bool,
    /// Normalized term text.
    pub text: String,
}

/// Safe FTS5 `unicode61` + `trigram` query plan derived from raw user input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHybridSearchQuery {
    /// Parsed terms (capped at 16).
    pub terms: Vec<ParsedSearchTerm>,
    /// Safe FTS5 `MATCH` expression for the `unicode61` word index, if usable.
    pub word_match_expr: Option<String>,
    /// Safe FTS5 `MATCH` expression for the `trigram` substring index, if usable.
    pub trigram_match_expr: Option<String>,
    /// Lowercased short terms (< 3 folded code points) that bypass trigrams.
    pub short_terms: Vec<String>,
    /// Deduplicated terms used to highlight matching spans in snippets.
    pub highlight_terms: Vec<String>,
    /// `true` when neither index expression can run.
    pub is_empty: bool,
}

pub(crate) fn is_nonspacing_combining_mark(ch: char) -> bool {
    is_unicode_mn(ch)
}

/// Folds `text` by applying Unicode NFD decomposition, removing non-spacing
/// combining marks, and lowercasing.
#[must_use]
pub fn fold_search_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in decompose_text(text) {
        if !is_nonspacing_combining_mark(ch) {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        }
    }
    out
}

/// Folds `text` so that what differs only in upper and lower case, or in how accents are
/// composed, compares as equal. Unlike [`fold_search_text`] it keeps the accents.
#[must_use]
pub fn fold_case(text: &str) -> String {
    let decomposed: String = decompose_text(text).into_iter().collect();
    decomposed.to_lowercase()
}

fn escape_fts_double_quoted(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        if ch == '"' {
            out.push_str("\"\"");
        } else {
            out.push(ch);
        }
    }
    out.push('"');
    out
}

pub(crate) fn is_js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

pub(crate) fn trim_js_whitespace(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

fn tokenize_user_search_query(raw_query: &str) -> Vec<ParsedSearchTerm> {
    let trimmed = trim_js_whitespace(raw_query);
    let mut terms = Vec::new();
    let mut rest = trimmed;
    while !rest.is_empty() && terms.len() < MAX_SEARCH_TERMS {
        rest = rest.trim_start_matches(is_js_whitespace);
        if rest.is_empty() {
            break;
        }
        if let Some(after_open) = rest.strip_prefix('"') {
            let (raw_phrase, next_rest) = match after_open.find('"') {
                Some(close) => (
                    after_open.get(..close).unwrap_or(""),
                    after_open.get(close + 1..).unwrap_or(""),
                ),
                None => (after_open, ""),
            };
            rest = next_rest;
            let normalized: String = raw_phrase
                .split(is_js_whitespace)
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if !normalized.is_empty() {
                terms.push(ParsedSearchTerm {
                    phrase: true,
                    text: normalized,
                });
            }
        } else {
            let end = rest
                .char_indices()
                .find(|&(_, ch)| is_js_whitespace(ch) || ch == '"')
                .map_or(rest.len(), |(idx, _)| idx);
            let token = trim_js_whitespace(rest.get(..end).unwrap_or(""));
            rest = rest.get(end..).unwrap_or("");
            if !token.is_empty() {
                terms.push(ParsedSearchTerm {
                    phrase: false,
                    text: token.to_owned(),
                });
            }
        }
    }
    terms
}

fn strip_controls_and_stars(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_control = false;
    for ch in text.chars() {
        if ch.is_control() {
            if !prev_control {
                out.push(' ');
                prev_control = true;
            }
        } else {
            prev_control = false;
            if ch != '*' {
                out.push(ch);
            }
        }
    }
    out.trim().to_owned()
}

/// Parses raw user input into safe FTS5 `unicode61` and `trigram` expressions.
#[must_use]
pub fn parse_hybrid_search_query(raw_query: &str) -> ParsedHybridSearchQuery {
    let terms = tokenize_user_search_query(raw_query);
    if terms.is_empty() {
        return ParsedHybridSearchQuery {
            terms,
            word_match_expr: None,
            trigram_match_expr: None,
            short_terms: Vec::new(),
            highlight_terms: Vec::new(),
            is_empty: true,
        };
    }

    let mut has_unrepresentable_word = false;
    let mut word_parts = Vec::new();
    let mut trigram_parts = Vec::new();
    let mut short_terms = Vec::new();
    let mut highlight_terms = Vec::new();
    let mut seen_highlight = StringSet::new();

    for term in &terms {
        let trigram_text = strip_controls_and_stars(&term.text);
        let word_text = if trigram_text.chars().any(char::is_alphanumeric) {
            trigram_text.as_str()
        } else {
            ""
        };
        if !word_text.is_empty() {
            let quoted = escape_fts_double_quoted(word_text);
            word_parts.push(if term.phrase {
                quoted
            } else {
                format!("{quoted}*")
            });
        } else if !trigram_text.is_empty() {
            has_unrepresentable_word = true;
        }

        let folded_code_points = fold_search_text(&trigram_text).chars().count();
        if folded_code_points >= MIN_TRIGRAM_TERM_LENGTH {
            trigram_parts.push(escape_fts_double_quoted(&trigram_text));
        } else if !trigram_text.is_empty() {
            short_terms.push(trigram_text.to_lowercase());
        }

        let highlight_text = if word_text.is_empty() {
            trigram_text.as_str()
        } else {
            word_text
        };
        let highlight_key = highlight_text.to_lowercase();
        if !highlight_key.is_empty() && seen_highlight.insert(highlight_key) {
            highlight_terms.push(highlight_text.to_owned());
        }
    }

    let word_match_expr =
        (!has_unrepresentable_word && !word_parts.is_empty()).then(|| word_parts.join(" "));
    let trigram_match_expr = (!trigram_parts.is_empty()).then(|| trigram_parts.join(" "));
    let is_empty = word_match_expr.is_none() && trigram_match_expr.is_none();

    ParsedHybridSearchQuery {
        terms,
        word_match_expr,
        trigram_match_expr,
        short_terms,
        highlight_terms,
        is_empty,
    }
}
