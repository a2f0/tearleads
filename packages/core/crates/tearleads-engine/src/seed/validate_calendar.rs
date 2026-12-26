//! Continuity calendar schema validator matching `validateSeedCalendars.ts`.

use tearleads_client::persistence::calendar::is_valid_calendar_clock_time;
use tearleads_client::projectors::{RawFieldValue, project_document_state};
use tearleads_core::canonical::StringSet;

use super::ordered_json::OrderedJson;
use super::validate::is_non_empty_string;

const VALID_CALENDAR_COLORS: &[&str] = &[
    "blue", "green", "amber", "red", "purple", "teal", "pink", "slate",
];

const VALID_CALENDAR_REPEATS: &[&str] = &["daily", "weekdays", "weekly", "monthly", "yearly"];

fn valid_month_offset(val: Option<&OrderedJson>) -> bool {
    match val {
        None => true,
        Some(v) => v.as_exact_i64().is_some_and(|n| (-12..=12).contains(&n)),
    }
}

fn valid_date_spec(val: Option<&OrderedJson>) -> bool {
    let Some(spec) = val else {
        return false;
    };
    if spec.as_object().is_none() {
        return false;
    }
    match spec.get("kind").and_then(OrderedJson::as_str) {
        Some("offsetDays") => spec
            .get("days")
            .and_then(OrderedJson::as_exact_i64)
            .is_some_and(|d| (-365..=365).contains(&d)),
        Some("monthDay") => {
            spec.get("day")
                .and_then(OrderedJson::as_exact_i64)
                .is_some_and(|d| (1..=28).contains(&d))
                && valid_month_offset(spec.get("monthOffset"))
        }
        Some("firstWeekdayOfMonth") => {
            spec.get("weekday")
                .and_then(OrderedJson::as_exact_i64)
                .is_some_and(|w| (0..=6).contains(&w))
                && valid_month_offset(spec.get("monthOffset"))
        }
        _ => false,
    }
}

fn valid_event_timing(event: &OrderedJson, duration_days: i64) -> bool {
    let raw_all_day = match event.get("allDay") {
        None => None,
        Some(v) => match v.as_bool() {
            Some(b) => Some(b),
            None => return false,
        },
    };
    let start_time = event.get("startTime");
    let end_time = event.get("endTime");
    let all_day = raw_all_day.unwrap_or_else(|| start_time.is_none());
    if all_day {
        return start_time.is_none() && end_time.is_none();
    }
    let Some(st) = start_time.and_then(OrderedJson::as_str) else {
        return false;
    };
    if !is_valid_calendar_clock_time(st) {
        return false;
    }
    if let Some(et_val) = end_time {
        let Some(et) = et_val.as_str() else {
            return false;
        };
        if !is_valid_calendar_clock_time(et) {
            return false;
        }
        if duration_days == 0 && et < st {
            return false;
        }
    }
    true
}

fn valid_event_repeat(event: &OrderedJson) -> bool {
    let repeat = event.get("repeat");
    if let Some(rep_val) = repeat {
        let Some(rep) = rep_val.as_str() else {
            return false;
        };
        if rep.is_empty() || !VALID_CALENDAR_REPEATS.contains(&rep) {
            return false;
        }
    }
    if let Some(iv) = event.get("repeatInterval")
        && (repeat.is_none() || !iv.as_exact_i64().is_some_and(|n| (1..=999).contains(&n)))
    {
        return false;
    }
    if let Some(ex_val) = event.get("exdates") {
        let Some(arr) = ex_val.as_array() else {
            return false;
        };
        if repeat.is_none() || arr.is_empty() || !arr.iter().all(|v| valid_date_spec(Some(v))) {
            return false;
        }
    }
    if let Some(until) = event.get("repeatUntil")
        && (repeat.is_none() || !valid_date_spec(Some(until)))
    {
        return false;
    }
    true
}

fn valid_calendar_event(val: &OrderedJson) -> bool {
    if val.as_object().is_none() {
        return false;
    }
    if !val.get("title").is_some_and(is_non_empty_string) || !valid_date_spec(val.get("start")) {
        return false;
    }
    let duration_days = match val.get("durationDays") {
        None => 0,
        Some(d) => match d.as_exact_i64() {
            Some(n) if (0..=31).contains(&n) => n,
            _ => return false,
        },
    };
    if val.get("location").is_some_and(|v| v.as_str().is_none())
        || val.get("notes").is_some_and(|v| v.as_str().is_none())
    {
        return false;
    }
    valid_event_timing(val, duration_days) && valid_event_repeat(val)
}

pub(super) fn valid_seed_calendars(calendars: Option<&OrderedJson>, authors: &StringSet) -> bool {
    let Some(val) = calendars else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen_names = StringSet::new();
    for calendar in arr {
        if calendar.as_object().is_none() {
            return false;
        }
        let Some(name) = calendar.get("name").and_then(OrderedJson::as_str) else {
            return false;
        };
        if name.is_empty() || !seen_names.insert_str(name) {
            return false;
        }
        if calendar
            .get("description")
            .is_some_and(|v| v.as_str().is_none())
        {
            return false;
        }
        let color_ok = calendar
            .get("color")
            .and_then(OrderedJson::as_str)
            .is_some_and(|c| VALID_CALENDAR_COLORS.contains(&c));
        let tz_ok = calendar
            .get("timeZone")
            .and_then(OrderedJson::as_str)
            .is_some_and(is_valid_iana_time_zone_compat);
        let events_ok = calendar
            .get("events")
            .and_then(OrderedJson::as_array)
            .is_some_and(|evs| !evs.is_empty() && evs.iter().all(valid_calendar_event));
        let additions_ok = match calendar.get("additions") {
            None => true,
            Some(adds_val) => adds_val.as_array().is_some_and(|adds| {
                adds.iter().all(|add| {
                    let author_ok = add
                        .get("author")
                        .and_then(OrderedJson::as_str)
                        .is_some_and(|a| authors.contains(a));
                    let add_events_ok = add
                        .get("events")
                        .and_then(OrderedJson::as_array)
                        .is_some_and(|evs| !evs.is_empty() && evs.iter().all(valid_calendar_event));
                    author_ok && add_events_ok
                })
            }),
        };
        if !color_ok || !tz_ok || !events_ok || !additions_ok {
            return false;
        }
    }
    true
}

fn is_valid_iana_time_zone_compat(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.is_ascii() {
        return false;
    }
    let mut fields = tearleads_core::canonical::StringMap::new();
    let _ = fields.insert(
        "calendarName".to_owned(),
        RawFieldValue::String("Check".to_owned()),
    );
    let _ = fields.insert("color".to_owned(), RawFieldValue::String("blue".to_owned()));
    let _ = fields.insert(
        "timeZone".to_owned(),
        RawFieldValue::String(trimmed.to_owned()),
    );
    project_document_state("calendar", "", &fields, &[])
        .field_validation_issues
        .is_empty()
}
