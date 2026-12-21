//! Shared field readers, option-label formatters, search text helpers, and
//! calendar item builders used across all 26 document projectors.

use tearleads_core::canonical::StringMap;

use tearleads_core::canonical::format_js_number;

use crate::persistence::calendar::{CalendarItemInput, is_valid_iso_calendar_date};
use crate::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_BODY_CHARS,
    DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS, DOCUMENT_SEARCH_MAX_TITLE_CHARS,
    NormalizedDocumentSearchProjection, normalize_document_search_text,
};

use super::RawFieldValue;

pub use super::validators::{
    IANA_TIME_ZONES_TEXT, add_date_only_format_issue, add_date_order_issue, is_valid_amount,
    is_valid_blood_pressure_measurement, is_valid_currency_code, is_valid_date_only,
    is_valid_datetime_local, is_valid_iana_time_zone, is_valid_order_key, is_valid_reading,
    is_valid_weight_measurement, is_valid_year_month, year_month_to_last_day_iso,
};

/// Validation issue surfaced when projecting a structured document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentFieldValidationIssue {
    /// Field path (for example `"expirationDate"` or `"rows[0].systolic"`).
    pub field: String,
    /// User-facing validation message matching `packages/app-domain`.
    pub message: String,
    /// Original offending value rendered for diagnostics.
    pub value: String,
    /// `true` when the raw field failed type checking because it was not a string.
    pub is_non_string_value: bool,
}

/// Option value/label pair used for title formatting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FieldOption {
    /// Wire value stored in Loro `fields`.
    pub value: &'static str,
    /// Human-readable display label.
    pub label: &'static str,
}

/// Reads a string field from raw document fields, matching `readStringDocumentField`.
/// `None` and `RawFieldValue::Null` produce `""` with no issue; any non-string
/// scalar or container pushes `"Expected a string value."`.
#[inline(never)]
pub fn read_string_field(
    source: &[(String, RawFieldValue)],
    field: &str,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) -> String {
    match source.iter().rfind(|(k, _)| k == field).map(|(_, v)| v) {
        None | Some(RawFieldValue::Null) => String::new(),
        Some(RawFieldValue::String(s)) => s.clone(),
        Some(other) => {
            issues.push(DocumentFieldValidationIssue {
                field: field.to_owned(),
                message: "Expected a string value.".to_owned(),
                value: format_raw_value(other),
                is_non_string_value: true,
            });
            String::new()
        }
    }
}

/// Reads an ordered slice of field keys from `source` into a projected map.
#[inline(never)]
pub(super) fn read_named_fields(
    source: &[(String, RawFieldValue)],
    keys: &[&str],
    issues: &mut Vec<DocumentFieldValidationIssue>,
) -> StringMap<String> {
    let mut fields = StringMap::new();
    for &key in keys {
        fields.insert(key.to_owned(), read_string_field(source, key, issues));
    }
    fields
}

/// Returns a projected string field or `""` when absent.
#[must_use]
pub(super) fn field_str<'a>(fields: &'a StringMap<String>, key: &str) -> &'a str {
    fields.get(key).map_or("", String::as_str)
}

/// Concatenates two strings without pulling `core::fmt` machinery.
#[inline(never)]
pub(super) fn concat2(a: &str, b: &str) -> String {
    let mut s = String::with_capacity(a.len() + b.len());
    s.push_str(a);
    s.push_str(b);
    s
}

/// Concatenates three strings without pulling `core::fmt` machinery.
#[inline(never)]
pub(super) fn concat3(a: &str, b: &str, c: &str) -> String {
    let mut s = String::with_capacity(a.len() + b.len() + c.len());
    s.push_str(a);
    s.push_str(b);
    s.push_str(c);
    s
}

/// Formats `"rows[{idx}].{field}"` without `core::fmt`.
#[inline(never)]
pub(super) fn row_field_path(idx: usize, field: &str) -> String {
    let idx_str = idx.to_string();
    let mut s = String::with_capacity(7 + idx_str.len() + field.len());
    s.push_str("rows[");
    s.push_str(&idx_str);
    s.push_str("].");
    s.push_str(field);
    s
}

/// Appends a row-scoped validation issue unconditionally.
#[inline(never)]
pub(super) fn push_row_issue(
    issues: &mut Vec<DocumentFieldValidationIssue>,
    idx: usize,
    field: &str,
    message: &str,
    value: &str,
) {
    issues.push(DocumentFieldValidationIssue {
        field: row_field_path(idx, field),
        message: message.to_owned(),
        value: value.to_owned(),
        is_non_string_value: false,
    });
}

/// Appends a row-scoped format issue only when `value` is non-empty.
#[inline(never)]
pub(super) fn add_row_format_issue(
    issues: &mut Vec<DocumentFieldValidationIssue>,
    idx: usize,
    field: &str,
    value: &str,
    message: &str,
) {
    if value.is_empty() {
        return;
    }
    push_row_issue(issues, idx, field, message, value);
}

fn format_raw_value(value: &RawFieldValue) -> String {
    match value {
        RawFieldValue::Null => "null".to_owned(),
        RawFieldValue::String(s) | RawFieldValue::NonString(s) => s.clone(),
        RawFieldValue::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        RawFieldValue::Integer(n) => n.to_string(),
        RawFieldValue::Float(f) => format_js_number(*f),
        RawFieldValue::Other => "[object]".to_owned(),
    }
}

/// Appends a format issue only when `value` is non-empty (untrimmed), matching
/// `addFormatIssue`.
#[inline(never)]
pub fn add_format_issue(
    issues: &mut Vec<DocumentFieldValidationIssue>,
    field: &str,
    value: &str,
    message: &str,
) {
    if value.is_empty() {
        return;
    }
    issues.push(DocumentFieldValidationIssue {
        field: field.to_owned(),
        message: message.to_owned(),
        value: value.to_owned(),
        is_non_string_value: false,
    });
}

/// Formats an option value by lookup or humanizing unknown tokens
/// (`getDocumentFieldOptionLabel`).
#[must_use]
pub fn get_option_label(options: &[FieldOption], value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(found) = options.iter().find(|opt| opt.value == trimmed) {
        return found.label.to_owned();
    }
    trimmed
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => {
                    let mut s = first.to_uppercase().to_string();
                    s.push_str(chars.as_str());
                    s
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Returns the last 4 non-whitespace characters of the first identifier longer
/// than 4 non-whitespace characters (`identifierEnding`).
#[must_use]
pub fn identifier_ending(identifiers: &[&str]) -> String {
    for id in identifiers {
        let compact: String = id.chars().filter(|c| !c.is_whitespace()).collect();
        let chars: Vec<char> = compact.chars().collect();
        if chars.len() > 4 {
            return chars
                .get(chars.len().saturating_sub(4)..)
                .map_or_else(String::new, |tail| tail.iter().collect());
        }
    }
    String::new()
}

/// Trims a field value and returns `None` when empty (`nullableField`).
#[must_use]
pub fn nullable_field(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Returns `true` when trimmed lowercase value is `"1"` or `"true"`.
#[must_use]
pub fn is_truthy_structured_field(value: &str) -> bool {
    matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true")
}

/// Joins trimmed non-empty parts with `" "` and normalizes/caps to `max_chars`.
#[must_use]
pub fn join_search_parts<S: AsRef<str>>(parts: &[S], max_chars: usize) -> String {
    let joined = parts
        .iter()
        .map(|p| p.as_ref().trim())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    normalize_document_search_text(&joined, max_chars)
}

/// Applies the four canonical content search projection caps (callers stamp
/// `type_text` from [`super::get_document_search_type_text`]).
#[must_use]
pub fn cap_search_projection(
    title: &str,
    body_text: &str,
    structured_text: &str,
    attachment_text: &str,
) -> NormalizedDocumentSearchProjection {
    NormalizedDocumentSearchProjection {
        title: normalize_document_search_text(title, DOCUMENT_SEARCH_MAX_TITLE_CHARS),
        body_text: normalize_document_search_text(body_text, DOCUMENT_SEARCH_MAX_BODY_CHARS),
        structured_text: normalize_document_search_text(
            structured_text,
            DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
        ),
        attachment_text: normalize_document_search_text(
            attachment_text,
            DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
        ),
        type_text: String::new(),
    }
}

/// Extracts hostname from a URL string (matching `new URL(trimmed).hostname || trimmed`).
#[must_use]
pub fn extract_url_host(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Some(scheme_end) = trimmed.find("://") else {
        return trimmed.to_owned();
    };
    let scheme = trimmed.get(..scheme_end).unwrap_or("");
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return trimmed.to_owned();
    }
    let after_scheme = trimmed.get(scheme_end + 3..).unwrap_or("");
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if host_port.starts_with('[') {
        host_port
            .find(']')
            .and_then(|end| host_port.get(..=end))
            .unwrap_or(host_port)
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    if host.is_empty() {
        trimmed.to_owned()
    } else {
        host.to_ascii_lowercase()
    }
}

/// Builds a single all-day expiration calendar item when the field is valid.
#[must_use]
pub fn build_expiration_calendar_item(
    fields: &StringMap<String>,
    field_key: &str,
    is_year_month: bool,
    title: &str,
    title_suffix: &str,
) -> Vec<CalendarItemInput> {
    let raw = fields.get(field_key).map_or("", String::as_str).trim();
    let start_date = if is_year_month {
        year_month_to_last_day_iso(raw)
    } else if is_valid_iso_calendar_date(raw) {
        Some(raw.to_owned())
    } else {
        None
    };
    let Some(date) = start_date else {
        return Vec::new();
    };
    vec![CalendarItemInput {
        all_day: Some(true),
        category: "expiration".to_owned(),
        end_date: None,
        end_time: None,
        exdates: Vec::new(),
        item_key: concat2("field:", field_key),
        location: None,
        notes: None,
        repeat: None,
        repeat_interval: None,
        repeat_until: None,
        row_id: None,
        start_date: date,
        start_time: None,
        time_zone: None,
        title: concat2(title, title_suffix),
    }]
}

/// Builds a single yearly all-day birthday calendar item when valid.
#[must_use]
pub fn build_birthday_calendar_item(
    fields: &StringMap<String>,
    field_key: &str,
    subject: &str,
) -> Vec<CalendarItemInput> {
    let raw = fields.get(field_key).map_or("", String::as_str).trim();
    if !is_valid_iso_calendar_date(raw) {
        return Vec::new();
    }
    let clean_subject = subject.trim();
    let title = if clean_subject.is_empty() {
        "Birthday".to_owned()
    } else {
        concat2(clean_subject, "'s Birthday")
    };
    vec![CalendarItemInput {
        all_day: Some(true),
        category: "birthday".to_owned(),
        end_date: None,
        end_time: None,
        exdates: Vec::new(),
        item_key: concat2("field:", field_key),
        location: None,
        notes: None,
        repeat: Some("yearly".to_owned()),
        repeat_interval: Some(1.0),
        repeat_until: None,
        row_id: None,
        start_date: raw.to_owned(),
        start_time: None,
        time_zone: None,
        title,
    }]
}

/// Validates a pair of `YYYY-MM-DD` fields (`start_field`, `end_field`) and
/// checks that `end >= start`.
#[inline(never)]
pub(super) fn validate_date_range_fields(
    fields: &StringMap<String>,
    start_field: &str,
    end_field: &str,
    order_message: &str,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) {
    let start = field_str(fields, start_field);
    let end = field_str(fields, end_field);
    add_date_only_format_issue(issues, start_field, start);
    add_date_only_format_issue(issues, end_field, end);
    add_date_order_issue(issues, start, end, end_field, order_message);
}

/// Copies `avatarPhotoSlotId` into projected `fields` when present on photo-slot kinds.
#[inline(never)]
pub fn passthrough_avatar_photo_slot(
    raw_fields: &[(String, RawFieldValue)],
    projected: &mut StringMap<String>,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) {
    if raw_fields.iter().any(|(k, _)| k == "avatarPhotoSlotId") {
        let val = read_string_field(raw_fields, "avatarPhotoSlotId", issues);
        projected.insert("avatarPhotoSlotId".to_owned(), val);
    }
}
