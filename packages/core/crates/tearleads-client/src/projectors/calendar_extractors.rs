//! Calendar projection extractors for expiration-based kinds (`passcode`,
//! `eyeglass_prescription`, `tool`, `appliance`, `vehicle`), `todo_list` due
//! dates, and `calendar` event sources.

use std::collections::BTreeMap;

use crate::persistence::calendar::{
    CalendarItemInput, CalendarSourceMetadata, NormalizedCalendarProjection,
    is_valid_iso_calendar_date, normalize_document_calendar_projection,
};

use super::ProjectorRow;
use super::helpers::{build_expiration_calendar_item, concat2, is_valid_iana_time_zone};
use super::lists_calendar::{CALENDAR_COLORS, RECURRENCES};
use super::secrets_health::row_cell;

pub(super) fn extract_tracker_calendar(
    kind: &str,
    title: &str,
    fields: &BTreeMap<String, String>,
    rows: &[ProjectorRow],
) -> Option<NormalizedCalendarProjection> {
    match kind {
        "passcode" | "eyeglass_prescription" => {
            let items =
                build_expiration_calendar_item(fields, "expirationDate", false, title, " expires");
            Some(normalize_document_calendar_projection(&items, None))
        }
        "tool" | "appliance" => {
            let items = build_expiration_calendar_item(
                fields,
                "warrantyExpirationDate",
                false,
                title,
                " warranty expires",
            );
            Some(normalize_document_calendar_projection(&items, None))
        }
        "vehicle" => {
            let items = build_expiration_calendar_item(
                fields,
                "expirationDate",
                false,
                title,
                " registration expires",
            );
            Some(normalize_document_calendar_projection(&items, None))
        }
        "todo_list" => Some(extract_todo_calendar(rows)),
        "calendar" => Some(extract_calendar_source(fields, rows)),
        _ => None,
    }
}

fn extract_todo_calendar(rows: &[ProjectorRow]) -> NormalizedCalendarProjection {
    let mut items = Vec::new();
    for row in rows {
        let completed_at = row_cell(row, "completedAt").trim();
        let due_date = row_cell(row, "dueDate").trim();
        if !completed_at.is_empty() || !is_valid_iso_calendar_date(due_date) {
            continue;
        }
        let text = row_cell(row, "text").trim();
        let raw_repeat = row_cell(row, "repeat").trim();
        let repeat = if RECURRENCES.contains(&raw_repeat) {
            raw_repeat
        } else {
            ""
        };
        items.push(CalendarItemInput {
            all_day: Some(true),
            category: "todo_due".to_owned(),
            end_date: None,
            end_time: None,
            exdates: Vec::new(),
            item_key: concat2("todo:", &row.id),
            location: None,
            notes: Some(row_cell(row, "notes").to_owned()),
            repeat: Some(repeat.to_owned()),
            repeat_interval: Some(1.0),
            repeat_until: None,
            row_id: Some(row.id.clone()),
            start_date: due_date.to_owned(),
            start_time: None,
            time_zone: None,
            title: if text.is_empty() {
                "Untitled task".to_owned()
            } else {
                text.to_owned()
            },
        });
    }
    normalize_document_calendar_projection(&items, None)
}

fn parse_repeat_interval_digits(raw: &str) -> f64 {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return 1.0;
    }
    let sig = raw.trim_start_matches('0');
    if sig.is_empty() {
        return 1.0;
    }
    if sig.len() <= 3 {
        return sig.parse::<u32>().map_or(1.0, f64::from);
    }
    // Any digit string >= 1000 up to IEEE-754 f64 max (~1.7976931348623157e308)
    // clamps to 999; larger digit strings overflow to Infinity in JS
    // `Number(raw)` and fall back to 1. Compare the leading 31 digits of the
    // 309-digit boundary as a lightweight approximation that avoids pulling
    // `dec2flt` into WASM.
    if sig.len() <= 308 || (sig.len() == 309 && sig < "1797693134862315807937289714053") {
        999.0
    } else {
        1.0
    }
}

fn build_calendar_event_item(
    row: &ProjectorRow,
    fallback_tz: Option<&str>,
) -> Option<CalendarItemInput> {
    let start_date = row_cell(row, "startDate").trim();
    if !is_valid_iso_calendar_date(start_date) {
        return None;
    }
    let end_date_raw = row_cell(row, "endDate").trim();
    let end_date = if end_date_raw.is_empty() {
        start_date
    } else {
        end_date_raw
    };
    let raw_start_time = row_cell(row, "startTime").trim();
    let raw_end_time = row_cell(row, "endTime").trim();
    let all_day = row_cell(row, "allDay").trim() != "false" || raw_start_time.is_empty();
    let start_time = (!all_day && !raw_start_time.is_empty()).then(|| raw_start_time.to_owned());
    let end_time = (!all_day && !raw_end_time.is_empty()).then(|| raw_end_time.to_owned());
    let raw_repeat = row_cell(row, "repeat").trim();
    let repeat = if RECURRENCES.contains(&raw_repeat) {
        raw_repeat
    } else {
        ""
    };
    let (exdates, repeat_interval, repeat_until) = if repeat.is_empty() {
        (Vec::new(), 1.0, None)
    } else {
        let ex: Vec<String> = row_cell(row, "exdates")
            .split(',')
            .map(|s| s.trim().to_owned())
            .filter(|s| is_valid_iso_calendar_date(s))
            .collect();
        // Matches `calendarEventFields.ts::parseRepeatInterval`: any all-digit
        // string parsing to a finite JS integer >= 1 clamps to 999 (including
        // digit strings exceeding `u32::MAX` such as `"99999999999"`), while
        // overflow to `Infinity` (`>= 1.7976931348623158e308`) or `< 1` falls
        // back to 1. Computed purely on ASCII digits to avoid pulling `dec2flt`.
        let iv_raw = row_cell(row, "repeatInterval").trim();
        let iv = parse_repeat_interval_digits(iv_raw);
        let ru_raw = row_cell(row, "repeatUntil").trim();
        let ru = (!ru_raw.is_empty()).then(|| ru_raw.to_owned());
        (ex, iv, ru)
    };
    let row_tz_raw = row_cell(row, "timeZone").trim();
    let time_zone = if !row_tz_raw.is_empty() && is_valid_iana_time_zone(row_tz_raw) {
        Some(row_tz_raw.to_owned())
    } else {
        fallback_tz.map(str::to_owned)
    };
    let title_raw = row_cell(row, "title").trim();
    Some(CalendarItemInput {
        all_day: Some(all_day),
        category: "event".to_owned(),
        end_date: Some(end_date.to_owned()),
        end_time,
        exdates,
        item_key: concat2("event:", &row.id),
        location: Some(row_cell(row, "location").trim().to_owned()),
        notes: Some(row_cell(row, "notes").to_owned()),
        repeat: Some(repeat.to_owned()),
        repeat_interval: Some(repeat_interval),
        repeat_until,
        row_id: Some(row.id.clone()),
        start_date: start_date.to_owned(),
        start_time,
        time_zone,
        title: if title_raw.is_empty() {
            "Untitled event".to_owned()
        } else {
            title_raw.to_owned()
        },
    })
}

fn extract_calendar_source(
    fields: &BTreeMap<String, String>,
    rows: &[ProjectorRow],
) -> NormalizedCalendarProjection {
    let raw_color = fields.get("color").map_or("", String::as_str).trim();
    let color = if CALENDAR_COLORS.contains(&raw_color) {
        raw_color
    } else {
        "blue"
    };
    let raw_tz = fields.get("timeZone").map_or("", String::as_str).trim();
    let fallback_tz =
        (!raw_tz.is_empty() && is_valid_iana_time_zone(raw_tz)).then(|| raw_tz.to_owned());
    let desc = fields.get("description").map_or("", String::as_str).trim();
    let source = CalendarSourceMetadata {
        color: Some(color.to_owned()),
        description: (!desc.is_empty()).then(|| desc.to_owned()),
        time_zone: fallback_tz.clone(),
    };
    let items: Vec<CalendarItemInput> = rows
        .iter()
        .filter_map(|row| build_calendar_event_item(row, fallback_tz.as_deref()))
        .collect();
    normalize_document_calendar_projection(&items, Some(&source))
}
