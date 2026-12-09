//! Pure Gregorian ISO-8601 (`YYYY-MM-DD`) civil date arithmetic using Howard
//! Hinnant's civil calendar formulas (exact parity with UTC `Date` arithmetic).

/// Earliest supported ISO calendar date (`"0001-01-01"`).
pub const MIN_CALENDAR_ISO_DATE: &str = "0001-01-01";
/// Latest supported ISO calendar date (`"9999-12-31"`).
pub const MAX_CALENDAR_ISO_DATE: &str = "9999-12-31";

const fn is_leap_year(year: i32) -> bool {
    (year.rem_euclid(4) == 0 && year.rem_euclid(100) != 0) || year.rem_euclid(400) == 0
}

pub(crate) const fn days_in_month(year: i32, month: u32) -> u32 {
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

/// Parses a strict `YYYY-MM-DD` Gregorian date in `0001..=9999`.
/// Requires every non-dash byte to be an ASCII digit (rejects signs like `+`).
#[must_use]
pub fn parse_iso_ymd(iso: &str) -> Option<(i32, u32, u32)> {
    let bytes = iso.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(idx, byte)| idx == 4 || idx == 7 || byte.is_ascii_digit())
    {
        return None;
    }
    let year: i32 = iso.get(0..4)?.parse().ok()?;
    let month: u32 = iso.get(5..7)?.parse().ok()?;
    let day: u32 = iso.get(8..10)?.parse().ok()?;
    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day == 0 || day > max_day {
        return None;
    }
    Some((year, month, day))
}

/// Validates whether `iso` is a strict Gregorian `YYYY-MM-DD` date.
#[must_use]
pub fn is_valid_iso_calendar_date(iso: &str) -> bool {
    parse_iso_ymd(iso).is_some()
}

/// Converts Gregorian `(year, month, day)` into days since Unix epoch
/// `1970-01-01` using Howard Hinnant's civil calendar formula.
#[must_use]
pub fn ymd_to_unix_days(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Converts days since Unix epoch `1970-01-01` into Gregorian `(year, month, day)`.
///
/// Inputs outside the `i32` Gregorian year range are clamped rather than
/// overflowing `i64` intermediate arithmetic or truncating the output year.
#[must_use]
pub const fn unix_days_to_ymd(days: i64) -> (i32, u32, u32) {
    // Covers years roughly -2,147,478,000 through +2,147,478,000 while keeping
    // all intermediate `i64` shifts (`+ 719_468`, `- 146_096`) and the output
    // `i32` year strictly overflow-free.
    const MIN_SAFE_UNIX_DAYS: i64 = -784_352_000_000;
    const MAX_SAFE_UNIX_DAYS: i64 = 784_350_000_000;
    let clamped = if days < MIN_SAFE_UNIX_DAYS {
        MIN_SAFE_UNIX_DAYS
    } else if days > MAX_SAFE_UNIX_DAYS {
        MAX_SAFE_UNIX_DAYS
    } else {
        days
    };
    let z = clamped + 719_468;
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

/// Formats `(year, month, day)` as `YYYY-MM-DD`.
#[must_use]
pub fn format_ymd_iso(year: i32, month: u32, day: u32) -> String {
    if year < 0 {
        format!("-{:04}-{month:02}-{day:02}", year.unsigned_abs())
    } else {
        format!("{year:04}-{month:02}-{day:02}")
    }
}

/// Adds `days` to `date_iso` using exact UTC civil-day arithmetic.
/// Returns `date_iso` unchanged if it is not a strict Gregorian `YYYY-MM-DD` date.
#[must_use]
pub fn add_days_iso(date_iso: &str, days: i64) -> String {
    let Some((y, m, d)) = parse_iso_ymd(date_iso) else {
        return date_iso.to_owned();
    };
    let (ny, nm, nd) = unix_days_to_ymd(ymd_to_unix_days(y, m, d).saturating_add(days));
    format_ymd_iso(ny, nm, nd)
}

/// Exact whole-day difference `end_iso - start_iso`.
#[must_use]
pub fn diff_days_iso(start_iso: &str, end_iso: &str) -> i64 {
    let (Some((sy, sm, sd)), Some((ey, em, ed))) =
        (parse_iso_ymd(start_iso), parse_iso_ymd(end_iso))
    else {
        return 0;
    };
    ymd_to_unix_days(ey, em, ed) - ymd_to_unix_days(sy, sm, sd)
}

/// Day of week in UTC: `0` = Sunday .. `6` = Saturday.
#[must_use]
pub fn weekday_utc(date_iso: &str) -> u32 {
    let Some((y, m, d)) = parse_iso_ymd(date_iso) else {
        return 0;
    };
    let dow = (ymd_to_unix_days(y, m, d) + 4).rem_euclid(7);
    u32::try_from(dow).unwrap_or(0)
}

/// Adds `months` to `anchor_iso` preserving the anchor day clamped to the target
/// month's length (e.g. Jan 31 + 1m -> Feb 28/29, Jan 31 + 2m -> Mar 31).
/// Returns `anchor_iso` unchanged if it is not a strict Gregorian `YYYY-MM-DD` date.
#[must_use]
pub fn add_months_anchored_iso(anchor_iso: &str, months: i64) -> String {
    let Some((anchor_year, anchor_month, anchor_day)) = parse_iso_ymd(anchor_iso) else {
        return anchor_iso.to_owned();
    };
    let total_months = i64::from(anchor_year)
        .saturating_mul(12)
        .saturating_add(i64::from(anchor_month) - 1)
        .saturating_add(months);
    let target_year_i64 = total_months.div_euclid(12);
    let target_month_zero = total_months.rem_euclid(12);
    let target_year = i32::try_from(target_year_i64).unwrap_or(9999);
    let target_month = u32::try_from(target_month_zero + 1).unwrap_or(1);
    let clamped_day = anchor_day.min(days_in_month(target_year, target_month));
    format_ymd_iso(target_year, target_month, clamped_day)
}

/// Start of week (`week_starts_on`: `0` = Sunday, `1` = Monday).
#[must_use]
pub fn start_of_week_iso(date_iso: &str, week_starts_on: u32) -> String {
    let start_day = u32::from(week_starts_on == 1);
    let weekday = weekday_utc(date_iso);
    let delta = (weekday + 7 - start_day) % 7;
    add_days_iso(date_iso, -i64::from(delta))
}

/// End of week (`start_of_week_iso + 6 days`).
#[must_use]
pub fn end_of_week_iso(date_iso: &str, week_starts_on: u32) -> String {
    add_days_iso(&start_of_week_iso(date_iso, week_starts_on), 6)
}
