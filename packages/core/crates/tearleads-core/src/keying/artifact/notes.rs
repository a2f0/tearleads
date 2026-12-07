//! What an artifact's JSON text cannot say about the JavaScript value it was.
//!
//! A TypeScript verifier reads a JavaScript value, and a JavaScript value can
//! be what no JSON text says: `undefined`, negative zero, a number that is not
//! finite, a string with a lone surrogate, an object that is not plain. The
//! adapter in `@tearleads/crypto` writes a stand-in at each such value and
//! sends a note that names it. The notes are kept here as a tree shaped like
//! the artifact, so that a reader walking the artifact finds the note for a
//! value where it finds the value.

use tearleads_proto::v1 as proto;

use crate::CoreError;
use crate::canonical::CanonicalJson;

/// What a noted value was in JavaScript. See `JsValueKind` in `keying.proto`
/// for the stand-in each has in the JSON text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum JsValueKind {
    /// `undefined`.
    Undefined,
    /// Negative zero.
    NegativeZero,
    /// A number that is not finite.
    NonFiniteNumber,
    /// A value JSON has no form for.
    NotJson,
    /// A string with a lone surrogate.
    IllFormedString,
    /// A property whose name has a lone surrogate.
    IllFormedKey,
    /// A property that is not enumerable or is keyed by a symbol.
    HiddenKey,
    /// An array or object nested deeper than canonical JSON allows.
    TooDeep,
}

impl JsValueKind {
    fn from_wire(kind: i32) -> Option<Self> {
        Some(match proto::JsValueKind::try_from(kind).ok()? {
            proto::JsValueKind::Unspecified => return None,
            proto::JsValueKind::Undefined => Self::Undefined,
            proto::JsValueKind::NegativeZero => Self::NegativeZero,
            proto::JsValueKind::NonFiniteNumber => Self::NonFiniteNumber,
            proto::JsValueKind::NotJson => Self::NotJson,
            proto::JsValueKind::IllFormedString => Self::IllFormedString,
            proto::JsValueKind::IllFormedKey => Self::IllFormedKey,
            proto::JsValueKind::HiddenKey => Self::HiddenKey,
            proto::JsValueKind::TooDeep => Self::TooDeep,
        })
    }

    /// Whether the note names a property the JSON text leaves out, and not a
    /// value the text holds a stand-in for.
    const fn names_a_key(self) -> bool {
        matches!(self, Self::IllFormedKey | Self::HiddenKey)
    }

    /// Whether `stand_in` is what the JSON text holds at a value of this kind.
    fn has_stand_in(self, stand_in: &CanonicalJson<'_>) -> bool {
        match self {
            Self::Undefined | Self::NonFiniteNumber | Self::NotJson | Self::TooDeep => {
                stand_in.is_null()
            }
            Self::NegativeZero => stand_in
                .as_number()
                .is_some_and(|number| number.get() == 0.0),
            Self::IllFormedString => stand_in.as_str().is_some_and(|text| {
                text.chars()
                    .any(|character| character == char::REPLACEMENT_CHARACTER)
            }),
            Self::IllFormedKey | Self::HiddenKey => false,
        }
    }
}

/// What a note tree holds under one property name or array index.
#[derive(Debug)]
pub(super) enum NoteChild {
    /// Notes at or below the value there.
    Below(NoteNode),
    /// A property the JSON text leaves out.
    LeftOut(JsValueKind),
}

/// The notes at and below one value of an artifact.
#[derive(Debug, Default)]
pub(super) struct NoteNode {
    kind: Option<JsValueKind>,
    /// What is noted below, by property name or array index, in the order the
    /// first note under each arrived: the order a walk of the artifact meets
    /// them.
    children: Vec<(String, NoteChild)>,
}

impl NoteNode {
    /// What the value itself was, if it is noted.
    pub(super) const fn kind(&self) -> Option<JsValueKind> {
        self.kind
    }

    pub(super) fn children(&self) -> &[(String, NoteChild)] {
        &self.children
    }

    /// The notes at or below the value at `segment`, if there are any.
    pub(super) fn child(&self, segment: &str) -> Option<&Self> {
        self.children.iter().find_map(|(name, child)| match child {
            NoteChild::Below(node) if name == segment => Some(node),
            _ => None,
        })
    }

    /// Records a note at `path` below this value. False if `path` is noted
    /// already.
    fn insert(&mut self, path: &[String], kind: JsValueKind) -> bool {
        let Some((segment, rest)) = path.split_first() else {
            return self.kind.replace(kind).is_none();
        };
        if rest.is_empty() && kind.names_a_key() {
            self.children
                .push((segment.clone(), NoteChild::LeftOut(kind)));
            return true;
        }
        let known = self
            .children
            .iter()
            .position(|(name, child)| name == segment && matches!(child, NoteChild::Below(_)));
        let position = known.unwrap_or(self.children.len());
        if known.is_none() {
            self.children
                .push((segment.clone(), NoteChild::Below(Self::default())));
        }
        match self.children.get_mut(position) {
            Some((_, NoteChild::Below(child))) => child.insert(rest, kind),
            _ => false,
        }
    }
}

/// The index an array path segment names: decimal digits with no sign and no
/// leading zero, as JavaScript spells an array index.
pub(super) fn array_index(segment: &str) -> Option<usize> {
    let canonical = segment == "0" || !segment.starts_with('0');
    (canonical && segment.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| segment.parse().ok())
        .flatten()
}

fn child_of<'j, 'a>(json: &'j CanonicalJson<'a>, segment: &str) -> Option<&'j CanonicalJson<'a>> {
    match json {
        CanonicalJson::Object(object) => object.get(segment),
        CanonicalJson::Array(items) => items.get(array_index(segment)?),
        _ => None,
    }
}

/// Whether `note` names a value of `json` and that value holds the note's
/// stand-in.
fn note_fits(json: &CanonicalJson<'_>, path: &[String], kind: JsValueKind) -> bool {
    let (parents, last) = match path.split_last() {
        Some((last, parents)) if kind.names_a_key() => (parents, Some(last)),
        // A note that names a key has a key to name.
        None if kind.names_a_key() => return false,
        _ => (path, None),
    };
    let Some(target) = parents
        .iter()
        .try_fold(json, |value, segment| child_of(value, segment))
    else {
        return false;
    };
    match last {
        Some(_) => target.as_object().is_some(),
        None => kind.has_stand_in(target),
    }
}

/// Builds the note tree of an artifact whose JSON text read as `json`.
///
/// The adapter writes the notes, so a note that does not fit the text is a
/// malformed request and not a refusal: a path that leads nowhere, a kind the
/// core does not know, a value noted twice, or a value that does not hold its
/// note's stand-in.
pub(super) fn note_tree(
    json: &CanonicalJson<'_>,
    notes: &[proto::JsValueNote],
    field: &str,
) -> Result<Option<NoteNode>, CoreError> {
    if notes.is_empty() {
        return Ok(None);
    }
    let mut root = NoteNode::default();
    for note in notes {
        let fits = JsValueKind::from_wire(note.kind)
            .is_some_and(|kind| note_fits(json, &note.path, kind) && root.insert(&note.path, kind));
        if !fits {
            return Err(CoreError::InvalidArgument(format!(
                "{field} has a note that does not fit its JSON text"
            )));
        }
    }
    Ok(Some(root))
}
