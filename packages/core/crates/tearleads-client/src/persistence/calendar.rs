//! Calendar projection validation, ISO date/time checks, canonical `exdates`
//! sorting, and per-document item deduplication.

use std::collections::BTreeMap;

use tearleads_core::canonical::{StringSet, compare_canonical_strings};

use super::projections::{cap_utf16, normalize_document_search_text};
use super::search::trim_js_whitespace;

const CALENDAR_MAX_ITEM_KEY_CHARS: usize = 256;
const CALENDAR_MAX_TITLE_CHARS: usize = 512;
const CALENDAR_MAX_LOCATION_CHARS: usize = 512;
const CALENDAR_MAX_NOTES_CHARS: usize = 4_096;
const CALENDAR_MAX_COLOR_CHARS: usize = 64;
const CALENDAR_MAX_DESCRIPTION_CHARS: usize = 1_024;
const CALENDAR_MAX_TIME_ZONE_CHARS: usize = 128;
const CALENDAR_MAX_REPEAT_INTERVAL: u32 = 999;
const CALENDAR_MAX_ITEMS_PER_DOCUMENT: usize = 5_000;

/// Calendar source display metadata.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CalendarSourceMetadata {
    /// Optional color tag.
    pub color: Option<String>,
    /// Optional description text.
    pub description: Option<String>,
    /// Optional IANA time zone.
    pub time_zone: Option<String>,
}

/// Raw calendar projection item supplied by a document projector.
#[derive(Debug, Clone, PartialEq)]
pub struct CalendarItemInput {
    /// Whether this item is all-day (defaults to `true` when omitted).
    pub all_day: Option<bool>,
    /// Category (`event`, `expiration`, `birthday`, or `todo_due`).
    pub category: String,
    /// Optional end date (`YYYY-MM-DD`).
    pub end_date: Option<String>,
    /// Optional end time (`HH:MM`).
    pub end_time: Option<String>,
    /// Excluded ISO dates for recurring series.
    pub exdates: Vec<String>,
    /// Stable per-document key.
    pub item_key: String,
    /// Optional location text.
    pub location: Option<String>,
    /// Optional multiline notes.
    pub notes: Option<String>,
    /// Optional recurrence cadence.
    pub repeat: Option<String>,
    /// Optional positive repeat interval.
    pub repeat_interval: Option<f64>,
    /// Optional inclusive recurrence end date (`YYYY-MM-DD`).
    pub repeat_until: Option<String>,
    /// Optional backing row ID.
    pub row_id: Option<String>,
    /// Required start date (`YYYY-MM-DD`).
    pub start_date: String,
    /// Optional start time (`HH:MM`).
    pub start_time: Option<String>,
    /// Optional IANA time zone.
    pub time_zone: Option<String>,
    /// Display title.
    pub title: String,
}

/// Validated, normalized, deduplicated calendar projection item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedCalendarItem {
    /// Whether this item is all-day.
    pub all_day: bool,
    /// Validated category string.
    pub category: String,
    /// Normalized end date (`>= start_date`).
    pub end_date: String,
    /// Optional normalized end clock time.
    pub end_time: Option<String>,
    /// Deduplicated, canonically sorted ISO exception dates.
    pub exdates: Vec<String>,
    /// Normalized item key.
    pub item_key: String,
    /// Normalized inline location.
    pub location: String,
    /// Normalized multiline notes.
    pub notes: String,
    /// Validated recurrence cadence (or `""`).
    pub repeat: String,
    /// Clamped repeat interval (`1..=999`).
    pub repeat_interval: u32,
    /// Optional normalized repeat-until date (`>= start_date`).
    pub repeat_until: Option<String>,
    /// Optional normalized backing row ID.
    pub row_id: Option<String>,
    /// Validated start date.
    pub start_date: String,
    /// Optional normalized start clock time.
    pub start_time: Option<String>,
    /// Optional normalized time zone.
    pub time_zone: Option<String>,
    /// Normalized inline title.
    pub title: String,
}

/// Normalized calendar projection for one document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedCalendarProjection {
    /// Deduplicated normalized items (capped at 5,000).
    pub items: Vec<NormalizedCalendarItem>,
    /// Normalized optional source metadata.
    pub source: Option<CalendarSourceMetadata>,
}

fn parse_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return None;
    }
    let mut acc = 0_u32;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add(u32::from(byte - b'0'))?;
    }
    Some(acc)
}

const fn is_leap_year(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

const fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Checks whether `value` is a valid ISO calendar date `YYYY-MM-DD`.
#[must_use]
pub fn is_valid_iso_calendar_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return false;
    }
    let Some(year) = bytes.get(0..4).and_then(parse_digits) else {
        return false;
    };
    let Some(month) = bytes.get(5..7).and_then(parse_digits) else {
        return false;
    };
    let Some(day) = bytes.get(8..10).and_then(parse_digits) else {
        return false;
    };
    (1..=12).contains(&month) && day >= 1 && day <= days_in_month(year, month)
}

/// Checks whether `value` is a valid 24-hour clock time `HH:MM`.
#[must_use]
pub fn is_valid_calendar_clock_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 5 || bytes.get(2) != Some(&b':') {
        return false;
    }
    let Some(hour) = bytes.get(0..2).and_then(parse_digits) else {
        return false;
    };
    let Some(minute) = bytes.get(3..5).and_then(parse_digits) else {
        return false;
    };
    hour <= 23 && minute <= 59
}

fn normalize_iso_date(value: Option<&str>) -> Option<String> {
    let trimmed = trim_js_whitespace(value?);
    is_valid_iso_calendar_date(trimmed).then(|| trimmed.to_owned())
}

fn normalize_clock_time(value: Option<&str>) -> Option<String> {
    let trimmed = trim_js_whitespace(value?);
    is_valid_calendar_clock_time(trimmed).then(|| trimmed.to_owned())
}

fn normalize_nullable_inline(value: Option<&str>, max_chars: usize) -> Option<String> {
    let normalized = normalize_document_search_text(value?, max_chars);
    (!normalized.is_empty()).then_some(normalized)
}

fn normalize_multiline(value: Option<&str>, max_chars: usize) -> String {
    let Some(raw) = value else {
        return String::new();
    };
    if raw.is_empty() {
        return String::new();
    }
    let mut cleaned = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            cleaned.push('\n');
        } else if ch == '\n' || !ch.is_control() {
            cleaned.push(ch);
        }
    }
    cap_utf16(trim_js_whitespace(&cleaned), max_chars)
}

/// Deduplicates, filters, and canonically sorts ISO calendar exclusion dates.
#[must_use]
pub fn normalize_calendar_exdates(exdates: &[String]) -> Vec<String> {
    let mut unique = StringSet::new();
    for raw in exdates {
        if let Some(valid) = normalize_iso_date(Some(raw.as_str())) {
            unique.insert(valid);
        }
    }
    let mut out: Vec<String> = unique.into_iter().collect();
    tearleads_core::canonical::sort_stable_by(&mut out, |left, right| {
        compare_canonical_strings(left, right)
    });
    out
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn normalize_repeat_interval(value: Option<f64>) -> u32 {
    let Some(num) = value else {
        return 1;
    };
    if !num.is_finite() {
        return 1;
    }
    let floored = num.floor();
    if floored < 1.0 {
        return 1;
    }
    if floored >= f64::from(CALENDAR_MAX_REPEAT_INTERVAL) {
        return CALENDAR_MAX_REPEAT_INTERVAL;
    }
    floored as u32
}

fn normalize_calendar_item(item: &CalendarItemInput) -> Option<NormalizedCalendarItem> {
    let item_key = normalize_document_search_text(&item.item_key, usize::MAX);
    let item_key_utf16: usize = item_key.chars().map(char::len_utf16).sum();
    let start_date = normalize_iso_date(Some(item.start_date.as_str()))?;
    if item_key.is_empty()
        || item_key_utf16 > CALENDAR_MAX_ITEM_KEY_CHARS
        || !matches!(
            item.category.as_str(),
            "event" | "expiration" | "birthday" | "todo_due"
        )
    {
        return None;
    }

    let end_date = normalize_iso_date(item.end_date.as_deref())
        .filter(|end| end.as_str() >= start_date.as_str())
        .unwrap_or_else(|| start_date.clone());

    let parsed_start_time = normalize_clock_time(item.start_time.as_deref());
    let parsed_end_time = normalize_clock_time(item.end_time.as_deref());
    let all_day = item.all_day != Some(false) || parsed_start_time.is_none();
    let start_time = if all_day { None } else { parsed_start_time };
    let end_time = if all_day {
        None
    } else {
        parsed_end_time.filter(|end_t| {
            !(end_date == start_date
                && start_time
                    .as_deref()
                    .is_some_and(|start_t| end_t.as_str() < start_t))
        })
    };

    let raw_repeat = item.repeat.as_deref().unwrap_or("");
    let repeat = if matches!(
        raw_repeat,
        "" | "daily" | "weekdays" | "weekly" | "monthly" | "yearly"
    ) {
        raw_repeat.to_owned()
    } else {
        String::new()
    };

    let (exdates, repeat_interval, repeat_until) = if repeat.is_empty() {
        (Vec::new(), 1, None)
    } else {
        let parsed_until = normalize_iso_date(item.repeat_until.as_deref()).map(|until| {
            if until.as_str() < start_date.as_str() {
                start_date.clone()
            } else {
                until
            }
        });
        (
            normalize_calendar_exdates(&item.exdates),
            normalize_repeat_interval(item.repeat_interval),
            parsed_until,
        )
    };

    Some(NormalizedCalendarItem {
        all_day,
        category: item.category.clone(),
        end_date,
        end_time,
        exdates,
        item_key,
        location: normalize_document_search_text(
            item.location.as_deref().unwrap_or(""),
            CALENDAR_MAX_LOCATION_CHARS,
        ),
        notes: normalize_multiline(item.notes.as_deref(), CALENDAR_MAX_NOTES_CHARS),
        repeat,
        repeat_interval,
        repeat_until,
        row_id: normalize_nullable_inline(item.row_id.as_deref(), CALENDAR_MAX_ITEM_KEY_CHARS),
        start_date,
        start_time,
        time_zone: normalize_nullable_inline(
            item.time_zone.as_deref(),
            CALENDAR_MAX_TIME_ZONE_CHARS,
        ),
        title: normalize_document_search_text(&item.title, CALENDAR_MAX_TITLE_CHARS),
    })
}

/// Normalizes, deduplicates (preserving insertion order, capped at 5,000), and
/// sanitizes a document's calendar projection.
#[must_use]
pub fn normalize_document_calendar_projection(
    items: &[CalendarItemInput],
    source: Option<&CalendarSourceMetadata>,
) -> NormalizedCalendarProjection {
    let mut index_by_key: BTreeMap<String, usize> = BTreeMap::new();
    let mut ordered: Vec<NormalizedCalendarItem> = Vec::new();

    for raw in items {
        let Some(normalized) = normalize_calendar_item(raw) else {
            continue;
        };
        if let Some(&idx) = index_by_key.get(&normalized.item_key) {
            if let Some(slot) = ordered.get_mut(idx) {
                *slot = normalized;
            }
            continue;
        }
        if ordered.len() >= CALENDAR_MAX_ITEMS_PER_DOCUMENT {
            continue;
        }
        let idx = ordered.len();
        index_by_key.insert(normalized.item_key.clone(), idx);
        ordered.push(normalized);
    }

    let normalized_source = source.map(|src| CalendarSourceMetadata {
        color: normalize_nullable_inline(src.color.as_deref(), CALENDAR_MAX_COLOR_CHARS),
        description: normalize_nullable_inline(
            src.description.as_deref(),
            CALENDAR_MAX_DESCRIPTION_CHARS,
        ),
        time_zone: normalize_nullable_inline(
            src.time_zone.as_deref(),
            CALENDAR_MAX_TIME_ZONE_CHARS,
        ),
    });

    NormalizedCalendarProjection {
        items: ordered,
        source: normalized_source,
    }
}
