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
    /// out. Neither is canonical JSON, so the TypeScript refuses both no later
    /// than where it serializes them, and a verifier that went on to accept
    /// would have lost one on the way.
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

/// The UTF-16 code units of a [`JsString`].
#[derive(Debug, Clone)]
enum CodeUnits<'t> {
    WellFormed(core::str::EncodeUtf16<'t>),
    IllFormed(core::slice::Iter<'t, [u8; 2]>),
}

impl Iterator for CodeUnits<'_> {
    type Item = u16;

    fn next(&mut self) -> Option<u16> {
        match self {
            Self::WellFormed(units) => units.next(),
            Self::IllFormed(pairs) => pairs.next().map(|pair| u16::from_be_bytes(*pair)),
        }
    }
}

/// A string as a reader accepted it.
///
/// A JavaScript string may hold a lone surrogate, which no `str` does. Such a
/// string is ill-formed. It compares, sorts, and measures here as it does in
/// JavaScript, by its UTF-16 code units, but it has no `str`:
/// [`as_str`](Self::as_str) has `U+FFFD` in place of each lone surrogate, for
/// a message and for nothing else. Hash a `JsString` only through a
/// [`Draft`](super::Draft), which refuses an ill-formed one as the TypeScript
/// serializer does.
#[derive(Debug, Clone, Copy)]
pub struct JsString<'t> {
    text: &'t str,
    /// The code units of an ill-formed string: two bytes each, high byte
    /// first.
    ill_formed: Option<&'t [u8]>,
}

impl<'t> JsString<'t> {
    /// The text, with `U+FFFD` in place of each lone surrogate. Two different
    /// ill-formed strings may have one text: compare strings, not texts.
    #[must_use]
    pub const fn as_str(self) -> &'t str {
        self.text
    }

    /// The text, if the string has no lone surrogate.
    #[must_use]
    pub const fn well_formed(self) -> Option<&'t str> {
        match self.ill_formed {
            None => Some(self.text),
            Some(_) => None,
        }
    }

    /// Whether the string has no lone surrogate, as `isWellFormed()` says.
    #[must_use]
    pub const fn is_well_formed(self) -> bool {
        self.ill_formed.is_none()
    }

    /// The string's UTF-16 code units, which are what JavaScript compares.
    pub fn utf16(self) -> impl Iterator<Item = u16> + Clone + 't {
        match self.ill_formed {
            None => CodeUnits::WellFormed(self.text.encode_utf16()),
            Some(units) => CodeUnits::IllFormed(units.as_chunks::<2>().0.iter()),
        }
    }

    /// The string's `length`: its count of UTF-16 code units.
    #[must_use]
    pub fn utf16_len(self) -> usize {
        self.utf16().count()
    }

    /// Whether the string's `length` is zero.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.text.is_empty()
    }

    /// Where the string sorts against `other` in canonical order: by UTF-16
    /// code unit, as `compareCanonicalStrings` orders them.
    #[must_use]
    pub fn canonical_cmp(self, other: Self) -> Ordering {
        match (self.well_formed(), other.well_formed()) {
            (Some(left), Some(right)) => compare_canonical_strings(left, right),
            _ => self.utf16().cmp(other.utf16()),
        }
    }
}

/// `===`: the same code units.
impl PartialEq for JsString<'_> {
    fn eq(&self, other: &Self) -> bool {
        match (self.ill_formed, other.ill_formed) {
            (None, None) => self.text == other.text,
            (Some(left), Some(right)) => left == right,
            // A string with a lone surrogate is not one without.
            _ => false,
        }
    }
}

impl Eq for JsString<'_> {}

/// `===` against a string that is well-formed because it is a `str`.
impl PartialEq<str> for JsString<'_> {
    fn eq(&self, other: &str) -> bool {
        self.well_formed() == Some(other)
    }
}

impl PartialEq<&str> for JsString<'_> {
    fn eq(&self, other: &&str) -> bool {
        self.well_formed() == Some(*other)
    }
}

impl<'t> From<&'t str> for JsString<'t> {
    fn from(text: &'t str) -> Self {
        Self {
            text,
            ill_formed: None,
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

    /// What the value is, without remembering that it was asked.
    fn classify_quietly(self) -> JsType<'t> {
        let Some(json) = self.json else {
            return JsType::Undefined;
        };
        match self.note.and_then(NoteNode::kind) {
            Some(JsValueKind::Undefined) => return JsType::Undefined,
            Some(JsValueKind::NonFiniteNumber) => return JsType::Number(f64::NAN),
            Some(JsValueKind::NotJson | JsValueKind::TooDeep) => return JsType::NotJson,
            Some(JsValueKind::NegativeZero) => return JsType::Number(-0.0),
            Some(
                JsValueKind::IllFormedString | JsValueKind::IllFormedKey | JsValueKind::HiddenKey,
            )
            | None => {}
        }
        match json {
            CanonicalJson::Null => JsType::Null,
            CanonicalJson::Bool(flag) => JsType::Bool(*flag),
            CanonicalJson::Number(number) => JsType::Number(number.get()),
            CanonicalJson::String(text) => JsType::String(JsString {
                text,
                ill_formed: self.note.and_then(NoteNode::utf16),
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

    /// What the value is. Handing out a string with a lone surrogate or a
    /// negative zero is remembered: see [`read_artifact`](super::read_artifact).
    #[must_use]
    pub fn classify(self) -> JsType<'t> {
        let class = self.classify_quietly();
        let approximated = match class {
            JsType::String(text) => !text.is_well_formed(),
            JsType::Number(number) => number == 0.0 && number.is_sign_negative(),
            _ => false,
        };
        if approximated {
            self.hazards.approximated.set(true);
        }
        class
    }

    /// The string, if `typeof value === "string"`.
    #[must_use]
    pub fn as_string(self) -> Option<JsString<'t>> {
        match self.classify_quietly() {
            // Only a string is handed out here, so only a string is remembered.
            JsType::String(_) => match self.classify() {
                JsType::String(text) => Some(text),
                _ => None,
            },
            _ => None,
        }
    }

    /// Whether `typeof value === "string"`.
    #[must_use]
    pub fn is_string(self) -> bool {
        matches!(self.classify_quietly(), JsType::String(_))
    }

    /// The text, if the value is a string with no lone surrogate. A reader
    /// that accepts only such a string asks this: it is handed no stand-in.
    #[must_use]
    pub fn well_formed_str(self) -> Option<&'t str> {
        match self.classify_quietly() {
            JsType::String(text) => text.well_formed(),
            _ => None,
        }
    }

    /// The number, if `typeof value === "number"`.
    #[must_use]
    pub fn as_number(self) -> Option<f64> {
        match self.classify_quietly() {
            JsType::Number(_) => match self.classify() {
                JsType::Number(number) => Some(number),
                _ => None,
            },
            _ => None,
        }
    }

    /// The array, if `Array.isArray(value)`.
    #[must_use]
    pub fn as_array(self) -> Option<JsArray<'t>> {
        match self.classify_quietly() {
            JsType::Array(array) => Some(array),
            _ => None,
        }
    }

    /// The object, if `isPlainObject(value)`.
    #[must_use]
    pub fn as_record(self) -> Option<JsRecord<'t>> {
        match self.classify_quietly() {
            JsType::Object(record) => Some(record),
            _ => None,
        }
    }

    /// Whether `value === null`.
    #[must_use]
    pub fn is_null(self) -> bool {
        matches!(self.classify_quietly(), JsType::Null)
    }

    /// Whether `value === undefined`.
    #[must_use]
    pub fn is_undefined(self) -> bool {
        matches!(self.classify_quietly(), JsType::Undefined)
    }

    /// Whether the value is truthy, as `if (value)` reads it. Nothing is
    /// handed out, so nothing is remembered. A big integer is not told from
    /// the other values JSON has no form for, so a zero one reads as truthy.
    /// An infinity is not told from the number that is not one, so it reads
    /// as falsy: a caller for whom that matters sends another truthy number
    /// in its place.
    #[must_use]
    pub fn is_truthy(self) -> bool {
        match self.classify_quietly() {
            JsType::Undefined | JsType::Null => false,
            JsType::Bool(flag) => flag,
            JsType::Number(number) => number != 0.0 && !number.is_nan(),
            JsType::String(text) => !text.is_empty(),
            JsType::Array(_) | JsType::Object(_) | JsType::NotJson => true,
        }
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
    ///
    /// A property whose name has a lone surrogate is one of them in
    /// JavaScript, and the text leaves it out. So listing the properties of
    /// an object that has one is remembered as a stand-in handed out is: a
    /// verifier that goes through an object's properties cannot accept an
    /// artifact that had one more than it saw.
    pub fn entries(self) -> impl Iterator<Item = (&'t str, JsValue<'t>)> {
        let ill_formed_key = self.note.is_some_and(|note| {
            note.children()
                .iter()
                .any(|(_, child)| matches!(child, NoteChild::LeftOut(JsValueKind::IllFormedKey)))
        });
        if ill_formed_key {
            self.hazards.approximated.set(true);
        }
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
