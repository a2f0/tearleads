//! Values of trusted evidence, compared as the TypeScript compares them.

use crate::keying::JsString;

/// A value another verifier already accepted, where a manifest holds a string
/// or `null`. The TypeScript compares the two with `===`, so a value that is
/// neither a string nor `null` is not an error: it equals nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cited<'e> {
    /// A well-formed string.
    Text(&'e str),
    /// `null`.
    Null,
    /// Anything else, which equals nothing a manifest holds.
    Other,
}

impl<'e> Cited<'e> {
    /// The evidence for a hash that may be absent: `null` for `None`.
    #[must_use]
    pub fn nullable(text: Option<&'e str>) -> Self {
        text.map_or(Self::Null, Self::Text)
    }

    /// Whether the value `=== text`.
    #[must_use]
    pub fn is<'t>(self, text: impl Into<JsString<'t>>) -> bool {
        matches!(self, Self::Text(cited) if text.into() == cited)
    }

    /// Whether the value `===` a hash that may be `null`.
    #[must_use]
    pub fn is_nullable(self, text: Option<&str>) -> bool {
        match (self, text) {
            (Self::Null, None) => true,
            (Self::Text(cited), Some(text)) => cited == text,
            _ => false,
        }
    }

    /// Whether two values of evidence are `===`. Two that are neither a
    /// string nor `null` are taken to differ.
    #[must_use]
    pub fn same(self, other: Self) -> bool {
        match (self, other) {
            (Self::Null, Self::Null) => true,
            (Self::Text(left), Self::Text(right)) => left == right,
            _ => false,
        }
    }
}
