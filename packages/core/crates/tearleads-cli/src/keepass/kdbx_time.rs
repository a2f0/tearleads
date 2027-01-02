//! KDBX 3.1 (ISO-8601) and KDBX 4 (base64 LE `i64` seconds since `0001-01-01`)
//! timestamp conversions, signed Gregorian calendar math, and UUID validation.

use tearleads_core::dates::{days_in_month, unix_days_to_ymd, ymd_to_unix_days};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

/// Seconds between `0001-01-01T00:00:00Z` (KDBX 4 epoch) and `1970-01-01T00:00:00Z`.
const KDBX4_EPOCH_OFFSET_SECS: i64 = 62_135_596_800;

/// Returns `true` iff `id` is canonical base64 of 16 bytes, not all-zero.
#[must_use]
pub(crate) fn is_valid_non_empty_keepass_uuid(id: &str) -> bool {
    let Some(bytes) = decode_canonical_base64(id) else {
        return false;
    };
    bytes.len() == 16 && bytes.iter().any(|&b| b != 0)
}

/// Parses a KDBX 3 (ISO-8601) or KDBX 4 (base64 LE `i64` seconds since `0001-01-01T00:00:00Z`)
/// timestamp into canonical UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.000Z`).
#[must_use]
pub(crate) fn parse_kdbx_timestamp(raw: &str, major_version: u16) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if major_version >= 4 && !trimmed.contains('-') {
        let bytes = decode_canonical_base64(trimmed)?;
        if bytes.len() != 8 {
            return None;
        }
        let kdbx_secs = i64::from_le_bytes([
            *bytes.first()?,
            *bytes.get(1)?,
            *bytes.get(2)?,
            *bytes.get(3)?,
            *bytes.get(4)?,
            *bytes.get(5)?,
            *bytes.get(6)?,
            *bytes.get(7)?,
        ]);
        let unix_secs = kdbx_secs.checked_sub(KDBX4_EPOCH_OFFSET_SECS)?;
        return Some(format_unix_secs_iso(unix_secs));
    }
    let unix_secs = parse_iso_to_unix_secs(trimmed)?;
    Some(format_unix_secs_iso(unix_secs))
}

/// Encodes Unix seconds as KDBX 4 base64 little-endian `i64` seconds since `0001-01-01T00:00:00Z`.
#[must_use]
pub(crate) fn encode_kdbx4_timestamp(unix_secs: i64) -> String {
    let kdbx_secs = unix_secs.saturating_add(KDBX4_EPOCH_OFFSET_SECS);
    encode_canonical_base64(&kdbx_secs.to_le_bytes())
}

/// Parses an ISO-8601 UTC/offset timestamp into signed Unix seconds.
#[must_use]
pub(crate) fn parse_iso_to_unix_secs(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let (date_part, time_and_tz) = trimmed.split_once('T')?;
    let (year, month, day) = parse_iso_date_parts(date_part)?;
    let (time_part, tz_offset_secs) = split_time_and_tz(time_and_tz)?;
    let (hms_part, _frac) = match time_part.split_once('.') {
        Some((hms, f)) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => (hms, Some(f)),
        Some(_) => return None,
        None => (time_part, None),
    };
    let mut parts = hms_part.split(':');
    let hour: i64 = parts.next()?.parse().ok()?;
    let minute: i64 = parts.next()?.parse().ok()?;
    let second: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    ymd_to_unix_days(year, month, day)
        .checked_mul(86_400)?
        .checked_add(hour * 3_600 + minute * 60 + second)?
        .checked_sub(tz_offset_secs)
}

fn parse_iso_date_parts(date: &str) -> Option<(i64, u32, u32)> {
    let (neg, rest) = if let Some(r) = date.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = date.strip_prefix('+') {
        (false, r)
    } else {
        (false, date)
    };
    let mut segs = rest.split('-');
    let y_str = segs.next()?;
    let m_str = segs.next()?;
    let d_str = segs.next()?;
    if segs.next().is_some()
        || y_str.len() < 4
        || m_str.len() != 2
        || d_str.len() != 2
        || !y_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
        || !d_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let abs_year: i64 = y_str.parse().ok()?;
    let year = if neg { -abs_year } else { abs_year };
    let month: u32 = m_str.parse().ok()?;
    let day: u32 = d_str.parse().ok()?;
    if !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    Some((year, month, day))
}

fn split_time_and_tz(s: &str) -> Option<(&str, i64)> {
    if let Some(t) = s.strip_suffix('Z').or_else(|| s.strip_suffix('z')) {
        return Some((t, 0));
    }
    let sign_pos = s.rfind(['+', '-'])?;
    let time_part = s.get(..sign_pos)?;
    let sign = if s.as_bytes().get(sign_pos) == Some(&b'+') {
        1_i64
    } else {
        -1_i64
    };
    let offset_str = s.get(sign_pos + 1..)?;
    let (hour_str, min_str) = offset_str.split_once(':')?;
    if hour_str.len() != 2 || min_str.len() != 2 {
        return None;
    }
    let off_hours: i64 = hour_str.parse().ok()?;
    let off_mins: i64 = min_str.parse().ok()?;
    if !(0..=23).contains(&off_hours) || !(0..=59).contains(&off_mins) {
        return None;
    }
    Some((time_part, sign * (off_hours * 3_600 + off_mins * 60)))
}

/// Formats signed Unix seconds as canonical UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.000Z`,
/// or `+YYYYYY-...` for years past 9999).
#[must_use]
pub(crate) fn format_unix_secs_iso(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let rem = unix_secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    let (year, month, day) = unix_days_to_ymd(days);
    if (0..=9999).contains(&year) {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
    } else if year > 9999 {
        format!("+{year:06}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
    } else {
        let abs = year.unsigned_abs();
        format!("-{abs:06}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
    }
}
