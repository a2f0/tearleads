//! Insertion-order-preserving JSON representation and serializer matching
//! JavaScript `JSON.parse` / `JSON.stringify` property order for deterministic
//! Continuity `seedTag` computation without extra crate dependencies.

use serde_json::Value;

use super::SeedError;

const MAX_JSON_DEPTH: usize = 128;

/// An insertion-ordered map of `String -> String` pairs preserving exact JSON
/// property order from `seed.json` while supporting convenient lookups.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OrderedFields(pub Vec<(String, String)>);

impl OrderedFields {
    /// Creates an empty ordered field list.
    #[must_use]
    pub const fn new() -> Self {
        Self(Vec::new())
    }

    /// Returns `true` when there are no fields.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Number of stored fields.
    #[must_use]
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Looks up the value for `key`.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    /// Inserts or updates `key` in place (preserving original insertion order on update).
    pub fn insert(&mut self, key: String, value: String) {
        if let Some((_, slot)) = self.0.iter_mut().find(|(k, _)| k == &key) {
            *slot = value;
        } else {
            self.0.push((key, value));
        }
    }

    /// Iterates over `(key, value)` references in insertion order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    /// Converts to a `StringMap<String>`.
    #[must_use]
    pub fn to_string_map(&self) -> tearleads_core::canonical::StringMap<String> {
        tearleads_core::canonical::StringMap::from_pairs(self.0.iter().cloned())
    }

    /// Converts into an [`OrderedJson::Object`].
    #[must_use]
    pub fn to_ordered_json(&self) -> OrderedJson {
        OrderedJson::Object(
            self.0
                .iter()
                .map(|(k, v)| (k.clone(), OrderedJson::String(v.clone())))
                .collect(),
        )
    }
}

/// JSON value preserving object key insertion order (unlike `serde_json::Value`
/// with default `BTreeMap` feature).
#[derive(Debug, Clone, PartialEq)]
pub enum OrderedJson {
    /// JSON `null`.
    Null,
    /// JSON boolean.
    Bool(bool),
    /// Signed 64-bit integer.
    Int(i64),
    /// Unsigned 64-bit integer (when exceeding `i64::MAX`).
    Uint(u64),
    /// Floating-point number.
    Float(f64),
    /// UTF-8 string.
    String(String),
    /// Ordered array.
    Array(Vec<Self>),
    /// Insertion-ordered object entries.
    Object(Vec<(String, Self)>),
}

impl OrderedJson {
    /// Parses `input` into an [`OrderedJson`] value after strict RFC 8259
    /// validation via `serde_json`.
    ///
    /// # Errors
    /// Returns [`SeedError::InvalidSpec`] if `input` is not valid JSON or exceeds
    /// nesting limits.
    pub fn parse(input: &str) -> Result<Self, SeedError> {
        let _: Value = serde_json::from_str(input)
            .map_err(|err| SeedError::InvalidSpec(format!("invalid JSON: {err}")))?;
        let mut cursor = JsonCursor {
            src: input,
            bytes: input.as_bytes(),
            pos: 0,
        };
        let value = cursor.parse_value(0)?;
        cursor.skip_ws();
        if cursor.pos != cursor.bytes.len() {
            return Err(SeedError::InvalidSpec("trailing tokens in JSON".to_owned()));
        }
        Ok(value)
    }

    /// Returns object entries when `self` is [`OrderedJson::Object`].
    #[must_use]
    pub fn as_object(&self) -> Option<&[(String, Self)]> {
        match self {
            Self::Object(entries) => Some(entries.as_slice()),
            _ => None,
        }
    }

    /// Returns array elements when `self` is [`OrderedJson::Array`].
    #[must_use]
    pub fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    /// Returns string slice when `self` is [`OrderedJson::String`].
    #[must_use]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    /// Returns boolean when `self` is [`OrderedJson::Bool`].
    #[must_use]
    pub const fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// Returns an exact integer (`i64`) if `self` is an integer JSON number
    /// (including integral floats like `8.0` rejected only if non-integral,
    /// matching JS `Number.isInteger`).
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn as_exact_i64(&self) -> Option<i64> {
        match *self {
            Self::Int(n) => Some(n),
            Self::Uint(n) => i64::try_from(n).ok(),
            Self::Float(f)
                if f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 =>
            {
                Some(f as i64)
            }
            _ => None,
        }
    }

    /// Looks up a field in an object by name.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&Self> {
        self.as_object()?
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    /// Serializes `self` as compact JSON preserving exact object key order,
    /// matching JavaScript `JSON.stringify` for strings, booleans, nulls,
    /// JS safe integers (`|n| <= 2^53 - 1`), and finite numbers.
    #[must_use]
    pub fn to_json_string(&self) -> String {
        let mut out = String::new();
        self.write_json(&mut out);
        out
    }

    fn write_json(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(true) => out.push_str("true"),
            Self::Bool(false) => out.push_str("false"),
            Self::Int(n) => out.push_str(&n.to_string()),
            Self::Uint(n) => out.push_str(&n.to_string()),
            Self::Float(f) => format_js_float(*f, out),
            Self::String(s) => {
                if let Ok(encoded) = serde_json::to_string(s) {
                    out.push_str(&encoded);
                } else {
                    out.push_str("\"\"");
                }
            }
            Self::Array(items) => {
                out.push('[');
                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        out.push(',');
                    }
                    item.write_json(out);
                }
                out.push(']');
            }
            Self::Object(entries) => {
                out.push('{');
                for (idx, (key, val)) in entries.iter().enumerate() {
                    if idx > 0 {
                        out.push(',');
                    }
                    if let Ok(encoded_key) = serde_json::to_string(key) {
                        out.push_str(&encoded_key);
                    }
                    out.push(':');
                    val.write_json(out);
                }
                out.push('}');
            }
        }
    }
}

struct JsonCursor<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl JsonCursor<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<OrderedJson, SeedError> {
        if depth > MAX_JSON_DEPTH {
            return Err(SeedError::InvalidSpec("JSON nesting too deep".to_owned()));
        }
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(depth + 1),
            Some(b'[') => self.parse_array(depth + 1),
            Some(b'"') => Ok(OrderedJson::String(self.parse_string()?)),
            Some(b't') => self.parse_literal(b"true", OrderedJson::Bool(true)),
            Some(b'f') => self.parse_literal(b"false", OrderedJson::Bool(false)),
            Some(b'n') => self.parse_literal(b"null", OrderedJson::Null),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            _ => Err(SeedError::InvalidSpec("unexpected JSON token".to_owned())),
        }
    }

    fn parse_literal(
        &mut self,
        expected: &[u8],
        val: OrderedJson,
    ) -> Result<OrderedJson, SeedError> {
        let end = self.pos.saturating_add(expected.len());
        if self.bytes.get(self.pos..end) == Some(expected) {
            self.pos = end;
            Ok(val)
        } else {
            Err(SeedError::InvalidSpec("invalid JSON literal".to_owned()))
        }
    }

    fn parse_string(&mut self) -> Result<String, SeedError> {
        let start = self.pos;
        if self.peek() != Some(b'"') {
            return Err(SeedError::InvalidSpec("expected JSON string".to_owned()));
        }
        self.pos += 1;
        let mut escaped = false;
        while let Some(b) = self.peek() {
            self.pos += 1;
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                let raw = self.src.get(start..self.pos).ok_or_else(|| {
                    SeedError::InvalidSpec("invalid UTF-8 string slice".to_owned())
                })?;
                return serde_json::from_str::<String>(raw)
                    .map_err(|err| SeedError::InvalidSpec(format!("invalid JSON string: {err}")));
            }
        }
        Err(SeedError::InvalidSpec(
            "unterminated JSON string".to_owned(),
        ))
    }

    fn parse_number(&mut self) -> Result<OrderedJson, SeedError> {
        let start = self.pos;
        while let Some(b) = self.peek() {
            if matches!(b, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let raw = self
            .src
            .get(start..self.pos)
            .ok_or_else(|| SeedError::InvalidSpec("invalid number slice".to_owned()))?;
        let num: serde_json::Number = serde_json::from_str(raw)
            .map_err(|err| SeedError::InvalidSpec(format!("invalid JSON number: {err}")))?;
        if let Some(i) = num.as_i64() {
            Ok(OrderedJson::Int(i))
        } else if let Some(u) = num.as_u64() {
            Ok(OrderedJson::Uint(u))
        } else if let Some(f) = num.as_f64() {
            Ok(OrderedJson::Float(f))
        } else {
            Err(SeedError::InvalidSpec("unsupported JSON number".to_owned()))
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<OrderedJson, SeedError> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(OrderedJson::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(OrderedJson::Array(items));
                }
                _ => {
                    return Err(SeedError::InvalidSpec(
                        "expected ',' or ']' in array".to_owned(),
                    ));
                }
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<OrderedJson, SeedError> {
        self.pos += 1;
        let mut entries: Vec<(String, OrderedJson)> = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(OrderedJson::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(SeedError::InvalidSpec("expected ':' in object".to_owned()));
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            if let Some((_, slot)) = entries.iter_mut().find(|(k, _)| k == &key) {
                *slot = val;
            } else {
                entries.push((key, val));
            }
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(OrderedJson::Object(entries));
                }
                _ => {
                    return Err(SeedError::InvalidSpec(
                        "expected ',' or '}' in object".to_owned(),
                    ));
                }
            }
        }
    }
}

fn format_js_float(f: f64, out: &mut String) {
    if !f.is_finite() {
        out.push_str("null");
    } else if f == 0.0 {
        out.push('0');
    } else if let Ok(s) = serde_json::to_string(&f) {
        if let Some((mantissa, exp)) = s.split_once('e') {
            format_js_scientific(mantissa, exp, &s, out);
        } else {
            out.push_str(s.strip_suffix(".0").unwrap_or(&s));
        }
    } else {
        out.push_str("null");
    }
}

fn format_js_scientific(mantissa: &str, exp: &str, raw: &str, out: &mut String) {
    let Ok(e) = exp.parse::<i32>() else {
        out.push_str(raw);
        return;
    };
    let (sign, mag) = mantissa
        .strip_prefix('-')
        .map_or(("", mantissa), |rest| ("-", rest));
    if (-6..=-1).contains(&e) {
        let digits: String = mag.chars().filter(|&c| c != '.').collect();
        let leading_zeros = usize::try_from(-e - 1).unwrap_or(0);
        out.push_str(sign);
        out.push_str("0.");
        for _ in 0..leading_zeros {
            out.push('0');
        }
        out.push_str(&digits);
    } else if (0..=20).contains(&e) {
        let digits: String = mag.chars().filter(|&c| c != '.').collect();
        let int_digits = usize::try_from(e + 1).unwrap_or(0);
        out.push_str(sign);
        if int_digits >= digits.len() {
            out.push_str(&digits);
            for _ in 0..(int_digits - digits.len()) {
                out.push('0');
            }
        } else if let (Some(head), Some(tail)) =
            (digits.get(..int_digits), digits.get(int_digits..))
        {
            out.push_str(head);
            out.push('.');
            out.push_str(tail);
        }
    } else {
        let clean_mantissa = mantissa.strip_suffix(".0").unwrap_or(mantissa);
        out.push_str(clean_mantissa);
        if exp.starts_with(['+', '-']) {
            out.push('e');
            out.push_str(exp);
        } else {
            out.push_str("e+");
            out.push_str(exp);
        }
    }
}
