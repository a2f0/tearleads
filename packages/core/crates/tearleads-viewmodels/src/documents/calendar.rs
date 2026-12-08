//! Pure Gregorian calendar recurrence expansion and representative occurrence
//! lookup (`packages/app/src/document-types/calendar/calendarRecurrence.ts`).

use std::collections::BTreeSet;

use super::iso_date::{
    MAX_CALENDAR_ISO_DATE, add_days_iso, add_months_anchored_iso, diff_days_iso,
    is_valid_iso_calendar_date, parse_iso_ymd, weekday_utc,
};

/// Upper cap on expanded occurrences returned for one series.
pub const MAX_OCCURRENCES_PER_ITEM: usize = 500;

/// Concrete expanded occurrence date span (`YYYY-MM-DD`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalendarOccurrenceSpan {
    /// Start date (`YYYY-MM-DD`).
    pub start_date: String,
    /// End date (`YYYY-MM-DD`).
    pub end_date: String,
}

/// Supported recurrence rules for calendar events.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CalendarRepeat {
    /// Every `interval` days.
    Daily,
    /// Every `interval` weekdays (Mon-Fri).
    Weekdays,
    /// Every `interval` weeks.
    Weekly,
    /// Every `interval` months anchored to the starting day of month.
    Monthly,
    /// Every `interval` years anchored to the starting day of month.
    Yearly,
}

impl CalendarRepeat {
    /// Parses a stored recurrence rule string (`""` returns `None`).
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "daily" => Some(Self::Daily),
            "weekdays" => Some(Self::Weekdays),
            "weekly" => Some(Self::Weekly),
            "monthly" => Some(Self::Monthly),
            "yearly" => Some(Self::Yearly),
            _ => None,
        }
    }
}

fn is_weekday_iso(date_iso: &str) -> bool {
    (1..=5).contains(&weekday_utc(date_iso))
}

fn advance_weekdays_iso(date_iso: &str, step_weekdays: i64) -> String {
    let full_weeks = step_weekdays / 5;
    let mut remaining = step_weekdays % 5;
    let mut current = if full_weeks > 0 {
        add_days_iso(date_iso, full_weeks.saturating_mul(7))
    } else {
        date_iso.to_owned()
    };
    while remaining > 0 {
        if !is_valid_iso_calendar_date(&current) {
            return current;
        }
        let next = add_days_iso(&current, 1);
        if !is_valid_iso_calendar_date(&next) {
            return next;
        }
        current = next;
        if is_weekday_iso(&current) {
            remaining -= 1;
        }
    }
    current
}

fn next_candidate_start(
    anchor_date: &str,
    repeat: CalendarRepeat,
    interval: i64,
    step_index: i64,
) -> String {
    match repeat {
        CalendarRepeat::Daily => add_days_iso(anchor_date, step_index.saturating_mul(interval)),
        CalendarRepeat::Weekly => add_days_iso(
            anchor_date,
            step_index.saturating_mul(interval).saturating_mul(7),
        ),
        CalendarRepeat::Monthly => {
            add_months_anchored_iso(anchor_date, step_index.saturating_mul(interval))
        }
        CalendarRepeat::Yearly => add_months_anchored_iso(
            anchor_date,
            step_index.saturating_mul(interval).saturating_mul(12),
        ),
        CalendarRepeat::Weekdays => {
            let mut first = anchor_date.to_owned();
            while is_valid_iso_calendar_date(&first) && !is_weekday_iso(&first) {
                first = add_days_iso(&first, 1);
            }
            advance_weekdays_iso(&first, step_index.saturating_mul(interval))
        }
    }
}

fn initial_step_index(
    anchor_date: &str,
    earliest_start: &str,
    repeat: CalendarRepeat,
    interval: i64,
) -> i64 {
    if earliest_start <= anchor_date {
        return 0;
    }
    let day_gap = diff_days_iso(anchor_date, earliest_start);
    match repeat {
        CalendarRepeat::Daily => ((day_gap / interval) - 1).max(0),
        CalendarRepeat::Weekly => ((day_gap / interval.saturating_mul(7)) - 1).max(0),
        CalendarRepeat::Weekdays => {
            let approx_weekdays = (day_gap.saturating_mul(5)) / 7;
            ((approx_weekdays / interval) - 2).max(0)
        }
        CalendarRepeat::Monthly => {
            let (Some((ay, am, _)), Some((ty, tm, _))) =
                (parse_iso_ymd(anchor_date), parse_iso_ymd(earliest_start))
            else {
                return 0;
            };
            let anchor_months = i64::from(ay) * 12 + i64::from(am) - 1;
            let target_months = i64::from(ty) * 12 + i64::from(tm) - 1;
            (((target_months - anchor_months) / interval) - 1).max(0)
        }
        CalendarRepeat::Yearly => {
            let (Some((ay, _, _)), Some((ty, _, _))) =
                (parse_iso_ymd(anchor_date), parse_iso_ymd(earliest_start))
            else {
                return 0;
            };
            (((i64::from(ty) - i64::from(ay)) / interval) - 1).max(0)
        }
    }
}

fn clamped_interval(repeat_interval: f64) -> i64 {
    if !repeat_interval.is_finite() || repeat_interval < 1.0 {
        return 1;
    }
    #[allow(clippy::cast_possible_truncation)]
    let floored = repeat_interval.floor().min(1_000_000.0) as i64;
    floored.max(1)
}

fn clamped_occ_end(occ_start: &str, duration_days: i64) -> String {
    if duration_days <= 0 {
        return occ_start.to_owned();
    }
    let raw = add_days_iso(occ_start, duration_days);
    if raw.len() == 10 && !raw.starts_with('-') {
        raw
    } else {
        MAX_CALENDAR_ISO_DATE.to_owned()
    }
}

/// Input parameters for calendar recurrence expansion and representative lookup.
#[derive(Debug, Clone)]
pub struct CalendarSeriesInput<'a> {
    /// Start date (`YYYY-MM-DD`).
    pub start_date: &'a str,
    /// End date (`YYYY-MM-DD`).
    pub end_date: &'a str,
    /// Recurrence rule (`""` | `"daily"` | `"weekdays"` | `"weekly"` | `"monthly"` | `"yearly"`).
    pub repeat: &'a str,
    /// Positive recurrence interval.
    pub repeat_interval: f64,
    /// Optional inclusive end date (`YYYY-MM-DD`).
    pub repeat_until: Option<&'a str>,
    /// Excluded occurrence start dates.
    pub exdates: &'a [String],
}

/// Expands a calendar item across `[range_start, range_end]` (inclusive).
#[must_use]
pub fn expand_calendar_occurrences(
    item: &CalendarSeriesInput<'_>,
    range_start: &str,
    range_end: &str,
    limit: Option<usize>,
) -> Vec<CalendarOccurrenceSpan> {
    if !is_valid_iso_calendar_date(item.start_date)
        || !is_valid_iso_calendar_date(range_start)
        || !is_valid_iso_calendar_date(range_end)
        || range_end < range_start
    {
        return Vec::new();
    }

    let end_date = if is_valid_iso_calendar_date(item.end_date) && item.end_date >= item.start_date
    {
        item.end_date
    } else {
        item.start_date
    };
    let duration_days = diff_days_iso(item.start_date, end_date).max(0);

    let Some(repeat) = CalendarRepeat::parse(item.repeat) else {
        if item.start_date > range_end || end_date < range_start {
            return Vec::new();
        }
        return vec![CalendarOccurrenceSpan {
            start_date: item.start_date.to_owned(),
            end_date: end_date.to_owned(),
        }];
    };

    let interval = clamped_interval(item.repeat_interval);
    let until_bound = match item.repeat_until {
        Some(until) if is_valid_iso_calendar_date(until) && until < range_end => until,
        _ => range_end,
    };
    if until_bound < item.start_date {
        return Vec::new();
    }

    let max_results = limit
        .unwrap_or(MAX_OCCURRENCES_PER_ITEM)
        .clamp(1, MAX_OCCURRENCES_PER_ITEM);
    let exdate_set: BTreeSet<&str> = item.exdates.iter().map(String::as_str).collect();
    let earliest_start = add_days_iso(range_start, -duration_days);
    let start_step = initial_step_index(item.start_date, &earliest_start, repeat, interval);
    let mut results = Vec::new();

    for step in (start_step..).take(MAX_OCCURRENCES_PER_ITEM * 4) {
        let occ_start = next_candidate_start(item.start_date, repeat, interval, step);
        if occ_start.len() != 10 || occ_start.starts_with('-') || occ_start.as_str() > until_bound {
            break;
        }
        let occ_end = clamped_occ_end(&occ_start, duration_days);
        if occ_end.as_str() < range_start || exdate_set.contains(occ_start.as_str()) {
            continue;
        }
        results.push(CalendarOccurrenceSpan {
            start_date: occ_start,
            end_date: occ_end,
        });
        if results.len() >= max_results {
            break;
        }
    }
    results
}

fn clamped_initial_step(
    anchor_date: &str,
    target_date: &str,
    repeat: CalendarRepeat,
    interval: i64,
) -> i64 {
    let mut step = initial_step_index(anchor_date, target_date, repeat, interval);
    while step > 0
        && next_candidate_start(anchor_date, repeat, interval, step).as_str() > target_date
    {
        step -= 1;
    }
    step
}

fn find_next_on_or_after(
    item: &CalendarSeriesInput<'_>,
    repeat: CalendarRepeat,
    interval: i64,
    duration_days: i64,
    exdates: &BTreeSet<&str>,
    repeat_until: Option<&str>,
    today_iso: &str,
) -> Option<String> {
    let earliest_start = if duration_days > 0 {
        add_days_iso(today_iso, -duration_days)
    } else {
        today_iso.to_owned()
    };
    if repeat_until.is_some_and(|until| until < earliest_start.as_str()) {
        return None;
    }
    let start_step = clamped_initial_step(item.start_date, &earliest_start, repeat, interval);
    for step in (start_step..).take(exdates.len() + 32) {
        let occ_start = next_candidate_start(item.start_date, repeat, interval, step);
        if !is_valid_iso_calendar_date(&occ_start) {
            return None;
        }
        if repeat_until.is_some_and(|until| occ_start.as_str() > until) {
            return None;
        }
        let occ_end = if duration_days > 0 {
            add_days_iso(&occ_start, duration_days)
        } else {
            occ_start.clone()
        };
        if occ_end.as_str() < today_iso {
            continue;
        }
        if !exdates.contains(occ_start.as_str()) {
            return Some(occ_start);
        }
    }
    None
}

fn find_last_on_or_before(
    start_date: &str,
    repeat: CalendarRepeat,
    interval: i64,
    exdates: &BTreeSet<&str>,
    upper_bound: &str,
) -> Option<String> {
    if upper_bound < start_date {
        return None;
    }
    let mut step = clamped_initial_step(start_date, upper_bound, repeat, interval);
    for _ in 0..32 {
        let candidate = next_candidate_start(start_date, repeat, interval, step + 1);
        if is_valid_iso_calendar_date(&candidate) && candidate.as_str() <= upper_bound {
            step += 1;
        } else {
            break;
        }
    }
    for cursor in (0..=step).rev() {
        let occ_start = next_candidate_start(start_date, repeat, interval, cursor);
        if is_valid_iso_calendar_date(&occ_start)
            && occ_start.as_str() <= upper_bound
            && !exdates.contains(occ_start.as_str())
        {
            return Some(occ_start);
        }
    }
    None
}

/// Resolves one representative occurrence relative to `today_iso`.
#[must_use]
pub fn resolve_representative_occurrence(
    item: &CalendarSeriesInput<'_>,
    today_iso: &str,
) -> CalendarOccurrenceSpan {
    let valid_start = is_valid_iso_calendar_date(item.start_date);
    let end_date = if valid_start
        && is_valid_iso_calendar_date(item.end_date)
        && item.end_date >= item.start_date
    {
        item.end_date
    } else {
        item.start_date
    };
    let duration_days = if valid_start {
        diff_days_iso(item.start_date, end_date).max(0)
    } else {
        0
    };
    let make_span = |occ_start: String| -> CalendarOccurrenceSpan {
        let occ_end = if duration_days > 0 {
            add_days_iso(&occ_start, duration_days)
        } else {
            occ_start.clone()
        };
        CalendarOccurrenceSpan {
            start_date: occ_start,
            end_date: occ_end,
        }
    };

    let Some(repeat) = CalendarRepeat::parse(item.repeat) else {
        return make_span(item.start_date.to_owned());
    };
    if !valid_start || !is_valid_iso_calendar_date(today_iso) {
        return make_span(item.start_date.to_owned());
    }

    let interval = clamped_interval(item.repeat_interval);
    let exdate_set: BTreeSet<&str> = item.exdates.iter().map(String::as_str).collect();
    let repeat_until = item
        .repeat_until
        .filter(|until| is_valid_iso_calendar_date(until));

    if let Some(upcoming) = find_next_on_or_after(
        item,
        repeat,
        interval,
        duration_days,
        &exdate_set,
        repeat_until,
        today_iso,
    ) {
        return make_span(upcoming);
    }

    let past_upper = match repeat_until {
        Some(until) if until < today_iso => until.to_owned(),
        _ => add_days_iso(today_iso, -1),
    };
    let chosen =
        find_last_on_or_before(item.start_date, repeat, interval, &exdate_set, &past_upper)
            .unwrap_or_else(|| item.start_date.to_owned());
    make_span(chosen)
}
