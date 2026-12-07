//! A value on its way into canonical JSON.
//!
//! A TypeScript verifier builds an object and hands it to the canonical
//! serializer, whose guard walks the object in the order it was written and
//! refuses the first value JSON cannot say, naming where it is. A [`Draft`] is
//! that object: built in the same order, from values readers returned and
//! values copied through from the artifact, and guarded with the same walk,
//! the same refusals, and the same messages.

use core::cmp::Ordering;
use std::borrow::Cow;

use super::notes::{JsValueKind, NoteChild, NoteNode};
use super::value::{JsString, JsValue};
use crate::canonical::{
    CanonicalJson, CanonicalNumber, CanonicalObject, KeyingHashDomain, MAX_CANONICAL_JSON_DEPTH,
    compare_canonical_strings, encode_domain_payload,
};
use crate::hash::sha256_bytes;
use crate::keying::error::{KeyingRefusal, KeyingResult, KeyingVerificationCode};

/// A value a verifier is about to hash, sign over, or return as canonical
/// JSON, as its TypeScript would hand it to the serializer.
#[derive(Debug, Clone)]
pub enum Draft<'t> {
    /// Canonical JSON already: a value built in code, or one a guard passed.
    Json(CanonicalJson<'t>),
    /// A number as a reader returned it, which may be negative zero.
    Number(f64),
    /// A string as a reader returned it, which may hold a lone surrogate.
    String(JsString<'t>),
    /// A value of the artifact copied through unread.
    Value(JsValue<'t>),
    /// An array, in its own order.
    Array(Vec<Self>),
    /// An object, its properties in the order the TypeScript writes them. The
    /// guard meets them in this order, so a refusal names the first one.
    Object(Vec<(Cow<'t, str>, Self)>),
}

impl<'t> Draft<'t> {
    /// `null`.
    #[must_use]
    pub const fn null() -> Self {
        Self::Json(CanonicalJson::Null)
    }

    /// An object with `entries` as its properties, in order.
    #[must_use]
    pub fn object<const N: usize>(entries: [(&'t str, Self); N]) -> Self {
        Self::Object(
            entries
                .into_iter()
                .map(|(key, value)| (Cow::Borrowed(key), value))
                .collect(),
        )
    }

    /// The canonical JSON value this draft is, as `guardValue` of
    /// `@tearleads/crypto` checks and copies one. `label` names the value in a
    /// refusal, which adds the path to what it refuses.
    ///
    /// # Errors
    ///
    /// Returns the `invalid_shape` refusal the TypeScript guard gives for the
    /// first value, in the order they were written, that canonical JSON cannot
    /// hold.
    pub fn guard(self, label: &str) -> KeyingResult<CanonicalJson<'t>> {
        guard_draft(self, &Place::root(label, false), false)
    }
}

impl<'t> From<JsString<'t>> for Draft<'t> {
    fn from(text: JsString<'t>) -> Self {
        Self::String(text)
    }
}

impl<'t> From<&'t str> for Draft<'t> {
    fn from(text: &'t str) -> Self {
        Self::Json(CanonicalJson::from(text))
    }
}

impl From<String> for Draft<'_> {
    fn from(text: String) -> Self {
        Self::Json(CanonicalJson::from(text))
    }
}

impl From<f64> for Draft<'_> {
    fn from(number: f64) -> Self {
        Self::Number(number)
    }
}

impl From<u32> for Draft<'_> {
    fn from(number: u32) -> Self {
        Self::Json(CanonicalJson::from(number))
    }
}

impl From<bool> for Draft<'_> {
    fn from(flag: bool) -> Self {
        Self::Json(CanonicalJson::from(flag))
    }
}

impl<'t> From<JsValue<'t>> for Draft<'t> {
    fn from(value: JsValue<'t>) -> Self {
        Self::Value(value)
    }
}

impl<'t> From<CanonicalJson<'t>> for Draft<'t> {
    fn from(json: CanonicalJson<'t>) -> Self {
        Self::Json(json)
    }
}

/// `null` for `None`, as a nullable field reads.
impl<T: Into<Self>> From<Option<T>> for Draft<'_> {
    fn from(value: Option<T>) -> Self {
        value.map_or_else(Self::null, Into::into)
    }
}

impl<T: Into<Self>> From<Vec<T>> for Draft<'_> {
    fn from(items: Vec<T>) -> Self {
        Self::Array(items.into_iter().map(Into::into).collect())
    }
}

#[derive(Clone, Copy)]
enum Segment<'p> {
    Key(&'p str),
    Index(usize),
}

/// Where the guard is, for the label of a refusal.
#[derive(Clone, Copy)]
struct Place<'p> {
    label: &'p str,
    sort_keys: bool,
    parent: Option<&'p Self>,
    segment: Option<Segment<'p>>,
    /// The number of segments from the root to here.
    depth: usize,
}

impl<'p> Place<'p> {
    const fn root(label: &'p str, sort_keys: bool) -> Self {
        Self {
            label,
            sort_keys,
            parent: None,
            segment: None,
            depth: 0,
        }
    }

    const fn below(&'p self, segment: Segment<'p>) -> Self {
        Self {
            label: self.label,
            sort_keys: self.sort_keys,
            parent: Some(self),
            segment: Some(segment),
            depth: self.depth + 1,
        }
    }

    /// The refusal of the value here: the label, the path, and `problem`.
    fn refusal(&self, problem: &str) -> KeyingRefusal {
        let mut segments = Vec::with_capacity(self.depth);
        let mut place = Some(self);
        while let Some(at) = place {
            segments.extend(at.segment);
            place = at.parent;
        }
        let mut message = String::from(self.label);
        for segment in segments.into_iter().rev() {
            match segment {
                Segment::Key(key) => {
                    message.push('.');
                    message.push_str(key);
                }
                Segment::Index(index) => {
                    message.push('[');
                    message.push_str(&index.to_string());
                    message.push(']');
                }
            }
        }
        message.push_str(problem);
        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, message)
    }

    fn refuse<T>(&self, problem: &str) -> KeyingResult<T> {
        Err(self.refusal(problem))
    }

    /// Refuses an array or object here if it is nested too deep.
    fn enter_container(&self) -> KeyingResult<()> {
        if self.depth >= MAX_CANONICAL_JSON_DEPTH {
            return self.refuse(&format!(
                " nests more than {MAX_CANONICAL_JSON_DEPTH} levels deep"
            ));
        }
        Ok(())
    }
}

const NOT_CANONICAL_JSON: &str = " must be canonical JSON";
const ILL_FORMED: &str = " must be well-formed Unicode";

fn guard_number<'t>(number: f64, place: &Place<'_>) -> KeyingResult<CanonicalJson<'t>> {
    if !number.is_finite() {
        return place.refuse(" contains a non-finite number");
    }
    if number == 0.0 && number.is_sign_negative() {
        return place.refuse(" contains negative zero");
    }
    Ok(CanonicalJson::Number(CanonicalNumber::new(number)?))
}

fn guard_draft<'t>(
    draft: Draft<'t>,
    place: &Place<'_>,
    in_object: bool,
) -> KeyingResult<CanonicalJson<'t>> {
    match draft {
        Draft::Json(json) => {
            refuse_too_deep(&json, place)?;
            Ok(json)
        }
        Draft::Number(number) => guard_number(number, place),
        Draft::String(text) if text.is_well_formed() => Ok(CanonicalJson::from(text.as_str())),
        Draft::String(_) => place.refuse(ILL_FORMED),
        Draft::Value(value) => {
            let (json, note) = value.parts();
            guard_json(json, note, place, in_object)
        }
        Draft::Array(items) => {
            place.enter_container()?;
            items
                .into_iter()
                .enumerate()
                .map(|(index, item)| guard_draft(item, &place.below(Segment::Index(index)), false))
                .collect::<KeyingResult<Vec<_>>>()
                .map(CanonicalJson::Array)
        }
        Draft::Object(entries) => {
            place.enter_container()?;
            let mut guarded = Vec::with_capacity(entries.len());
            for (key, value) in entries {
                let item = guard_draft(value, &place.below(Segment::Key(&key)), true)?;
                guarded.push((key, item));
            }
            Ok(CanonicalJson::Object(CanonicalObject::from_entries(
                guarded,
            )?))
        }
    }
}

/// How many arrays and objects are nested at `json`, itself included.
fn container_depth(json: &CanonicalJson<'_>) -> usize {
    let deepest = |items: &mut dyn Iterator<Item = &CanonicalJson<'_>>| {
        items.map(container_depth).max().unwrap_or(0) + 1
    };
    match json {
        CanonicalJson::Array(items) => deepest(&mut items.iter()),
        CanonicalJson::Object(object) => {
            deepest(&mut object.entries().iter().map(|entry| &entry.1))
        }
        _ => 0,
    }
}

/// Refuses the first array or object of `json`, a value with no notes, that
/// is nested too deep when `json` is at `place`.
fn refuse_too_deep(json: &CanonicalJson<'_>, place: &Place<'_>) -> KeyingResult<()> {
    if place.depth + container_depth(json) <= MAX_CANONICAL_JSON_DEPTH {
        return Ok(());
    }
    match json {
        CanonicalJson::Array(items) => {
            place.enter_container()?;
            items.iter().enumerate().try_for_each(|(index, item)| {
                refuse_too_deep(item, &place.below(Segment::Index(index)))
            })
        }
        CanonicalJson::Object(object) => {
            place.enter_container()?;
            object.entries().iter().try_for_each(|(key, value)| {
                refuse_too_deep(value, &place.below(Segment::Key(key)))
            })
        }
        _ => Ok(()),
    }
}

/// The noted properties of an object in the order the TypeScript guard meets
/// them: the order they were written, which is the order of the notes, or
/// canonical key order when it sorts keys. A few notes at most are below one
/// object, so each is placed by insertion.
fn noted_in_guard_order<'n>(note: &'n NoteNode, place: &Place<'_>) -> Vec<&'n (String, NoteChild)> {
    let mut noted: Vec<&(String, NoteChild)> = Vec::with_capacity(note.children().len());
    for entry in note.children() {
        let position = if place.sort_keys {
            noted.partition_point(|placed| {
                compare_canonical_strings(&placed.0, &entry.0) != Ordering::Greater
            })
        } else {
            noted.len()
        };
        noted.insert(position, entry);
    }
    noted
}

/// Guards an object of the artifact that has notes at or below its
/// properties. Each property is guarded once: the noted ones first, in the
/// guard's order, so the first of them to be refused is the one the
/// TypeScript refuses, and then the rest.
///
/// The text does not say where a property without a note was written, so
/// one of those nested too deep is refused after every noted property, where
/// the TypeScript may have met it first.
fn guard_noted_object<'t>(
    object: &'t CanonicalObject<'t>,
    note: &NoteNode,
    place: &Place<'_>,
) -> KeyingResult<CanonicalJson<'t>> {
    let entries = object.entries();
    let mut guarded: Vec<Option<CanonicalJson<'t>>> = Vec::new();
    guarded.resize_with(entries.len(), || None);
    for (key, child) in noted_in_guard_order(note, place) {
        match child {
            NoteChild::LeftOut(JsValueKind::IllFormedKey) => {
                return place.refuse(" property name must be well-formed Unicode");
            }
            // The guard walks `Object.keys`, which does not list these.
            NoteChild::LeftOut(_) => {}
            NoteChild::Below(below) => {
                let found =
                    entries.binary_search_by(|entry| compare_canonical_strings(&entry.0, key));
                let slot = found
                    .ok()
                    .and_then(|index| Some((entries.get(index)?, guarded.get_mut(index)?)));
                if let Some(((_, value), slot)) = slot {
                    let at = place.below(Segment::Key(key));
                    *slot = Some(guard_json(Some(value), Some(below), &at, true)?);
                }
            }
        }
    }
    let mut properties = Vec::with_capacity(entries.len());
    for ((key, value), guarded) in entries.iter().zip(guarded) {
        let item = match guarded {
            Some(item) => item,
            None => guard_json(Some(value), None, &place.below(Segment::Key(key)), true)?,
        };
        properties.push((key.clone(), item));
    }
    Ok(CanonicalJson::Object(CanonicalObject::from_entries(
        properties,
    )?))
}

/// Guards a value of the artifact: the JSON its text holds and the notes at
/// and below it.
fn guard_json<'t>(
    json: Option<&'t CanonicalJson<'t>>,
    note: Option<&NoteNode>,
    place: &Place<'_>,
    in_object: bool,
) -> KeyingResult<CanonicalJson<'t>> {
    // An undefined property is refused by name; any other undefined is, like
    // every value that is no JSON, refused for what it is.
    let undefined = if in_object {
        " is undefined"
    } else {
        NOT_CANONICAL_JSON
    };
    let Some(json) = json else {
        return place.refuse(undefined);
    };
    let Some(note) = note else {
        // Nothing noted at or below: the value is copied as it is.
        refuse_too_deep(json, place)?;
        return Ok(json.clone());
    };
    match note.kind() {
        None => {}
        Some(JsValueKind::Undefined) => return place.refuse(undefined),
        Some(JsValueKind::NegativeZero) => return place.refuse(" contains negative zero"),
        Some(JsValueKind::NonFiniteNumber) => {
            return place.refuse(" contains a non-finite number");
        }
        Some(JsValueKind::IllFormedString) => return place.refuse(ILL_FORMED),
        Some(JsValueKind::TooDeep) => {
            return place.refuse(&format!(
                " nests more than {MAX_CANONICAL_JSON_DEPTH} levels deep"
            ));
        }
        Some(JsValueKind::NotJson | JsValueKind::IllFormedKey | JsValueKind::HiddenKey) => {
            return place.refuse(NOT_CANONICAL_JSON);
        }
    }
    match json {
        CanonicalJson::Array(items) => {
            place.enter_container()?;
            items
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    let below = note.child(&index.to_string());
                    guard_json(
                        Some(item),
                        below,
                        &place.below(Segment::Index(index)),
                        false,
                    )
                })
                .collect::<KeyingResult<Vec<_>>>()
                .map(CanonicalJson::Array)
        }
        CanonicalJson::Object(object) => {
            place.enter_container()?;
            guard_noted_object(object, note, place)
        }
        scalar => Ok(scalar.clone()),
    }
}

/// The label `computeKeyingDomainHash` and `encodeDomainPayload` guard a
/// payload under: the frame is the object `{ domain, payload }`.
const DOMAIN_PAYLOAD_LABEL: &str = "payload.payload";

/// The bytes a keying signature covers, as `encodeDomainPayload` of
/// `@tearleads/crypto` returns them.
///
/// # Errors
///
/// Returns the refusal the TypeScript guard gives for `payload`.
pub fn domain_frame(domain: KeyingHashDomain, payload: Draft<'_>) -> KeyingResult<Vec<u8>> {
    let place = Place::root(DOMAIN_PAYLOAD_LABEL, false);
    Ok(encode_domain_payload(
        domain,
        &guard_draft(payload, &place, true)?,
    ))
}

/// SHA-256 of [`domain_frame`], as `computeKeyingDomainHash` of
/// `@tearleads/crypto` returns it in hex.
///
/// # Errors
///
/// Returns the refusal the TypeScript guard gives for `payload`.
pub fn domain_hash(domain: KeyingHashDomain, payload: Draft<'_>) -> KeyingResult<[u8; 32]> {
    Ok(sha256_bytes(&domain_frame(domain, payload)?))
}

/// Canonical JSON of `value`, as `serializeKeyingCanonicalJson` of
/// `@tearleads/crypto` returns it.
///
/// # Errors
///
/// Returns the refusal the TypeScript guard gives for `value`.
pub fn canonical_text(value: Draft<'_>) -> KeyingResult<String> {
    Ok(value.guard("payload")?.to_canonical_string())
}

/// The canonical JSON value at `value`, as `normalizeCanonicalJsonValue` of
/// `@tearleads/crypto` returns it. `label` names the value in a refusal.
///
/// # Errors
///
/// Returns the refusal the TypeScript guard gives, which meets an object's
/// properties in canonical key order.
pub fn normalize_canonical_json_value<'t>(
    value: JsValue<'t>,
    label: &str,
) -> KeyingResult<CanonicalJson<'t>> {
    let (json, note) = value.parts();
    guard_json(json, note, &Place::root(label, true), false)
}
