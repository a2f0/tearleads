//! Signed timestamps.

use super::limits::{MAX_SIGNED_AT_YEAR, MIN_SIGNED_AT_YEAR};

/// The number at `range` of `text` if every byte there is a decimal digit.
fn digits(text: &[u8], range: core::ops::Range<usize>) -> Option<u32> {
    text.get(range)?.iter().try_fold(0_u32, |value, byte| {
        byte.is_ascii_digit()
            .then(|| value * 10 + u32::from(byte - b'0'))
    })
}

const fn days_in_month(year: u32, month: u32) -> u32 {
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Whether `text` is a signed timestamp: `YYYY-MM-DDTHH:mm:ss.sssZ`, naming a
/// moment that exists, dated from 1970 through 9999.
///
/// This is `isCanonicalSignedAt` of `@tearleads/validators`, which matches the
/// layout and then asks whether `new Date(text).toISOString()` gives the text
/// back. It does exactly when the date is one of the calendar and the time is
/// one of the clock: a day past its month's end, an hour of 24, or a second
/// of 60 either does not parse or comes back as another moment.
#[must_use]
pub fn is_canonical_signed_at(text: &str) -> bool {
    let bytes = text.as_bytes();
    let layout = bytes.len() == 24
        && [
            (4, b'-'),
            (7, b'-'),
            (10, b'T'),
            (13, b':'),
            (16, b':'),
            (19, b'.'),
            (23, b'Z'),
        ]
        .into_iter()
        .all(|(index, byte)| bytes.get(index) == Some(&byte));
    let fields = || {
        Some((
            digits(bytes, 0..4)?,
            digits(bytes, 5..7)?,
            digits(bytes, 8..10)?,
            digits(bytes, 11..13)?,
            digits(bytes, 14..16)?,
            digits(bytes, 17..19)?,
            digits(bytes, 20..23)?,
        ))
    };
    layout
        && fields().is_some_and(|(year, month, day, hour, minute, second, _)| {
            (MIN_SIGNED_AT_YEAR..=MAX_SIGNED_AT_YEAR).contains(&year)
                && (1..=12).contains(&month)
                && (1..=days_in_month(year, month)).contains(&day)
                && hour < 24
                && minute < 60
                && second < 60
        })
}
