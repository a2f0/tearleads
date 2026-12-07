//! Reading a JSON text as a canonical JSON value.

use std::borrow::Cow;

use super::value::{CanonicalJson, CanonicalNumber, CanonicalObject};
use crate::verification::KeyingVerificationError;

/// The deepest nesting of arrays and objects a canonical JSON value may have.
///
/// A scalar is at depth 0 and each enclosing array or object adds one. Signed
/// artifacts nest fewer than twenty levels; the bound keeps the reader's
/// recursion, and that of everything that later walks the value, far from the
/// stack limit whatever input arrives.
pub const MAX_CANONICAL_JSON_DEPTH: usize = 128;

/// Room a non-empty array or object starts with, so that a container of the
/// usual size is allocated once.
const CONTAINER_CAPACITY: usize = 8;

type Refused<T> = Result<T, KeyingVerificationError>;

/// The double an integer of at most fifteen decimal digits is, which is the
/// integer itself: every one is below `2^53`. This is what `str::parse` gives
/// for the same digits, without its general decimal reader; that most numbers
/// in a signed artifact are such integers is why it is here.
fn small_integer(digits: &str, negative: bool) -> Option<f64> {
    if digits.len() > 15 {
        return None;
    }
    let magnitude = digits
        .bytes()
        .fold(0_u64, |sum, digit| sum * 10 + u64::from(digit - b'0'));
    // Both halves are below 2^32 and are exact doubles, as is their sum.
    let high = u32::try_from(magnitude / 1_000_000_000).ok()?;
    let low = u32::try_from(magnitude % 1_000_000_000).ok()?;
    let value = f64::from(high) * 1e9 + f64::from(low);
    Some(if negative { -value } else { value })
}

struct Reader<'a> {
    text: &'a str,
    position: usize,
    /// How many more values may be read.
    values_left: usize,
}

impl<'a> Reader<'a> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.position).copied()
    }

    fn malformed<T>(&self) -> Refused<T> {
        Err(KeyingVerificationError::invalid_shape(format!(
            "canonical JSON is malformed at byte {}",
            self.position
        )))
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.position += 1;
        }
    }

    /// Consumes `byte` if it is next.
    fn eat(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        if found {
            self.position += 1;
        }
        found
    }

    fn eat_digits(&mut self) -> usize {
        let start = self.position;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.position += 1;
        }
        self.position - start
    }

    fn value(&mut self, depth: usize) -> Refused<CanonicalJson<'a>> {
        let Some(values_left) = self.values_left.checked_sub(1) else {
            return Err(KeyingVerificationError::invalid_shape(
                "canonical JSON holds more values than its reader allows",
            ));
        };
        self.values_left = values_left;
        match self.peek() {
            Some(b'{') => self.object(depth + 1),
            Some(b'[') => self.array(depth + 1),
            Some(b'"') => self.string().map(CanonicalJson::String),
            Some(b't') => self.literal("true", CanonicalJson::Bool(true)),
            Some(b'f') => self.literal("false", CanonicalJson::Bool(false)),
            Some(b'n') => self.literal("null", CanonicalJson::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => self.malformed(),
        }
    }

    fn literal(&mut self, word: &str, value: CanonicalJson<'a>) -> Refused<CanonicalJson<'a>> {
        let matches = self
            .text
            .as_bytes()
            .get(self.position..)
            .is_some_and(|rest| rest.starts_with(word.as_bytes()));
        if !matches {
            return self.malformed();
        }
        self.position += word.len();
        Ok(value)
    }

    fn enter(&mut self, depth: usize) -> Refused<()> {
        if depth > MAX_CANONICAL_JSON_DEPTH {
            return Err(KeyingVerificationError::invalid_shape(format!(
                "canonical JSON nests more than {MAX_CANONICAL_JSON_DEPTH} levels deep"
            )));
        }
        // The opening bracket or brace.
        self.position += 1;
        self.skip_whitespace();
        Ok(())
    }

    /// After an item: consumes `,` and returns `false`, or consumes `close`
    /// and returns `true`.
    fn item_end(&mut self, close: u8) -> Refused<bool> {
        self.skip_whitespace();
        if self.eat(close) {
            return Ok(true);
        }
        if !self.eat(b',') {
            return self.malformed();
        }
        self.skip_whitespace();
        Ok(false)
    }

    fn array(&mut self, depth: usize) -> Refused<CanonicalJson<'a>> {
        self.enter(depth)?;
        if self.eat(b']') {
            return Ok(CanonicalJson::Array(Vec::new()));
        }
        let mut items = Vec::with_capacity(CONTAINER_CAPACITY);
        loop {
            items.push(self.value(depth)?);
            if self.item_end(b']')? {
                return Ok(CanonicalJson::Array(items));
            }
        }
    }

    fn object(&mut self, depth: usize) -> Refused<CanonicalJson<'a>> {
        self.enter(depth)?;
        if self.eat(b'}') {
            return Ok(CanonicalJson::Object(CanonicalObject::default()));
        }
        let mut entries = Vec::with_capacity(CONTAINER_CAPACITY);
        loop {
            if self.peek() != Some(b'"') {
                return self.malformed();
            }
            let key = self.string()?;
            self.skip_whitespace();
            if !self.eat(b':') {
                return self.malformed();
            }
            self.skip_whitespace();
            entries.push((key, self.value(depth)?));
            if self.item_end(b'}')? {
                return CanonicalObject::from_entries(entries).map(CanonicalJson::Object);
            }
        }
    }

    fn number(&mut self) -> Refused<CanonicalJson<'a>> {
        let start = self.position;
        let negative = self.eat(b'-');
        let digits_start = self.position;
        // One zero, or digits that do not start with zero.
        if !self.eat(b'0') && self.eat_digits() == 0 {
            return self.malformed();
        }
        let digits_end = self.position;
        if self.eat(b'.') && self.eat_digits() == 0 {
            return self.malformed();
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.eat_digits() == 0 {
                return self.malformed();
            }
        }
        let integer = if self.position == digits_end {
            self.text
                .get(digits_start..digits_end)
                .and_then(|digits| small_integer(digits, negative))
        } else {
            None
        };
        // `str::parse` rounds to the nearest double, ties to even, as
        // ECMAScript reads a numeric literal; a magnitude too large reads as
        // infinity and is refused as not finite.
        let parsed = integer.or_else(|| {
            self.text
                .get(start..self.position)
                .and_then(|token| token.parse::<f64>().ok())
        });
        match parsed {
            Some(value) => CanonicalNumber::new(value).map(CanonicalJson::Number),
            None => self.malformed(),
        }
    }

    /// Reads the four hex digits of a `\u` escape as one UTF-16 code unit.
    fn code_unit(&mut self) -> Refused<u32> {
        let unit = self
            .text
            .as_bytes()
            .get(self.position..self.position + 4)
            .filter(|digits| digits.iter().all(u8::is_ascii_hexdigit))
            .and_then(|digits| core::str::from_utf8(digits).ok())
            .and_then(|digits| u32::from_str_radix(digits, 16).ok());
        match unit {
            Some(unit) => {
                self.position += 4;
                Ok(unit)
            }
            None => self.malformed(),
        }
    }

    /// Reads the character a `\u` escape names, pairing a high surrogate with
    /// the low surrogate escape that must follow it.
    fn escaped_character(&mut self) -> Refused<char> {
        let lone = || {
            Err(KeyingVerificationError::invalid_shape(
                "canonical JSON must be well-formed Unicode",
            ))
        };
        let unit = self.code_unit()?;
        let scalar = match unit {
            0xD800..=0xDBFF => {
                if !(self.eat(b'\\') && self.eat(b'u')) {
                    return lone();
                }
                let low = self.code_unit()?;
                if !(0xDC00..=0xDFFF).contains(&low) {
                    return lone();
                }
                0x1_0000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
            }
            _ => unit,
        };
        // Only a lone low surrogate is left that is not a scalar value.
        char::from_u32(scalar).map_or_else(lone, Ok)
    }

    fn escape(&mut self, out: &mut String) -> Refused<()> {
        let character = match self.peek() {
            Some(b'"') => '"',
            Some(b'\\') => '\\',
            Some(b'/') => '/',
            Some(b'b') => '\u{8}',
            Some(b'f') => '\u{c}',
            Some(b'n') => '\n',
            Some(b'r') => '\r',
            Some(b't') => '\t',
            Some(b'u') => {
                self.position += 1;
                out.push(self.escaped_character()?);
                return Ok(());
            }
            _ => return self.malformed(),
        };
        self.position += 1;
        out.push(character);
        Ok(())
    }

    /// Reads a string that starts at its opening quote. A string spelled
    /// without an escape is borrowed from the text.
    fn string(&mut self) -> Refused<Cow<'a, str>> {
        self.position += 1;
        let text = self.text;
        // The characters read so far, once the string has shown an escape.
        let mut unescaped: Option<String> = None;
        loop {
            let run_start = self.position;
            // The next byte that ends a run: a quote, a backslash, or a
            // control character. All three are ASCII, so the run ends on a
            // character boundary.
            let stop = text
                .as_bytes()
                .get(run_start..)
                .and_then(|rest| {
                    rest.iter()
                        .position(|&byte| matches!(byte, b'"' | b'\\' | 0x00..=0x1f))
                })
                .map(|offset| run_start + offset);
            let Some((run, byte)) = stop
                .and_then(|stop| Some((text.get(run_start..stop)?, *text.as_bytes().get(stop)?)))
            else {
                // The text ended inside the string.
                self.position = text.len();
                return self.malformed();
            };
            self.position = run_start + run.len();
            match byte {
                b'"' => {
                    self.position += 1;
                    return Ok(match unescaped {
                        None => Cow::Borrowed(run),
                        Some(mut owned) => {
                            owned.push_str(run);
                            Cow::Owned(owned)
                        }
                    });
                }
                b'\\' => {
                    self.position += 1;
                    let owned = unescaped.get_or_insert_with(String::new);
                    owned.push_str(run);
                    self.escape(owned)?;
                }
                // JSON forbids an unescaped control character in a string.
                _ => return self.malformed(),
            }
        }
    }
}

/// Reads `text` as one JSON value (RFC 8259) and returns it in canonical form.
///
/// Whitespace between tokens is accepted and dropped, any spelling of a number
/// or an escape is read for its value, and a `__proto__` key is an ordinary
/// key.
///
/// # Errors
///
/// Returns an `invalid_shape` refusal when `text` is not exactly one JSON
/// value (trailing input included), when an object repeats a key, when arrays
/// and objects nest more than [`MAX_CANONICAL_JSON_DEPTH`] deep, when a string
/// escapes a lone surrogate, or when a number reads as negative zero or as no
/// finite double.
pub fn parse_canonical_json(text: &str) -> Result<CanonicalJson<'_>, KeyingVerificationError> {
    parse_canonical_json_within(text, usize::MAX)
}

/// [`parse_canonical_json`] for a text that may hold at most `max_values`
/// values, each scalar, array, and object counted as one. A value costs more
/// memory to hold than a short one takes to spell, so a reader of untrusted
/// text bounds their number as well as the text's length.
///
/// # Errors
///
/// As [`parse_canonical_json`], and an `invalid_shape` refusal when `text`
/// holds more than `max_values` values, given before the next is built.
pub fn parse_canonical_json_within(
    text: &str,
    max_values: usize,
) -> Result<CanonicalJson<'_>, KeyingVerificationError> {
    let mut reader = Reader {
        text,
        position: 0,
        values_left: max_values,
    };
    reader.skip_whitespace();
    let value = reader.value(0)?;
    reader.skip_whitespace();
    if reader.position != text.len() {
        return Err(KeyingVerificationError::invalid_shape(format!(
            "canonical JSON has trailing input at byte {}",
            reader.position
        )));
    }
    Ok(value)
}

/// Rewrites the JSON value in `text` as canonical JSON.
///
/// # Errors
///
/// Returns the refusal [`parse_canonical_json`] gives for `text`.
pub fn canonicalize_json(text: &str) -> Result<String, KeyingVerificationError> {
    parse_canonical_json(text).map(|value| value.to_canonical_string())
}
