//! Reading the text of a JSON number as a double.
//!
//! The reader must round to the nearest double, ties to even, as ECMAScript
//! reads a numeric literal. The standard library's does, and so does
//! `serde_json`'s with its feature `float_roundtrip`. Each brings its own
//! tables, so a build ships one of them: the engine links `serde_json` anyway
//! and takes that one. `tests/double.rs` holds the two against each other, and
//! names the one case in which they differ: an exponent of 655,360 or more that
//! as many zeros cancel out. No build hands such a text to canonical JSON, since
//! every text it reads was written by a JSON writer, which spells a number short.
//! `scripts/canonicalReaderCallers.test.ts` watches that this stays so.

/// The double nearest to `token`, a number as JSON spells it, or an infinity
/// if its magnitude is too large for a double.
#[cfg(any(test, feature = "serde-json"))]
pub(super) fn read_with_serde_json(token: &str) -> f64 {
    // In a well-formed number, its magnitude is all that can be refused.
    serde_json::from_str(token).unwrap_or(f64::INFINITY)
}

/// The double nearest to `token`, a number as JSON spells it, or an infinity
/// if its magnitude is too large for a double.
#[cfg(any(test, not(feature = "serde-json")))]
pub(super) fn read_with_std(token: &str) -> f64 {
    // A well-formed number is never refused.
    token.parse().unwrap_or(f64::INFINITY)
}

#[cfg(feature = "serde-json")]
pub(super) use self::read_with_serde_json as read_double;
#[cfg(not(feature = "serde-json"))]
pub(super) use self::read_with_std as read_double;
