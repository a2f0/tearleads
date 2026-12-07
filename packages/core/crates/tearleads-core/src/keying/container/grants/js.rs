//! Values compared as JavaScript compares them.
//!
//! A container access verifier holds what it read of an artifact beside what
//! other verifiers accepted, and the TypeScript compares the two with `===`
//! and tests them with `if`. An [`Operand`] is either kind of value, compared
//! and tested the same way.

use crate::keying::{Draft, JsString, JsType, JsValue, KeyingResult, refuse_error};

/// One side of a `===`: a value as an artifact holds it, or a string or
/// `null` a reader returned.
#[derive(Debug, Clone, Copy)]
pub(in crate::keying::container) enum Operand<'t> {
    /// A value of an artifact, whatever it is.
    Value(JsValue<'t>),
    /// A string a reader returned.
    Text(JsString<'t>),
    /// `null`.
    Null,
}

impl<'t> From<JsValue<'t>> for Operand<'t> {
    fn from(value: JsValue<'t>) -> Self {
        Self::Value(value)
    }
}

impl<'t> From<JsString<'t>> for Operand<'t> {
    fn from(text: JsString<'t>) -> Self {
        Self::Text(text)
    }
}

impl<'t> From<&'t str> for Operand<'t> {
    fn from(text: &'t str) -> Self {
        Self::Text(text.into())
    }
}

impl<T: Into<Self>> From<Option<T>> for Operand<'_> {
    fn from(value: Option<T>) -> Self {
        value.map_or(Self::Null, Into::into)
    }
}

/// What an operand is when it is a primitive: the only values `===` can find
/// equal without being the same object.
enum Primitive<'t> {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Text(JsString<'t>),
}

impl<'t> Operand<'t> {
    fn primitive(self) -> Option<Primitive<'t>> {
        match self {
            Self::Null => Some(Primitive::Null),
            Self::Text(text) => Some(Primitive::Text(text)),
            Self::Value(value) => match value.classify() {
                JsType::Undefined => Some(Primitive::Undefined),
                JsType::Null => Some(Primitive::Null),
                JsType::Bool(flag) => Some(Primitive::Bool(flag)),
                JsType::Number(number) => Some(Primitive::Number(number)),
                JsType::String(text) => Some(Primitive::Text(text)),
                JsType::Array(_) | JsType::Object(_) | JsType::NotJson => None,
            },
        }
    }

    /// `self === other`. Two objects are never equal here: each value of an
    /// artifact is an object of its own.
    #[expect(
        clippy::float_cmp,
        reason = "JavaScript compares these numbers exactly"
    )]
    pub(in crate::keying::container) fn is(self, other: impl Into<Self>) -> bool {
        match (self.primitive(), other.into().primitive()) {
            (Some(Primitive::Undefined), Some(Primitive::Undefined))
            | (Some(Primitive::Null), Some(Primitive::Null)) => true,
            (Some(Primitive::Bool(left)), Some(Primitive::Bool(right))) => left == right,
            (Some(Primitive::Number(left)), Some(Primitive::Number(right))) => left == right,
            (Some(Primitive::Text(left)), Some(Primitive::Text(right))) => left == right,
            _ => false,
        }
    }

    /// The string the operand is, if it is one.
    pub(in crate::keying::container) fn text(self) -> Option<JsString<'t>> {
        match self {
            Self::Text(text) => Some(text),
            Self::Value(value) => value.as_string(),
            Self::Null => None,
        }
    }

    /// The operand as the TypeScript hands it to the serializer.
    pub(in crate::keying::container) fn draft(self) -> Draft<'t> {
        match self {
            Self::Text(text) => text.into(),
            Self::Value(value) => value.into(),
            Self::Null => Draft::null(),
        }
    }

    /// Whether `if (self)` holds.
    pub(in crate::keying::container) fn is_truthy(self) -> bool {
        match self {
            Self::Null => false,
            Self::Text(text) => !text.is_empty(),
            Self::Value(value) => value.is_truthy(),
        }
    }
}

/// `value === text`.
pub(in crate::keying::container) fn is_text(value: JsValue<'_>, text: &str) -> bool {
    value.as_string().is_some_and(|held| held == text)
}

/// `value[key]` of evidence `@tearleads/crypto` wrote as an object.
///
/// # Errors
///
/// A plain error for evidence that is no object: the TypeScript would have
/// thrown reading a property of it.
pub(in crate::keying::container) fn property<'t>(
    value: JsValue<'t>,
    key: &str,
    what: &str,
) -> KeyingResult<JsValue<'t>> {
    value.as_record().map_or_else(
        || refuse_error(format!("{what} is not an object")),
        |record| Ok(record.get(key)),
    )
}
