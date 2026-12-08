//! Canonical JSON serialization.

use core::fmt::Write as _;

use super::value::CanonicalJson;

/// Appends `value` quoted as ECMAScript `JSON.stringify` quotes a well-formed
/// string: `"` and `\` escaped, the five short control escapes, every other
/// character below `U+0020` as `\u00xx` in lowercase hex, and everything else
/// as itself, including `/`, `U+007F`, `U+2028`, and `U+2029`.
pub(super) fn write_string(out: &mut String, value: &str) {
    out.push('"');
    let mut rest = value;
    // Every escaped byte is ASCII, so each split falls on a character boundary.
    while let Some((run, escaped, tail)) = rest
        .bytes()
        .position(|byte| matches!(byte, b'"' | b'\\' | 0x00..=0x1f))
        .and_then(|index| {
            let (run, tail) = rest.split_at_checked(index)?;
            Some((run, tail.bytes().next()?, tail.get(1..)?))
        })
    {
        out.push_str(run);
        match escaped {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x0c => out.push_str("\\f"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            control => {
                out.push_str("\\u00");
                for nibble in [control >> 4, control & 0x0f] {
                    out.push(char::from_digit(u32::from(nibble), 16).unwrap_or('0'));
                }
            }
        }
        rest = tail;
    }
    out.push_str(rest);
    out.push('"');
}

/// The magnitude of `value` when it is an integer below `2^53`, read from the
/// bits of the double: a double is its 53-bit significand times a power of
/// two, so it is such an integer exactly when shifting the significand right
/// by the exponent's distance from 52 loses no bit.
fn integer_magnitude(value: f64) -> Option<u64> {
    const SIGNIFICAND_BITS: u64 = 52;
    const EXPONENT_OF_ONE: u64 = 1023;
    let bits = value.to_bits() & (u64::MAX >> 1);
    if bits == 0 {
        return Some(0);
    }
    let exponent = bits >> SIGNIFICAND_BITS;
    // A larger exponent is a double of 2^53 or more; exponent zero is a
    // subnormal; a shift past the significand is a magnitude below one.
    let shift = (EXPONENT_OF_ONE + SIGNIFICAND_BITS).checked_sub(exponent)?;
    if exponent == 0 || shift > SIGNIFICAND_BITS {
        return None;
    }
    let significand = (bits & ((1 << SIGNIFICAND_BITS) - 1)) | (1 << SIGNIFICAND_BITS);
    (significand & ((1 << shift) - 1) == 0).then_some(significand >> shift)
}

/// Appends `value` as ECMAScript `Number::toString` spells it: the shortest
/// digits that read back as the same double, in plain notation from `1e-6` up
/// to but not including `1e21` and with an exponent outside that range.
fn write_number(out: &mut String, value: f64) {
    // An integer below 2^53 is its own digits. Most numbers in a signed
    // artifact are, and this spares them the general shortest-digits search.
    if let Some(magnitude) = integer_magnitude(value) {
        if value < 0.0 {
            out.push('-');
        }
        // Writing to a `String` does not fail.
        let _ = write!(out, "{magnitude}");
        return;
    }
    out.push_str(ryu_js::Buffer::new().format_finite(value));
}

/// Formats any IEEE-754 `f64` using ECMAScript `Number::toString` spelling
/// without pulling in Rust's `core::num::imp::flt2dec` tables on `wasm32`.
#[must_use]
pub fn format_js_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value.is_infinite() {
        return if value.is_sign_negative() {
            "-Infinity".to_owned()
        } else {
            "Infinity".to_owned()
        };
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let mut out = String::new();
    write_number(&mut out, value);
    out
}

impl CanonicalJson<'_> {
    /// Appends this value's canonical JSON to `out`.
    ///
    /// Object keys come in UTF-16 code unit order, strings and numbers are
    /// spelled as ECMAScript `JSON.stringify` spells them (numbers by
    /// `Number::toString`), and there is no whitespace.
    pub fn write_canonical(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(true) => out.push_str("true"),
            Self::Bool(false) => out.push_str("false"),
            Self::Number(number) => write_number(out, number.get()),
            Self::String(text) => write_string(out, text),
            Self::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write_canonical(out);
                }
                out.push(']');
            }
            Self::Object(object) => {
                out.push('{');
                for (index, (key, item)) in object.entries().iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    write_string(out, key);
                    out.push(':');
                    item.write_canonical(out);
                }
                out.push('}');
            }
        }
    }

    /// This value's canonical JSON.
    #[must_use]
    pub fn to_canonical_string(&self) -> String {
        let mut out = String::with_capacity(self.canonical_len_hint());
        self.write_canonical(&mut out);
        out
    }

    /// About how many bytes this value's canonical JSON takes: exact but for
    /// escapes and for numbers, which are counted at a short length. Sizing
    /// the output with it writes a large value without regrowing the buffer,
    /// which matters most for the multi-megabyte strings a sealed keyring is.
    pub(super) fn canonical_len_hint(&self) -> usize {
        match self {
            Self::Null | Self::Bool(_) => 5,
            Self::Number(_) => 4,
            Self::String(text) => text.len().saturating_add(2),
            Self::Array(items) => items.iter().fold(2_usize, |sum, item| {
                sum.saturating_add(item.canonical_len_hint())
                    .saturating_add(1)
            }),
            Self::Object(object) => object.entries().iter().fold(2_usize, |sum, (key, item)| {
                sum.saturating_add(key.len())
                    .saturating_add(item.canonical_len_hint())
                    .saturating_add(4)
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::format_js_number;

    #[test]
    fn format_js_number_matches_ecmascript_spelling() {
        assert_eq!(format_js_number(f64::NAN), "NaN");
        assert_eq!(format_js_number(f64::INFINITY), "Infinity");
        assert_eq!(format_js_number(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(format_js_number(0.0), "0");
        assert_eq!(format_js_number(-0.0), "0");
        assert_eq!(format_js_number(42.0), "42");
        assert_eq!(format_js_number(-7.0), "-7");
        assert_eq!(format_js_number(1.5), "1.5");
        assert_eq!(format_js_number(-0.25), "-0.25");
    }
}
