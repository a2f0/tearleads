//! Relative calendar date resolution (`seedCalendar.ts`) and tracker wall-clock
//! timestamp normalization (`seedTrackerRows.ts`).

use tearleads_client::persistence::calendar::is_valid_iso_calendar_date;

use super::SeedError;
use super::documents::{SeedDocument, SeedRelativeDates};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{SeedCalendar, SeedCalendarDateSpec, SeedCalendarEvent, SeedFileAddition};
pub use super::todo_resolve::{resolve_seed_todo_row_id, resolve_seed_todo_rows};

const fn is_leap_year(year: i32) -> bool {
    (year.rem_euclid(4) == 0 && year.rem_euclid(100) != 0) || year.rem_euclid(400) == 0
}

const fn days_in_month(year: i32, month: u32) -> u32 {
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

fn parse_iso_ymd(iso: &str) -> Option<(i32, u32, u32)> {
    if !is_valid_iso_calendar_date(iso) {
        return None;
    }
    let year: i32 = iso.get(0..4)?.parse().ok()?;
    let month: u32 = iso.get(5..7)?.parse().ok()?;
    let day: u32 = iso.get(8..10)?.parse().ok()?;
    if !(1..=9999).contains(&year) {
        return None;
    }
    Some((year, month, day))
}

fn ymd_to_unix_days(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

const fn unix_days_to_ymd(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    (year as i32, m as u32, d as u32)
}

/// Formats UTC epoch milliseconds as an ISO-8601 `YYYY-MM-DDTHH:MM:SS.sssZ` timestamp.
#[must_use]
pub fn format_utc_iso_timestamp(epoch_ms: u64) -> String {
    let total_secs = epoch_ms / 1_000;
    let millis = epoch_ms % 1_000;
    let days = i64::try_from(total_secs / 86_400).unwrap_or(0);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = unix_days_to_ymd(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Formats UTC epoch milliseconds as a `YYYY-MM-DD` calendar date.
#[must_use]
pub fn format_utc_iso_date(epoch_ms: u64) -> String {
    let days = i64::try_from((epoch_ms / 1_000) / 86_400).unwrap_or(0);
    let (year, month, day) = unix_days_to_ymd(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Adds `days` to a Gregorian `YYYY-MM-DD` date.
#[must_use]
pub fn add_days_iso(date_iso: &str, days: i64) -> String {
    let Some((y, m, d)) = parse_iso_ymd(date_iso) else {
        return date_iso.to_owned();
    };
    let (ny, nm, nd) = unix_days_to_ymd(ymd_to_unix_days(y, m, d).saturating_add(days));
    format!("{ny:04}-{nm:02}-{nd:02}")
}

/// Adds `months` to `anchor_iso` preserving the day clamped to the target month.
#[must_use]
pub fn add_months_anchored_iso(anchor_iso: &str, months: i64) -> String {
    let Some((y, m, d)) = parse_iso_ymd(anchor_iso) else {
        return anchor_iso.to_owned();
    };
    let total_months = i64::from(y)
        .saturating_mul(12)
        .saturating_add(i64::from(m) - 1)
        .saturating_add(months);
    let target_year = i32::try_from(total_months.div_euclid(12))
        .unwrap_or(9999)
        .clamp(1, 9999);
    let target_month = u32::try_from(total_months.rem_euclid(12) + 1).unwrap_or(1);
    let clamped_day = d.min(days_in_month(target_year, target_month));
    format!("{target_year:04}-{target_month:02}-{clamped_day:02}")
}

/// UTC weekday (`0` = Sunday .. `6` = Saturday).
#[must_use]
pub fn weekday_utc(date_iso: &str) -> u32 {
    let Some((y, m, d)) = parse_iso_ymd(date_iso) else {
        return 0;
    };
    let dow = (ymd_to_unix_days(y, m, d) + 4).rem_euclid(7);
    u32::try_from(dow).unwrap_or(0)
}

/// Resolves a relative [`SeedCalendarDateSpec`] against `reference_date` (`YYYY-MM-DD`),
/// matching `resolveSeedCalendarDate` in `seedCalendar.ts`.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `reference_date` is not a valid `YYYY-MM-DD`.
pub fn resolve_seed_calendar_date(
    spec: &SeedCalendarDateSpec,
    reference_date: &str,
) -> Result<String, SeedError> {
    if !is_valid_iso_calendar_date(reference_date) {
        return Err(SeedError::InvalidSpec(format!(
            "Invalid calendar seed referenceDate: {reference_date}"
        )));
    }
    let ym = reference_date.get(0..7).unwrap_or_default();
    Ok(match *spec {
        SeedCalendarDateSpec::OffsetDays { days } => add_days_iso(reference_date, i64::from(days)),
        SeedCalendarDateSpec::MonthDay { day, month_offset } => {
            let anchor = format!("{ym}-{day:02}");
            add_months_anchored_iso(&anchor, i64::from(month_offset.unwrap_or(0)))
        }
        SeedCalendarDateSpec::FirstWeekdayOfMonth {
            weekday,
            month_offset,
        } => {
            let month_first =
                add_months_anchored_iso(&format!("{ym}-01"), i64::from(month_offset.unwrap_or(0)));
            let delta = (weekday + 7 - weekday_utc(&month_first)) % 7;
            add_days_iso(&month_first, i64::from(delta))
        }
    })
}

/// Resolves a single [`SeedCalendarEvent`] into its ordered Loro row fields
/// anchored at `reference_date` (`YYYY-MM-DD`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any date specification fails to resolve.
pub fn resolve_seed_calendar_event_row(
    event: &SeedCalendarEvent,
    reference_date: &str,
    calendar_time_zone: &str,
) -> Result<OrderedFields, SeedError> {
    let start_date = resolve_seed_calendar_date(&event.start, reference_date)?;
    let duration_days = event.duration_days.unwrap_or(0);
    let end_date = if duration_days > 0 {
        add_days_iso(&start_date, i64::from(duration_days))
    } else {
        start_date.clone()
    };
    let all_day = event.all_day.unwrap_or(event.start_time.is_none());
    let repeat = event.repeat.as_deref().unwrap_or("");
    let interval = if repeat.is_empty() {
        1
    } else {
        event.repeat_interval.unwrap_or(1).clamp(1, 999)
    };
    let exdates = if !repeat.is_empty() && !event.exdates.is_empty() {
        let mut resolved = Vec::with_capacity(event.exdates.len());
        for spec in &event.exdates {
            resolved.push(resolve_seed_calendar_date(spec, reference_date)?);
        }
        tearleads_core::canonical::sort_stable(&mut resolved);
        resolved.dedup();
        resolved.join(",")
    } else {
        String::new()
    };
    let repeat_until = if !repeat.is_empty()
        && let Some(ref spec) = event.repeat_until
    {
        resolve_seed_calendar_date(spec, reference_date)?
    } else {
        String::new()
    };
    // Exact key order matching `calendarEventDraftToRowFields`.
    let mut row = OrderedFields::new();
    row.insert(
        "allDay".to_owned(),
        if all_day { "true" } else { "false" }.to_owned(),
    );
    row.insert("endDate".to_owned(), end_date);
    row.insert(
        "endTime".to_owned(),
        if all_day {
            String::new()
        } else {
            event.end_time.as_deref().unwrap_or("").trim().to_owned()
        },
    );
    row.insert("exdates".to_owned(), exdates);
    row.insert(
        "location".to_owned(),
        event.location.as_deref().unwrap_or("").trim().to_owned(),
    );
    row.insert(
        "notes".to_owned(),
        event.notes.as_deref().unwrap_or("").trim().to_owned(),
    );
    row.insert("repeat".to_owned(), repeat.to_owned());
    row.insert(
        "repeatInterval".to_owned(),
        if repeat.is_empty() {
            String::new()
        } else {
            interval.to_string()
        },
    );
    row.insert("repeatUntil".to_owned(), repeat_until);
    row.insert("startDate".to_owned(), start_date);
    row.insert(
        "startTime".to_owned(),
        if all_day {
            String::new()
        } else {
            event.start_time.as_deref().unwrap_or("").trim().to_owned()
        },
    );
    row.insert("timeZone".to_owned(), calendar_time_zone.trim().to_owned());
    row.insert("title".to_owned(), event.title.trim().to_owned());
    Ok(row)
}

/// Resolves collaborative [`SeedCalendar`] member additions into
/// [`SeedFileAddition`] entries anchored at `reference_date` (`YYYY-MM-DD`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `reference_date` is invalid.
pub fn resolve_seed_calendar_additions(
    calendar: &SeedCalendar,
    reference_date: &str,
) -> Result<Vec<SeedFileAddition>, SeedError> {
    if calendar.additions.is_empty() {
        return Ok(Vec::new());
    }
    if !is_valid_iso_calendar_date(reference_date) {
        return Err(SeedError::InvalidSpec(format!(
            "Invalid calendar seed referenceDate: {reference_date}"
        )));
    }
    let mut out = Vec::with_capacity(calendar.additions.len());
    for addition in &calendar.additions {
        let mut rows = Vec::with_capacity(addition.events.len());
        for event in &addition.events {
            rows.push(resolve_seed_calendar_event_row(
                event,
                reference_date,
                &calendar.time_zone,
            )?);
        }
        out.push(SeedFileAddition {
            author: addition.author.clone(),
            fields: None,
            rows: Some(rows),
        });
    }
    Ok(out)
}

/// Validates a relative-date row cell value (`startDate`, `endDate`, `exdates`,
/// `repeatUntil`, or `dueDate`) across seed days.
#[must_use]
pub fn is_valid_relative_row_value(key: &str, value: &str) -> bool {
    match key {
        "exdates" => value.is_empty() || value.split(',').all(is_valid_iso_calendar_date),
        "repeatUntil" | "dueDate" => value.is_empty() || is_valid_iso_calendar_date(value),
        _ => is_valid_iso_calendar_date(value),
    }
}

/// Resolves a declarative [`SeedCalendar`] into a concrete [`SeedDocument`]
/// anchored at `reference_date` (`YYYY-MM-DD`), matching `resolveSeedCalendarDocument`.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `reference_date` is invalid.
pub fn resolve_seed_calendar_document(
    calendar: &SeedCalendar,
    key: &str,
    reference_date: &str,
) -> Result<SeedDocument, SeedError> {
    if !is_valid_iso_calendar_date(reference_date) {
        return Err(SeedError::InvalidSpec(format!(
            "Invalid calendar seed referenceDate: {reference_date}"
        )));
    }
    // Exact key order matching `seedCalendar.ts`: calendarName, color, description, timeZone.
    let mut fields = OrderedFields::new();
    fields.insert("calendarName".to_owned(), calendar.name.clone());
    fields.insert("color".to_owned(), calendar.color.clone());
    fields.insert(
        "description".to_owned(),
        calendar.description.clone().unwrap_or_default(),
    );
    fields.insert("timeZone".to_owned(), calendar.time_zone.clone());

    let mut rows = Vec::with_capacity(calendar.events.len());
    for event in &calendar.events {
        rows.push(resolve_seed_calendar_event_row(
            event,
            reference_date,
            &calendar.time_zone,
        )?);
    }

    // Exact `seedTagBasis` key order matching `seedCalendar.ts`: events, fields, key, kind.
    let seed_tag_basis = OrderedJson::Object(vec![
        (
            "events".to_owned(),
            OrderedJson::Array(calendar.events.iter().map(|e| e.raw_json.clone()).collect()),
        ),
        ("fields".to_owned(), fields.to_ordered_json()),
        ("key".to_owned(), OrderedJson::String(key.to_owned())),
        (
            "kind".to_owned(),
            OrderedJson::String("calendar".to_owned()),
        ),
    ]);

    Ok(SeedDocument {
        id: None,
        key: key.to_owned(),
        kind: "calendar".to_owned(),
        text: None,
        fields: Some(fields),
        rows: Some(rows),
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: Some(SeedRelativeDates {
            seed_tag_basis,
            row_keys: vec![
                "startDate".to_owned(),
                "endDate".to_owned(),
                "exdates".to_owned(),
                "repeatUntil".to_owned(),
            ],
        }),
    })
}

/// Normalizes a tracker reading row's `measuredAt` field by stripping a trailing
/// `Z` or `[+-]HH:MM` offset while validating both the wall-clock date-time and
/// the timezone offset, matching `seedTrackerRow` in `seedTrackerRows.ts`.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `measuredAt` is missing, malformed,
/// represents a non-existent calendar date (e.g. `2026-02-30`), or has an
/// out-of-range offset (e.g. `+25:00`).
pub fn seed_tracker_row(row: &OrderedFields) -> Result<OrderedFields, SeedError> {
    let source = row.get("measuredAt").unwrap_or("");
    let (wall_clock, offset_ok) = strip_iso_tz_offset(source.trim());
    if !offset_ok || !is_valid_tracker_wall_clock(wall_clock) {
        return Err(SeedError::InvalidSpec(format!(
            "Invalid seed tracker measurement time: {source}"
        )));
    }
    let mut out = row.clone();
    out.insert("measuredAt".to_owned(), wall_clock.to_owned());
    Ok(out)
}

fn strip_iso_tz_offset(source: &str) -> (&str, bool) {
    if let Some(prefix) = source.strip_suffix('Z') {
        return (prefix, true);
    }
    if source.len() >= 6 {
        let split_at = source.len() - 6;
        if let (Some(prefix), Some(tail)) = (source.get(..split_at), source.get(split_at..)) {
            let tb = tail.as_bytes();
            let sign_ok = matches!(tb.first(), Some(b'+' | b'-'));
            let colon_ok = tb.get(3) == Some(&b':');
            let digits_ok = tb.get(1).is_some_and(u8::is_ascii_digit)
                && tb.get(2).is_some_and(u8::is_ascii_digit)
                && tb.get(4).is_some_and(u8::is_ascii_digit)
                && tb.get(5).is_some_and(u8::is_ascii_digit);
            if sign_ok && colon_ok && digits_ok {
                let hh: u32 = tail.get(1..3).and_then(|s| s.parse().ok()).unwrap_or(99);
                let mm: u32 = tail.get(4..6).and_then(|s| s.parse().ok()).unwrap_or(99);
                return (prefix, hh <= 23 && mm <= 59);
            }
        }
    }
    (source, true)
}

/// Validates `YYYY-MM-DDTHH:MM[:SS[.fff]]` with real Gregorian calendar bounds,
/// matching `trackerGraphTimestamp`.
fn is_valid_tracker_wall_clock(trimmed: &str) -> bool {
    if trimmed.len() < 16 || trimmed.as_bytes().get(10) != Some(&b'T') {
        return false;
    }
    let Some(date_part) = trimmed.get(0..10) else {
        return false;
    };
    if !is_valid_iso_calendar_date(date_part) {
        return false;
    }
    let Some(hm) = trimmed.get(11..16) else {
        return false;
    };
    if !tearleads_client::persistence::calendar::is_valid_calendar_clock_time(hm) {
        return false;
    }
    let rest = trimmed.get(16..).unwrap_or("");
    if rest.is_empty() {
        return true;
    }
    let Some(after_colon) = rest.strip_prefix(':') else {
        return false;
    };
    if after_colon.len() < 2 {
        return false;
    }
    let Some(sec_str) = after_colon.get(0..2) else {
        return false;
    };
    if !sec_str.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(sec) = sec_str.parse::<u32>() else {
        return false;
    };
    if sec > 59 {
        return false;
    }
    let frac = after_colon.get(2..).unwrap_or("");
    if frac.is_empty() {
        return true;
    }
    let Some(digits) = frac.strip_prefix('.') else {
        return false;
    };
    (1..=3).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}
