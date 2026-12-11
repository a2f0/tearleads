//! Format validators for structured Tearleads document fields (dates,
//! year-months, monetary amounts, currency codes, numeric readings, local
//! date-times, tracker measurements, and compact IANA time zones).

use crate::persistence::calendar::{is_valid_calendar_clock_time, is_valid_iso_calendar_date};

use super::helpers::{DocumentFieldValidationIssue, add_format_issue};

/// Compact newline-delimited list of all canonical IANA time zone identifiers
/// (verified 1-to-1 against `jiff-tzdb` in `tearleads-engine` parity tests).
pub const IANA_TIME_ZONES_TEXT: &str = include_str!("iana_time_zones.txt");

/// Strict `YYYY-MM-DD` calendar-date validator (untrimmed, leap-year aware).
#[must_use]
pub fn is_valid_date_only(value: &str) -> bool {
    is_valid_iso_calendar_date(value)
}

/// Pushes a date-only validation issue when `value` is non-empty and invalid.
#[inline(never)]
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
#[inline(never)]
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
        2 if is_leap => "29",
        2 => "28",
        4 | 6 | 9 | 11 => "30",
        _ => "31",
    };
    let mut out = String::with_capacity(10);
    out.push_str(trimmed);
    out.push('-');
    out.push_str(day);
    Some(out)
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

/// Validates a non-empty base-62 fractional order key not ending in `'0'`
/// (matching `todoOrder.ts::isValidOrderKey`).
#[must_use]
pub fn is_valid_order_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    let Some(&last) = bytes.last() else {
        return false;
    };
    if last == b'0' || !last.is_ascii_alphanumeric() {
        return false;
    }
    bytes.iter().all(u8::is_ascii_alphanumeric)
}

/// Validates a blood pressure measurement (integer `1..=400`, trimmed).
#[must_use]
pub fn is_valid_blood_pressure_measurement(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.bytes().all(|b| b.is_ascii_digit())
        && trimmed.parse::<u32>().is_ok_and(|n| (1..=400).contains(&n))
}

/// Validates a body weight measurement (`1.0..=1500.0` with up to 2 decimal places, trimmed).
#[must_use]
pub fn is_valid_weight_measurement(value: &str) -> bool {
    let trimmed = value.trim();
    let mut parts = trimmed.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    let frac = parts.next();
    if parts.next().is_some()
        || int_part.is_empty()
        || !int_part.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    if let Some(f) = frac
        && (!(1..=2).contains(&f.len()) || !f.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let sig = int_part.trim_start_matches('0');
    if sig.is_empty() || sig.len() > 4 {
        return false;
    }
    let Ok(whole) = sig.parse::<u32>() else {
        return false;
    };
    match whole.cmp(&1500) {
        std::cmp::Ordering::Less => true,
        std::cmp::Ordering::Equal => frac.is_none_or(|f| f.bytes().all(|b| b == b'0')),
        std::cmp::Ordering::Greater => false,
    }
}

/// Validates an IANA time zone identifier case-insensitively against the
/// prefix-packed IANA tzdb identifier table (covering canonical zones and
/// backward links such as `UTC`, `Japan`, `EST5EDT`, `Singapore`, and `Zulu`
/// while rejecting nonexistent zones such as `America/Nowhere`).
#[must_use]
pub fn is_valid_iana_time_zone(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.is_ascii() {
        return false;
    }
    let (want_prefix, want_leaf) = match trimmed.rsplit_once('/') {
        Some((prefix, leaf)) => (prefix, leaf),
        None => ("", trimmed),
    };
    IANA_TIME_ZONES_TEXT.lines().any(|line| {
        let (line_prefix, leaves) = match line.rsplit_once('/') {
            Some((prefix, rest)) => (prefix, rest),
            None => ("", line),
        };
        line_prefix.eq_ignore_ascii_case(want_prefix)
            && leaves
                .split(',')
                .any(|leaf| leaf.eq_ignore_ascii_case(want_leaf))
    })
}
