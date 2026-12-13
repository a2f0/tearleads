//! The canonical JSON value.

use std::borrow::Cow;

use super::ordering::compare_canonical_strings;
use crate::verification::KeyingVerificationError;

/// A JSON number canonical JSON can carry: a finite double that is not
/// negative zero.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CanonicalNumber(f64);

impl CanonicalNumber {
    /// Accepts `value` unless it is infinite, not a number, or negative zero.
    ///
    /// # Errors
    ///
    /// Returns an `invalid_shape` refusal for those three values.
    pub fn new(value: f64) -> Result<Self, KeyingVerificationError> {
        if !value.is_finite() {
            return Err(KeyingVerificationError::invalid_shape(
                "canonical JSON contains a non-finite number",
            ));
        }
        if value == 0.0 && value.is_sign_negative() {
            return Err(KeyingVerificationError::invalid_shape(
                "canonical JSON contains negative zero",
            ));
        }
        Ok(Self(value))
    }

    /// The number as a double.
    #[must_use]
    pub const fn get(self) -> f64 {
        self.0
    }
}

impl From<u32> for CanonicalNumber {
    fn from(value: u32) -> Self {
        Self(f64::from(value))
    }
}

/// A JSON object whose keys are distinct and held in canonical order.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CanonicalObject<'a> {
    entries: Vec<(Cow<'a, str>, CanonicalJson<'a>)>,
}

impl<'a> CanonicalObject<'a> {
    /// Builds an object from `entries` in any order.
    ///
    /// # Errors
    ///
    /// Returns an `invalid_shape` refusal if two entries share a key.
    pub fn from_entries(
        mut entries: Vec<(Cow<'a, str>, CanonicalJson<'a>)>,
    ) -> Result<Self, KeyingVerificationError> {
        crate::canonical::sort_stable_by(&mut entries, |left, right| {
            compare_canonical_strings(&left.0, &right.0)
        });
        let repeats = entries
            .windows(2)
            .any(|pair| matches!(pair, [left, right] if left.0 == right.0));
        if repeats {
            return Err(KeyingVerificationError::invalid_shape(
                "canonical JSON repeats a property name",
            ));
        }
        Ok(Self { entries })
    }

    /// The entries in canonical key order.
    #[must_use]
    pub fn entries(&self) -> &[(Cow<'a, str>, CanonicalJson<'a>)] {
        &self.entries
    }

    /// The value at `key`, if the object has that key.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&CanonicalJson<'a>> {
        let index = self
            .entries
            .binary_search_by(|entry| compare_canonical_strings(&entry.0, key))
            .ok()?;
        self.entries.get(index).map(|entry| &entry.1)
    }
}

/// A JSON value with exactly one canonical serialization.
///
/// Every value of this type serializes: numbers are finite and not negative
/// zero, strings are well-formed Unicode because they are `str`s, and object
/// keys are distinct and sorted.
///
/// A value read from a JSON text borrows from it every string the text spells
/// without an escape, so reading allocates for containers and escaped strings
/// only. A value built in code holds borrowed or owned strings as it likes.
#[derive(Debug, Clone, PartialEq)]
pub enum CanonicalJson<'a> {
    /// `null`.
    Null,
    /// `true` or `false`.
    Bool(bool),
    /// A number.
    Number(CanonicalNumber),
    /// A string.
    String(Cow<'a, str>),
    /// An array, in its own order.
    Array(Vec<Self>),
    /// An object.
    Object(CanonicalObject<'a>),
}

impl<'a> CanonicalJson<'a> {
    /// The string, if this value is one.
    #[must_use]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(text) => Some(text),
            _ => None,
        }
    }

    /// The number, if this value is one.
    #[must_use]
    pub const fn as_number(&self) -> Option<CanonicalNumber> {
        match self {
            Self::Number(number) => Some(*number),
            _ => None,
        }
    }

    /// The boolean, if this value is one.
    #[must_use]
    pub const fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(flag) => Some(*flag),
            _ => None,
        }
    }

    /// The array's items, if this value is an array.
    #[must_use]
    pub fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    /// The object, if this value is one.
    #[must_use]
    pub const fn as_object(&self) -> Option<&CanonicalObject<'a>> {
        match self {
            Self::Object(object) => Some(object),
            _ => None,
        }
    }

    /// Whether this value is `null`.
    #[must_use]
    pub const fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}

impl<'a> From<&'a str> for CanonicalJson<'a> {
    fn from(text: &'a str) -> Self {
        Self::String(Cow::Borrowed(text))
    }
}

impl From<String> for CanonicalJson<'_> {
    fn from(text: String) -> Self {
        Self::String(Cow::Owned(text))
    }
}

impl From<bool> for CanonicalJson<'_> {
    fn from(flag: bool) -> Self {
        Self::Bool(flag)
    }
}

impl From<u32> for CanonicalJson<'_> {
    fn from(value: u32) -> Self {
        Self::Number(CanonicalNumber::from(value))
    }
}
