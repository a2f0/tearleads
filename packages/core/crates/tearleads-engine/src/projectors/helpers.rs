//! Shared field readers, format validators, option-label formatters, search
//! text helpers, and calendar item builders used across all 26 document
//! projectors.

use std::collections::BTreeMap;

use tearleads_client::persistence::calendar::{
    CalendarItemInput, is_valid_calendar_clock_time, is_valid_iso_calendar_date,
};
use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_BODY_CHARS,
    DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS, DOCUMENT_SEARCH_MAX_TITLE_CHARS,
    NormalizedDocumentSearchProjection, normalize_document_search_text,
};

use crate::crdt::document_shape::RawFieldValue;

/// Validation issue surfaced when projecting a structured document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentFieldValidationIssue {
    /// Field path (for example `"expirationDate"` or `"rows[0].systolic"`).
    pub field: String,
    /// User-facing validation message matching `packages/app-domain`.
    pub message: String,
    /// Original offending value rendered for diagnostics.
    pub value: String,
}

/// Option value/label pair used for title formatting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FieldOption {
    /// Wire value stored in Loro `fields`.
    pub value: &'static str,
    /// Human-readable display label.
    pub label: &'static str,
}

/// Reads a string field from raw Loro fields, matching `readStringDocumentField`.
/// `None` and `RawFieldValue::Null` produce `""` with no issue; any non-string
/// scalar or container pushes `"Expected a string value."`.
pub fn read_string_field(
    source: &BTreeMap<String, RawFieldValue>,
    field: &str,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) -> String {
    match source.get(field) {
        None | Some(RawFieldValue::Null) => String::new(),
        Some(RawFieldValue::String(s)) => s.clone(),
        Some(other) => {
            issues.push(DocumentFieldValidationIssue {
                field: field.to_owned(),
                message: "Expected a string value.".to_owned(),
                value: format_raw_value(other),
            });
            String::new()
        }
    }
}

fn format_raw_value(value: &RawFieldValue) -> String {
    match value {
        RawFieldValue::Null => "null".to_owned(),
        RawFieldValue::String(s) => s.clone(),
        RawFieldValue::Bool(b) => b.to_string(),
        RawFieldValue::Integer(n) => n.to_string(),
        RawFieldValue::Float(f) => f.to_string(),
        RawFieldValue::Other => "[object]".to_owned(),
    }
}

/// Appends a format issue only when `value` is non-empty (untrimmed), matching
/// `addFormatIssue`.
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
    });
}

/// Strict `YYYY-MM-DD` calendar-date validator (untrimmed, leap-year aware).
#[must_use]
pub fn is_valid_date_only(value: &str) -> bool {
    is_valid_iso_calendar_date(value)
}

/// Pushes a date-only validation issue when `value` is non-empty and invalid.
pub fn add_date_only_format_issue(
    issues: &mut Vec<DocumentFieldValidationIssue>,
    field: &str,
    value: &str,
) {
    if !is_valid_date_only(value) {
        add_format_issue(
            issues,
            field,
            value,
            "Expected a calendar date in YYYY-MM-DD format.",
        );
    }
}

/// Flags `end_field` when both dates are valid `YYYY-MM-DD` and `end < start`.
pub fn add_date_order_issue(
    issues: &mut Vec<DocumentFieldValidationIssue>,
    start_date: &str,
    end_date: &str,
    end_field: &str,
    message: &str,
) {
    if is_valid_date_only(start_date) && is_valid_date_only(end_date) && end_date < start_date {
        add_format_issue(issues, end_field, end_date, message);
    }
}

/// Validates a strict `YYYY-MM` year-month string (untrimmed).
#[must_use]
pub fn is_valid_year_month(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 7 || bytes.get(4) != Some(&b'-') {
        return false;
    }
    let Some(year) = value.get(..4) else {
        return false;
    };
    let Some(month_str) = value.get(5..7) else {
        return false;
    };
    if !year.bytes().all(|b| b.is_ascii_digit()) || !month_str.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    month_str
        .parse::<u32>()
        .is_ok_and(|month| (1..=12).contains(&month))
}

/// Converts a trimmed `YYYY-MM` string to the last calendar day `YYYY-MM-DD` of
/// that month (leap-year aware).
#[must_use]
pub fn year_month_to_last_day_iso(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !is_valid_year_month(trimmed) {
        return None;
    }
    let year: u32 = trimmed.get(..4)?.parse().ok()?;
    let month: u32 = trimmed.get(5..7)?.parse().ok()?;
    let is_leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let day = match month {
        2 if is_leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

/// Matches `/^\d{1,12}(?:\.\d{1,3})?$/` on trimmed input (`isValidAmount`).
#[must_use]
pub fn is_valid_amount(value: &str) -> bool {
    let trimmed = value.trim();
    let mut parts = trimmed.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    let frac_part = parts.next();
    if parts.next().is_some() {
        return false;
    }
    let int_ok = (1..=12).contains(&int_part.len()) && int_part.bytes().all(|b| b.is_ascii_digit());
    let frac_ok = match frac_part {
        None => true,
        Some(frac) => (1..=3).contains(&frac.len()) && frac.bytes().all(|b| b.is_ascii_digit()),
    };
    int_ok && frac_ok
}

/// Matches `/^[A-Z]{3}$/` on trimmed input (`isValidCurrencyCode`).
#[must_use]
pub fn is_valid_currency_code(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.len() == 3 && trimmed.bytes().all(|b| b.is_ascii_uppercase())
}

/// Matches `/^\d{1,9}(?:\.\d)?$/` on trimmed input (`isValidReading`).
#[must_use]
pub fn is_valid_reading(value: &str) -> bool {
    let trimmed = value.trim();
    let mut parts = trimmed.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    let frac_part = parts.next();
    if parts.next().is_some() {
        return false;
    }
    let int_ok = (1..=9).contains(&int_part.len()) && int_part.bytes().all(|b| b.is_ascii_digit());
    let frac_ok = match frac_part {
        None => true,
        Some(frac) => frac.len() == 1 && frac.bytes().all(|b| b.is_ascii_digit()),
    };
    int_ok && frac_ok
}

/// Matches `YYYY-MM-DDTHH:MM` with valid calendar date and 24-hour clock time.
#[must_use]
pub fn is_valid_datetime_local(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.len() != 16 || trimmed.as_bytes().get(10) != Some(&b'T') {
        return false;
    }
    let Some(date_part) = trimmed.get(..10) else {
        return false;
    };
    let Some(time_part) = trimmed.get(11..16) else {
        return false;
    };
    is_valid_date_only(date_part) && is_valid_calendar_clock_time(time_part)
}

/// Validates canonical IANA time zone syntax (`UTC`, `GMT`, or known IANA
/// `<Area>/<Location>(/<SubLocation>)?` identifiers) without needing a tzdb.
#[must_use]
pub fn is_valid_iana_time_zone(value: &str) -> bool {
    const AREAS: &[&str] = &[
        "Africa",
        "America",
        "Antarctica",
        "Arctic",
        "Asia",
        "Atlantic",
        "Australia",
        "Brazil",
        "Canada",
        "Chile",
        "Etc",
        "Europe",
        "Indian",
        "Mexico",
        "Pacific",
        "US",
    ];
    let trimmed = value.trim();
    if matches!(trimmed, "UTC" | "GMT" | "Etc/UTC" | "Etc/GMT") {
        return true;
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    let Some(&area) = parts.first() else {
        return false;
    };
    if !AREAS.contains(&area) {
        return false;
    }
    parts.iter().skip(1).all(|seg| {
        !seg.is_empty()
            && seg.len() <= 32
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+'))
    })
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

/// Applies the four canonical search projection caps.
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
    fields: &BTreeMap<String, String>,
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
        item_key: format!("field:{field_key}"),
        location: None,
        notes: None,
        repeat: None,
        repeat_interval: None,
        repeat_until: None,
        row_id: None,
        start_date: date,
        start_time: None,
        time_zone: None,
        title: format!("{title}{title_suffix}"),
    }]
}

/// Builds a single yearly all-day birthday calendar item when valid.
#[must_use]
pub fn build_birthday_calendar_item(
    fields: &BTreeMap<String, String>,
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
        format!("{clean_subject}'s Birthday")
    };
    vec![CalendarItemInput {
        all_day: Some(true),
        category: "birthday".to_owned(),
        end_date: None,
        end_time: None,
        exdates: Vec::new(),
        item_key: format!("field:{field_key}"),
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

/// Copies `avatarPhotoSlotId` into projected `fields` when present on photo-slot kinds.
pub fn passthrough_avatar_photo_slot(
    raw_fields: &BTreeMap<String, RawFieldValue>,
    projected: &mut BTreeMap<String, String>,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) {
    if raw_fields.contains_key("avatarPhotoSlotId") {
        let val = read_string_field(raw_fields, "avatarPhotoSlotId", issues);
        projected.insert("avatarPhotoSlotId".to_owned(), val);
    }
}
