//! Document search projection text normalization and secret-field filtering.

use super::search::{is_js_whitespace, trim_js_whitespace};

/// Maximum UTF-16 code units kept for indexed body text.
pub const DOCUMENT_SEARCH_MAX_BODY_CHARS: usize = 65_536;
/// Maximum UTF-16 code units kept for indexed structured text.
pub const DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS: usize = 32_768;
/// Maximum UTF-16 code units kept for indexed attachment names.
pub const DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS: usize = 8_192;
/// Maximum UTF-16 code units kept for indexed titles.
pub const DOCUMENT_SEARCH_MAX_TITLE_CHARS: usize = 1_024;
/// Maximum UTF-16 code units kept for indexed document type labels and aliases.
pub const DOCUMENT_SEARCH_MAX_TYPE_CHARS: usize = 256;

/// Normalized search projection produced for local FTS5 indexing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedDocumentSearchProjection {
    /// Normalized document title.
    pub title: String,
    /// Normalized body text.
    pub body_text: String,
    /// Normalized secret-filtered structured text.
    pub structured_text: String,
    /// Normalized attachment names.
    pub attachment_text: String,
    /// Normalized searchable document type labels and aliases.
    pub type_text: String,
}

/// Caps `text` to at most `max_utf16` UTF-16 code units without splitting
/// surrogate pairs (matching JS `sliceWithoutTrailingHighSurrogate`) and trims
/// trailing whitespace if truncated.
pub(crate) fn cap_utf16(text: &str, max_utf16: usize) -> String {
    if max_utf16 == 0 || text.is_empty() {
        return String::new();
    }
    let mut used = 0_usize;
    let mut cut = text.len();
    let mut truncated = false;
    for (idx, ch) in text.char_indices() {
        let units = ch.len_utf16();
        if used + units > max_utf16 {
            cut = idx;
            truncated = true;
            break;
        }
        used += units;
    }
    if !truncated {
        return text.to_owned();
    }
    text.get(..cut)
        .unwrap_or("")
        .trim_end_matches(is_js_whitespace)
        .to_owned()
}

/// Collapses runs of Unicode control characters and whitespace into single
/// spaces, trims edges, and stops once `max_chars` UTF-16 code units have been
/// collected.
#[must_use]
pub fn normalize_document_search_text(value: &str, max_chars: usize) -> String {
    if max_chars == 0 || value.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    let mut out_utf16 = 0_usize;
    let mut pending_space = false;

    for ch in value.chars() {
        if ch.is_control() || is_js_whitespace(ch) {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        let units = ch.len_utf16();
        let space_units = usize::from(pending_space);
        if out_utf16 + space_units + units > max_chars {
            break;
        }
        if pending_space {
            out.push(' ');
            out_utf16 += 1;
            pending_space = false;
        }
        out.push(ch);
        out_utf16 += units;
    }

    out.trim_end_matches(is_js_whitespace).to_owned()
}

fn is_excluded_structured_field(document_kind: &str, key: &str) -> bool {
    match document_kind {
        "contact" => matches!(key, "encapsulationPublicKey" | "isSelf" | "userId"),
        "credit_card" => matches!(key, "cardNumber" | "cvvCode"),
        "passcode" => matches!(key, "otp" | "password"),
        _ => false,
    }
}

fn should_skip_default_row_field(document_kind: &str, row: &[(String, String)], key: &str) -> bool {
    if key == "recordType" {
        return true;
    }
    if document_kind == "env_file" && key == "value" {
        return true;
    }
    if document_kind == "passcode" {
        if key == "protected" {
            return true;
        }
        if key == "value" && row.iter().any(|(k, v)| k == "protected" && v == "true") {
            return true;
        }
    }
    false
}

fn humanize_default_document_kind(kind: &str) -> String {
    let label = kind
        .trim()
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if label.is_empty() {
        "document".to_owned()
    } else {
        label
    }
}

/// Extracts and caps the default secret-filtered search projection for a
/// structured document.
#[must_use]
pub fn extract_default_document_search_projection(
    document_kind: &str,
    title: &str,
    text: &str,
    attachment_names: &[String],
    structured_fields: &[(String, String)],
    rows: &[Vec<(String, String)>],
) -> NormalizedDocumentSearchProjection {
    let mut structured_parts: Vec<&str> = Vec::new();
    for (key, value) in structured_fields {
        if is_excluded_structured_field(document_kind, key) {
            continue;
        }
        let trimmed = trim_js_whitespace(value);
        if !trimmed.is_empty() {
            structured_parts.push(trimmed);
        }
    }
    for row in rows {
        for (key, value) in row {
            if should_skip_default_row_field(document_kind, row, key) {
                continue;
            }
            let trimmed = trim_js_whitespace(value);
            if !trimmed.is_empty() {
                structured_parts.push(trimmed);
            }
        }
    }

    let attachment_joined = attachment_names
        .iter()
        .map(|name| trim_js_whitespace(name))
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let structured_joined = structured_parts.join(" ");
    let body_raw = if document_kind == "env_file" {
        ""
    } else {
        text
    };
    let type_raw = humanize_default_document_kind(document_kind);

    NormalizedDocumentSearchProjection {
        title: normalize_document_search_text(title, DOCUMENT_SEARCH_MAX_TITLE_CHARS),
        body_text: normalize_document_search_text(body_raw, DOCUMENT_SEARCH_MAX_BODY_CHARS),
        structured_text: normalize_document_search_text(
            &structured_joined,
            DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
        ),
        attachment_text: normalize_document_search_text(
            &attachment_joined,
            DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
        ),
        type_text: normalize_document_search_text(&type_raw, DOCUMENT_SEARCH_MAX_TYPE_CHARS),
    }
}
