//! An artifact read as the JavaScript value it was.
//!
//! A reader asks a [`JsValue`] what a TypeScript verifier asks of a value:
//! its `typeof`, whether it is `null`, an array, or a plain object. The answer
//! comes from the artifact's JSON text and from its notes, so a value the text
//! only holds a stand-in for reads as what it was.

use core::cell::Cell;
use core::cmp::Ordering;

use super::notes::{JsValueKind, NoteChild, NoteNode};
use crate::canonical::{CanonicalJson, CanonicalObject, compare_canonical_strings};

/// The notes of one artifact, and whether a reader has handed out a value the
/// JSON text only approximates.
#[derive(Debug)]
pub(super) struct Hazards {
    pub(super) root: Option<NoteNode>,
    /// Set when a string with a lone surrogate or a negative zero is handed
    /// out. The text holds a stand-in for both, so a verifier that went on to
    /// accept would have accepted another value than the artifact holds.
    approximated: Cell<bool>,
}

impl Hazards {
    pub(super) const fn new(root: Option<NoteNode>) -> Self {
        Self {
            root,
            approximated: Cell::new(false),
        }
    }

    pub(super) fn handed_out_an_approximation(&self) -> bool {
        self.approximated.get()
    }
}

/// A string as a reader accepted it.
///
/// A JavaScript string may hold a lone surrogate, which no `str` does. Such a
/// string is ill-formed: [`as_str`](Self::as_str) has `U+FFFD` in place of
/// each lone surrogate, and nothing it is compared with or written into may be
/// trusted to be the string the artifact holds. Hash it only through a
/// [`Draft`](super::Draft), which refuses it as the TypeScript serializer
/// does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct JsString<'t> {
    text: &'t str,
    ill_formed: bool,
}

impl<'t> JsString<'t> {
    /// The text, with `U+FFFD` in place of each lone surrogate.
    #[must_use]
    pub const fn as_str(self) -> &'t str {
        self.text
    }

    /// Whether the string has no lone surrogate, as `isWellFormed()` says.
    #[must_use]
    pub const fn is_well_formed(self) -> bool {
        !self.ill_formed
    }

    /// The string's `length`: its count of UTF-16 code units.
    #[must_use]
    pub fn utf16_len(self) -> usize {
        self.text.encode_utf16().count()
    }

    /// Whether the string's `length` is zero.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.text.is_empty()
    }
}

impl AsRef<str> for JsString<'_> {
    fn as_ref(&self) -> &str {
        self.text
    }
}

impl<'t> From<&'t str> for JsString<'t> {
    fn from(text: &'t str) -> Self {
        Self {
            text,
            ill_formed: false,
        }
    }
}

/// What a value is, as `typeof`, `=== null`, `Array.isArray`, and
/// `isPlainObject` together tell a TypeScript verifier.
#[derive(Debug, Clone, Copy)]
pub enum JsType<'t> {
    /// `undefined`: a property that is absent, or one that holds `undefined`.
    Undefined,
    /// `null`.
    Null,
    /// `true` or `false`.
    Bool(bool),
    /// A number: any double, so possibly negative zero or not finite.
    Number(f64),
    /// A string.
    String(JsString<'t>),
    /// An array.
    Array(JsArray<'t>),
    /// A plain object.
    Object(JsRecord<'t>),
    /// Anything else: a function, a symbol, a big integer, or an object that
    /// is neither an array nor a plain object.
    NotJson,
}

/// One value of an artifact, read as the JavaScript value it was.
#[derive(Debug, Clone, Copy)]
pub struct JsValue<'t> {
    /// `None` for a property the object does not have, which reads as
    /// `undefined`.
    json: Option<&'t CanonicalJson<'t>>,
    note: Option<&'t NoteNode>,
    hazards: &'t Hazards,
}

impl<'t> JsValue<'t> {
    pub(super) const fn root(json: &'t CanonicalJson<'t>, hazards: &'t Hazards) -> Self {
        Self {
            json: Some(json),
            note: hazards.root.as_ref(),
            hazards,
        }
    }

    /// What the value is. Handing out a string with a lone surrogate or a
    /// negative zero is remembered: see [`read_artifact`](super::read_artifact).
    #[must_use]
    pub fn classify(self) -> JsType<'t> {
        let Some(json) = self.json else {
            return JsType::Undefined;
        };
        let kind = self.note.and_then(NoteNode::kind);
        match kind {
            Some(JsValueKind::Undefined) => return JsType::Undefined,
            Some(JsValueKind::NonFiniteNumber) => return JsType::Number(f64::NAN),
            Some(JsValueKind::NotJson | JsValueKind::TooDeep) => return JsType::NotJson,
            Some(JsValueKind::NegativeZero) => {
                self.hazards.approximated.set(true);
                return JsType::Number(-0.0);
            }
            Some(JsValueKind::IllFormedString) => self.hazards.approximated.set(true),
            Some(JsValueKind::IllFormedKey | JsValueKind::HiddenKey) | None => {}
        }
        match json {
            CanonicalJson::Null => JsType::Null,
            CanonicalJson::Bool(flag) => JsType::Bool(*flag),
            CanonicalJson::Number(number) => JsType::Number(number.get()),
            CanonicalJson::String(text) => JsType::String(JsString {
                text,
                ill_formed: kind == Some(JsValueKind::IllFormedString),
            }),
            CanonicalJson::Array(items) => JsType::Array(JsArray {
                items,
                note: self.note,
                hazards: self.hazards,
            }),
            CanonicalJson::Object(object) => JsType::Object(JsRecord {
                object,
                note: self.note,
                hazards: self.hazards,
            }),
        }
    }

    /// The string, if `typeof value === "string"`.
    #[must_use]
    pub fn as_string(self) -> Option<JsString<'t>> {
        match self.classify() {
            JsType::String(text) => Some(text),
            _ => None,
        }
    }

    /// The number, if `typeof value === "number"`.
    #[must_use]
    pub fn as_number(self) -> Option<f64> {
        match self.classify() {
            JsType::Number(number) => Some(number),
            _ => None,
        }
    }

    /// The array, if `Array.isArray(value)`.
    #[must_use]
    pub fn as_array(self) -> Option<JsArray<'t>> {
        match self.classify() {
            JsType::Array(array) => Some(array),
            _ => None,
        }
    }

    /// The object, if `isPlainObject(value)`.
    #[must_use]
    pub fn as_record(self) -> Option<JsRecord<'t>> {
        match self.classify() {
            JsType::Object(record) => Some(record),
            _ => None,
        }
    }

    /// Whether `value === null`.
    #[must_use]
    pub fn is_null(self) -> bool {
        matches!(self.classify(), JsType::Null)
    }

    /// Whether `value === undefined`.
    #[must_use]
    pub fn is_undefined(self) -> bool {
        matches!(self.classify(), JsType::Undefined)
    }

    /// The JSON the text holds here, and the notes at and below it.
    pub(super) const fn parts(self) -> (Option<&'t CanonicalJson<'t>>, Option<&'t NoteNode>) {
        (self.json, self.note)
    }

    const fn child(self, json: Option<&'t CanonicalJson<'t>>, note: Option<&'t NoteNode>) -> Self {
        Self {
            json,
            note,
            hazards: self.hazards,
        }
    }
}

/// A plain object of an artifact.
#[derive(Debug, Clone, Copy)]
pub struct JsRecord<'t> {
    object: &'t CanonicalObject<'t>,
    note: Option<&'t NoteNode>,
    hazards: &'t Hazards,
}

impl<'t> JsRecord<'t> {
    const fn as_value(self) -> JsValue<'t> {
        JsValue {
            json: None,
            note: self.note,
            hazards: self.hazards,
        }
    }

    /// `record[key]`: the property's value, or `undefined` if the object does
    /// not have it.
    #[must_use]
    pub fn get(self, key: &str) -> JsValue<'t> {
        self.as_value().child(
            self.object.get(key),
            self.note.and_then(|note| note.child(key)),
        )
    }

    /// The properties the JSON text leaves out, by name.
    fn left_out_keys(self) -> impl Iterator<Item = &'t str> {
        self.note
            .into_iter()
            .flat_map(NoteNode::children)
            .filter_map(|(key, child)| {
                matches!(child, NoteChild::LeftOut(_)).then_some(key.as_str())
            })
    }

    /// Whether the object's own property names are exactly `expected_keys`,
    /// which are distinct.
    #[must_use]
    pub fn has_exact_keys(self, expected_keys: &[&str]) -> bool {
        let count = self.object.entries().len() + self.left_out_keys().count();
        count == expected_keys.len()
            && expected_keys.iter().all(|expected| {
                self.object.get(expected).is_some()
                    || self.left_out_keys().any(|key| key == *expected)
            })
    }

    /// Every own property name, as `Object.getOwnPropertyNames` and
    /// `Object.getOwnPropertySymbols` list them together, in canonical order.
    /// A name with a lone surrogate has `U+FFFD` in place of it, and a symbol
    /// is named as `String(symbol)` names it.
    #[must_use]
    pub fn own_keys(self) -> Vec<&'t str> {
        let mut keys: Vec<&str> = self
            .object
            .entries()
            .iter()
            .map(|(key, _)| key.as_ref())
            .collect();
        // The text's keys are in order already; each key it leaves out goes
        // in behind the keys that do not sort after it.
        for left_out in self.left_out_keys() {
            let position = keys.partition_point(|key| {
                compare_canonical_strings(key, left_out) != Ordering::Greater
            });
            keys.insert(position, left_out);
        }
        keys
    }

    /// The enumerable string-keyed properties, as `Object.entries` lists
    /// them, in canonical key order.
    pub fn entries(self) -> impl Iterator<Item = (&'t str, JsValue<'t>)> {
        self.object.entries().iter().map(move |(key, value)| {
            let note = self.note.and_then(|note| note.child(key));
            (key.as_ref(), self.as_value().child(Some(value), note))
        })
    }
}

/// An array of an artifact.
#[derive(Debug, Clone, Copy)]
pub struct JsArray<'t> {
    items: &'t [CanonicalJson<'t>],
    note: Option<&'t NoteNode>,
    hazards: &'t Hazards,
}

impl<'t> JsArray<'t> {
    /// The array's `length`.
    #[must_use]
    pub const fn len(self) -> usize {
        self.items.len()
    }

    /// Whether the array's `length` is zero.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.items.is_empty()
    }

    /// The items in order. A hole reads as `undefined`.
    pub fn iter(self) -> impl Iterator<Item = JsValue<'t>> {
        let value = JsValue {
            json: None,
            note: self.note,
            hazards: self.hazards,
        };
        self.items.iter().enumerate().map(move |(index, item)| {
            // Only an array with a note below it pays for spelling an index.
            let note = self.note.and_then(|note| note.child(&index.to_string()));
            value.child(Some(item), note)
        })
    }
}
