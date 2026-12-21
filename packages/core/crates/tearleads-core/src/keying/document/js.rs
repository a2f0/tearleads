//! How JavaScript compares the values a caller holds an artifact to.
//!
//! A TypeScript verifier compares what it normalized with what its caller
//! expects by `===`, and reads a flag by its truthiness. An expectation
//! crosses as the JavaScript value it was, and these read it the same way.

use core::cmp::Ordering;

use crate::canonical::StringSet;

use crate::keying::reader::SortKey;
use crate::keying::{JsArray, JsString, JsType, JsValue};

/// `left === right` for two numbers: no number equals `NaN`, and zero equals
/// its negative.
pub(super) fn same_number(left: f64, right: f64) -> bool {
    left.partial_cmp(&right) == Some(Ordering::Equal)
}

/// `value === text`.
pub(super) fn is_string(value: JsValue<'_>, text: JsString<'_>) -> bool {
    if let (Some(left), Some(right)) = (value.well_formed_str(), text.well_formed()) {
        return left == right;
    }
    value.as_string().is_some_and(|value| value == text)
}

/// `value === text` for a text that is well-formed because it is a `str`.
pub(super) fn is_str(value: JsValue<'_>, text: &str) -> bool {
    value.well_formed_str() == Some(text)
}

/// `left === right`. Two arrays or two objects are never the same one here:
/// each crossed as a value of its own.
pub(super) fn strictly_equal(left: JsValue<'_>, right: JsValue<'_>) -> bool {
    if left.is_string() || right.is_string() {
        return match (left.well_formed_str(), right.well_formed_str()) {
            (Some(left), Some(right)) => left == right,
            // A string with a lone surrogate is not one without, and is no
            // value of another type. Only two such strings are read to be
            // compared, by their code units.
            (None, None) => left
                .as_string()
                .zip(right.as_string())
                .is_some_and(|(left, right)| left == right),
            _ => false,
        };
    }
    match (left.classify(), right.classify()) {
        (JsType::Undefined, JsType::Undefined) | (JsType::Null, JsType::Null) => true,
        (JsType::Bool(left), JsType::Bool(right)) => left == right,
        (JsType::Number(left), JsType::Number(right)) => same_number(left, right),
        _ => false,
    }
}

/// Whether `value` is truthy, as `!value` reads it.
pub(super) fn is_truthy(value: JsValue<'_>) -> bool {
    match value.classify() {
        JsType::Undefined | JsType::Null => false,
        JsType::Bool(flag) => flag,
        JsType::Number(number) => !same_number(number, 0.0) && !number.is_nan(),
        JsType::String(text) => !text.is_empty(),
        JsType::Array(_) | JsType::Object(_) | JsType::NotJson => true,
    }
}

/// The number `value` is, or `NaN` for a value that is no number.
pub(super) fn number_or_nan(value: JsValue<'_>) -> f64 {
    value.as_number().unwrap_or(f64::NAN)
}

/// `number` as a `u32`, if it is an integer from zero to `max`.
pub(super) fn integer_within(number: f64, max: u32) -> Option<u32> {
    // The first integer that is not below `number`, which is `number` if
    // `number` is one. No number is formatted or cast to find it.
    let (mut low, mut high) = (0_u32, max);
    while low < high {
        let middle = low + (high - low) / 2;
        if f64::from(middle) < number {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    same_number(f64::from(low), number).then_some(low)
}

/// `label` and `rest` as one message: what a refusal says of an artifact.
pub(super) fn labeled(label: &str, rest: &str) -> String {
    [label, rest].concat()
}

/// One side of a `===` a verifier holds a value of evidence to: another
/// value of evidence or of an artifact, or a string a reader returned.
#[derive(Debug, Clone, Copy)]
pub enum Held<'t> {
    /// A value as an artifact or evidence holds it.
    Value(JsValue<'t>),
    /// A string a reader returned.
    Text(JsString<'t>),
}

impl<'t> From<JsValue<'t>> for Held<'t> {
    fn from(value: JsValue<'t>) -> Self {
        Self::Value(value)
    }
}

impl<'t> From<JsString<'t>> for Held<'t> {
    fn from(text: JsString<'t>) -> Self {
        Self::Text(text)
    }
}

impl<'t> From<&'t str> for Held<'t> {
    fn from(text: &'t str) -> Self {
        Self::Text(text.into())
    }
}

impl Held<'_> {
    /// `self === value`.
    #[must_use]
    pub fn is(self, value: JsValue<'_>) -> bool {
        match self {
            Self::Value(held) => strictly_equal(held, value),
            Self::Text(text) => is_string(value, text),
        }
    }
}

/// `value === text`, where no text is `null`.
pub(super) fn is_nullable_string(value: JsValue<'_>, text: Option<JsString<'_>>) -> bool {
    text.map_or_else(|| value.is_null(), |text| is_string(value, text))
}

/// The values of a JavaScript `Set` or the items of an array, asked whether
/// they hold a value: strings by their code units, and any other value by
/// `===`.
#[derive(Debug, Clone, Default)]
pub struct ValueSet<'t> {
    texts: StringSet,
    others: Vec<JsValue<'t>>,
}

impl<'t> ValueSet<'t> {
    /// The set of `values`.
    #[must_use]
    pub fn of(values: impl IntoIterator<Item = Held<'t>>) -> Self {
        let mut set = Self::default();
        set.extend(&mut values.into_iter());
        set
    }

    /// The set of the items of `values`.
    #[must_use]
    pub fn of_array(values: JsArray<'t>) -> Self {
        Self::of(values.iter().map(Held::Value))
    }

    fn extend(&mut self, values: &mut dyn Iterator<Item = Held<'t>>) {
        for value in values {
            let text = match value {
                Held::Text(text) => Some(text),
                Held::Value(value) => value.as_string(),
            };
            match (text, value) {
                (Some(text), _) => {
                    let _ = self.texts.insert(SortKey::from(text).to_set_key());
                }
                (None, Held::Value(value)) if !self.has(value) => self.others.push(value),
                _ => {}
            }
        }
    }

    /// Whether the set holds the string `text`.
    #[must_use]
    pub fn has_text(&self, text: JsString<'_>) -> bool {
        self.texts.contains(&SortKey::from(text).to_set_key())
    }

    /// Whether the set holds `value`.
    #[must_use]
    pub fn has(&self, value: JsValue<'_>) -> bool {
        value.as_string().map_or_else(
            || self.others.iter().any(|held| strictly_equal(*held, value)),
            |text| self.has_text(text),
        )
    }

    /// How many values the set holds.
    #[must_use]
    pub fn len(&self) -> usize {
        self.texts.len() + self.others.len()
    }

    /// Whether the set holds nothing.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
